import { randomBytes } from 'node:crypto';
import { computeVerifactuHash } from '@/core/tax/verifactu/huella';
import { MAX_RECORDS_PER_SUBMISSION } from '@/core/tax/verifactu/registro';
import { childOf, childrenOf, leaf, node, parseXml, textAt, type XmlFragment, type XmlNode } from '@/core/tax/verifactu/xml';
import type { TransportResult, VerifactuOperation, VerifactuTransport } from './verifactu-transport';

/**
 * Simulador de la AEAT para Veri*factu (Sprint 5.23, decisión 249): contesta como el servicio web real, con sus mensajes y sus errores, para construir y
 * probar todo sin certificado. Lee el mensaje que le llega (no se fía de nada más), recalcula cada huella y guarda lo registrado para las consultas y los
 * duplicados. Reproduce los casos reales: el tiempo de espera de cada respuesta, que cambia (`TiempoEsperaEnvio`); las caídas temporales (`SOAPFault` del
 * servidor o sin conexión); el envío rechazado entero (`SOAPFault` del cliente, p. ej. 4104, NIF del titular no identificado); los lotes en parte correctos;
 * los rechazos de un registro; el registro ya presentado (3000); y la respuesta que se pierde después de registrar.
 *
 * Los códigos de error son los del fichero de errores de la AEAT (`errores.properties`); lo que la AEAT comprueba y el simulador no (tolerancias de la cuota,
 * el margen exacto de la hora de generación) está en la lista de suposiciones de la bitácora del 5.23, y se comprueba con la prueba real del 6.1.
 */

const BASE = 'https://www2.agenciatributaria.gob.es/static_files/common/internet/dep/aplicaciones/es/aeat/tike/cont/ws';
const NAMESPACES = `xmlns:env="http://schemas.xmlsoap.org/soap/envelope/" xmlns:tikR="${BASE}/RespuestaSuministro.xsd" xmlns:tikLRRC="${BASE}/RespuestaConsultaLR.xsd" xmlns:tik="${BASE}/SuministroInformacion.xsd"`;

export type SimulatedFailure =
  /** La AEAT no puede atenderlo (`SOAPFault` del servidor). */
  | { kind: 'SERVER_FAULT' }
  /** Rechaza el envío entero (`SOAPFault` del cliente). */
  | { kind: 'CLIENT_FAULT'; code: string; text: string }
  /** No hay conexión: el mensaje no sale. */
  | { kind: 'NETWORK' }
  /** Registra el envío y la respuesta se pierde por el camino: el resultado es desconocido para quien envía. */
  | { kind: 'LOST_AFTER_REGISTER' }
  /** Contesta algo que no es una respuesta de la AEAT. */
  | { kind: 'UNREADABLE' }
  /** Una página HTML con un código HTTP de error, sin SOAP: un cortafuegos, una dirección equivocada o el servicio caído delante de la AEAT. */
  | { kind: 'HTTP_ERROR'; status: number };

interface StoredRecord {
  issuerTaxId: string;
  invoiceNumber: string;
  issueDate: string;
  invoiceType: string;
  taxTotal: string;
  amountTotal: string;
  hash: string;
  state: 'Correcto' | 'AceptadoConErrores';
  errorCode: string | null;
  errorText: string | null;
  requestId: string;
}

export interface AeatSimulatorOptions {
  /** `TiempoEsperaEnvio` de cada respuesta: un número o una lista que se recorre (el último se repite). Por defecto, 60 s, como la AEAT al empezar. */
  waitSeconds?: number | readonly number[];
  /** NIF de obligados que la AEAT no tiene identificados: el envío entero se rechaza (4104). */
  unknownIssuers?: readonly string[];
  /** NIF de destinatarios que no están en el censo: el registro se acepta con errores (2001). */
  unknownRecipients?: readonly string[];
  /** Margen de la hora de generación del registro respecto a la de la AEAT, en segundos (2004); `null`, sin comprobar. */
  generationMarginSeconds?: number | null;
  now?: () => Date;
}

interface LineResult {
  id: { issuerTaxId: string; invoiceNumber: string; issueDate: string };
  state: 'Correcto' | 'AceptadoConErrores' | 'Incorrecto';
  errorCode: string | null;
  errorText: string | null;
  duplicateOf: StoredRecord | null;
}

const randomCsv = () => `SIM${randomBytes(7).toString('hex').toUpperCase()}`;
const toCents = (value: string | undefined): number => (value && /^-?\d+(\.\d{1,2})?$/.test(value) ? Math.round(Number(value) * 100) : Number.NaN);

export class AeatSimulator implements VerifactuTransport {
  readonly received: Array<{ operation: VerifactuOperation; xml: string }> = [];
  readonly records = new Map<string, StoredRecord>();
  private failures: SimulatedFailure[] = [];
  private readonly rejections = new Map<string, { code: string; text: string }>();
  private waitIndex = 0;

  constructor(private options: AeatSimulatorOptions = {}) {}

  /** Los próximos envíos (en orden) fallan así. */
  failNext(...failures: SimulatedFailure[]): void {
    this.failures.push(...failures);
  }

  /** El registro de esta factura se rechaza (p. ej. 1100, valor o tipo incorrecto). */
  rejectRecord(invoiceNumber: string, code = '1100', text = 'Valor o tipo incorrecto del campo.'): void {
    this.rejections.set(invoiceNumber, { code, text });
  }

  configure(options: Partial<AeatSimulatorOptions>): void {
    this.options = { ...this.options, ...options };
    this.waitIndex = 0;
  }

  reset(): void {
    this.received.length = 0;
    this.records.clear();
    this.failures = [];
    this.rejections.clear();
    this.options = {};
    this.waitIndex = 0;
  }

  async send(operation: VerifactuOperation, xml: string): Promise<TransportResult> {
    this.received.push({ operation, xml });
    const failure = this.failures.shift();
    if (failure?.kind === 'NETWORK') return { delivered: false, reachedServer: false, reason: 'simulador: sin conexión con la AEAT' };
    if (failure?.kind === 'SERVER_FAULT') return this.fault('Server', 'Error interno del servidor. Inténtelo más tarde.');
    if (failure?.kind === 'CLIENT_FAULT') return this.fault('Client', `Codigo[${failure.code}].${failure.text}`);
    if (failure?.kind === 'UNREADABLE') return { delivered: true, status: 200, body: '<html><body>Servicio no disponible</body></html>' };
    if (failure?.kind === 'HTTP_ERROR') return { delivered: true, status: failure.status, body: `<html><body>Error ${failure.status}</body></html>` };
    let body: XmlNode | undefined;
    try {
      body = childOf(parseXml(xml), 'Body');
    } catch {
      return this.fault('Client', 'Codigo[4102].El XML no cumple con el esquema.');
    }
    const result = operation === 'REGISTER' ? this.register(childOf(body, 'RegFactuSistemaFacturacion')) : this.query(childOf(body, 'ConsultaFactuSistemaFacturacion'));
    if (failure?.kind === 'LOST_AFTER_REGISTER' && result.delivered) return { delivered: false, reachedServer: true, reason: 'simulador: la respuesta se perdió' };
    return result;
  }

  private fault(kind: 'Client' | 'Server', text: string): TransportResult {
    const xml = `<?xml version="1.0" encoding="UTF-8"?><env:Envelope ${NAMESPACES}><env:Body><env:Fault><faultcode>env:${kind}</faultcode><faultstring>${text.replaceAll('&', '&amp;').replaceAll('<', '&lt;')}</faultstring></env:Fault></env:Body></env:Envelope>`;
    return { delivered: true, status: 500, body: xml };
  }

  private envelope(content: XmlFragment): TransportResult {
    return { delivered: true, status: 200, body: `<?xml version="1.0" encoding="UTF-8"?><env:Envelope ${NAMESPACES}><env:Body>${content.xml}</env:Body></env:Envelope>` };
  }

  private nextWait(): number {
    const wait = this.options.waitSeconds ?? 60;
    if (typeof wait === 'number') return wait;
    const value = wait[Math.min(this.waitIndex, wait.length - 1)] ?? 60;
    this.waitIndex += 1;
    return value;
  }

  private register(request: XmlNode | undefined): TransportResult {
    const issuerTaxId = textAt(request, 'Cabecera', 'ObligadoEmision', 'NIF') ?? '';
    const issuerName = textAt(request, 'Cabecera', 'ObligadoEmision', 'NombreRazon') ?? '';
    if (!request || issuerTaxId === '') return this.fault('Client', 'Codigo[4102].El XML no cumple con el esquema.');
    if (this.options.unknownIssuers?.includes(issuerTaxId)) return this.fault('Client', `Codigo[4104].El NIF del titular en la cabecera no está identificado. NIF:${issuerTaxId}. NOMBRE_RAZON:${issuerName}`);
    const altas = childrenOf(request, 'RegistroFactura').map((registro) => childOf(registro, 'RegistroAlta'));
    if (altas.length === 0 || altas.length > MAX_RECORDS_PER_SUBMISSION) return this.fault('Client', 'Codigo[4113].El número de registros no está entre 1 y 1000.');
    const csv = randomCsv();
    const lines = altas.map((alta) => this.registerOne(alta, issuerTaxId, csv));
    const correct = lines.filter((line) => line.state !== 'Incorrecto').length;
    const sendState = correct === lines.length && lines.every((line) => line.state === 'Correcto') ? 'Correcto' : correct === 0 ? 'Incorrecto' : 'ParcialmenteCorrecto';
    return this.envelope(
      node(
        'tikR:RespuestaRegFactuSistemaFacturacion',
        correct > 0 && leaf('tikR:CSV', csv),
        node('tikR:Cabecera', leaf('tik:IDVersion', '1.0'), node('tik:ObligadoEmision', leaf('tik:NombreRazon', issuerName), leaf('tik:NIF', issuerTaxId))),
        leaf('tikR:TiempoEsperaEnvio', String(this.nextWait())),
        leaf('tikR:EstadoEnvio', sendState),
        ...lines.map((line) =>
          node(
            'tikR:RespuestaLinea',
            node('tikR:IDFactura', leaf('tik:IDEmisorFactura', line.id.issuerTaxId), leaf('tik:NumSerieFactura', line.id.invoiceNumber), leaf('tik:FechaExpedicionFactura', line.id.issueDate)),
            node('tikR:Operacion', leaf('tik:TipoOperacion', 'Alta')),
            leaf('tikR:EstadoRegistro', line.state),
            line.errorCode !== null && leaf('tikR:CodigoErrorRegistro', line.errorCode),
            line.errorText !== null && leaf('tikR:DescripcionErrorRegistro', line.errorText),
            line.duplicateOf &&
              node(
                'tikR:RegistroDuplicado',
                leaf('tik:IdPeticionRegistroDuplicado', line.duplicateOf.requestId),
                leaf('tik:EstadoRegistroDuplicado', line.duplicateOf.state === 'Correcto' ? 'Correcta' : 'AceptadaConErrores'),
                line.duplicateOf.errorCode !== null && leaf('tik:CodigoErrorRegistro', line.duplicateOf.errorCode),
                line.duplicateOf.errorText !== null && leaf('tik:DescripcionErrorRegistro', line.duplicateOf.errorText)
              )
          )
        )
      )
    );
  }

  private registerOne(alta: XmlNode | undefined, cabeceraTaxId: string, requestId: string): LineResult {
    const id = { issuerTaxId: textAt(alta, 'IDFactura', 'IDEmisorFactura') ?? '', invoiceNumber: textAt(alta, 'IDFactura', 'NumSerieFactura') ?? '', issueDate: textAt(alta, 'IDFactura', 'FechaExpedicionFactura') ?? '' };
    const reject = (code: string, text: string): LineResult => ({ id, state: 'Incorrecto', errorCode: code, errorText: text, duplicateOf: null });
    if (!alta || id.invoiceNumber === '') return reject('1100', 'Valor o tipo incorrecto del campo: IDFactura.');
    if (id.issuerTaxId !== cabeceraTaxId) return reject('1104', 'El NIF del emisor de la factura no coincide con el NIF de la cabecera.');
    const forced = this.rejections.get(id.invoiceNumber);
    if (forced) return reject(forced.code, forced.text);
    const key = `${id.issuerTaxId}|${id.invoiceNumber}`;
    const stored = this.records.get(key);
    if (stored) return { id, state: 'Incorrecto', errorCode: '3000', errorText: 'Registro de facturación duplicado.', duplicateOf: stored };

    const invoiceType = textAt(alta, 'TipoFactura') ?? '';
    if (!['F1', 'F2', 'R1', 'R2', 'R3', 'R4', 'R5', 'F3'].includes(invoiceType)) return reject('1100', 'Valor o tipo incorrecto del campo: TipoFactura.');
    const recipients = childrenOf(childOf(alta, 'Destinatarios'), 'IDDestinatario');
    if ((invoiceType === 'F1' || invoiceType === 'R1') && recipients.length === 0) return reject('1189', 'Si TipoFactura es F1 o R1, el bloque Destinatarios es obligatorio.');
    if (invoiceType.startsWith('R') && (textAt(alta, 'TipoRectificativa') === undefined || childOf(alta, 'FacturasRectificadas') === undefined)) return reject('1107', 'Una factura rectificativa debe informar TipoRectificativa y las facturas rectificadas.');
    const taxTotal = textAt(alta, 'CuotaTotal') ?? '';
    const amountTotal = textAt(alta, 'ImporteTotal') ?? '';
    const details = childrenOf(childOf(alta, 'Desglose'), 'DetalleDesglose');
    if (details.length === 0 || Number.isNaN(toCents(taxTotal)) || Number.isNaN(toCents(amountTotal))) return reject('1100', 'Valor o tipo incorrecto del campo: Desglose o importes.');

    const warnings: Array<[string, string]> = [];
    const previous = textAt(alta, 'Encadenamiento', 'RegistroAnterior', 'Huella');
    const firstRecord = textAt(alta, 'Encadenamiento', 'PrimerRegistro') === 'S';
    const hash = textAt(alta, 'Huella') ?? '';
    const generatedAt = textAt(alta, 'FechaHoraHusoGenRegistro') ?? '';
    const expected = computeVerifactuHash({ issuerTaxId: id.issuerTaxId, invoiceNumber: id.invoiceNumber, issueDate: id.issueDate, invoiceType, taxTotal, amountTotal, previousHash: firstRecord ? null : (previous ?? null), generatedAt });
    if (expected !== hash) warnings.push(['2000', 'El cálculo de la huella suministrada es incorrecta.']);
    const taxSum = details.reduce((sum, detail) => sum + toCents(textAt(detail, 'CuotaRepercutida') ?? '0'), 0);
    const totalSum = details.reduce((sum, detail) => sum + toCents(textAt(detail, 'BaseImponibleOimporteNoSujeto')) + toCents(textAt(detail, 'CuotaRepercutida') ?? '0'), 0);
    if (taxSum !== toCents(taxTotal)) warnings.push(['2005', 'El campo CuotaTotal tiene un valor incorrecto para el valor de los campos CuotaRepercutida.']);
    if (totalSum !== toCents(amountTotal)) warnings.push(['2006', 'El campo ImporteTotal tiene un valor incorrecto para el valor de los campos del desglose.']);
    if (recipients.some((recipient) => this.options.unknownRecipients?.includes(textAt(recipient, 'NIF') ?? ''))) warnings.push(['2001', 'El NIF del destinatario no está identificado en el censo de la AEAT.']);
    const margin = this.options.generationMarginSeconds;
    const now = this.options.now?.() ?? new Date();
    if (margin !== null && margin !== undefined && Math.abs(now.getTime() - Date.parse(generatedAt)) > margin * 1000) warnings.push(['2004', 'El valor del campo FechaHoraHusoGenRegistro debe ser la fecha actual del sistema de la AEAT, admitiéndose un margen de error.']);
    if (firstRecord && [...this.records.values()].some((record) => record.issuerTaxId === id.issuerTaxId)) warnings.push(['2007', 'El registro no puede ser el primero de la cadena: ya hay registros de este emisor.']);

    const [warning] = warnings;
    const record: StoredRecord = { ...id, invoiceType, taxTotal, amountTotal, hash, state: warning ? 'AceptadoConErrores' : 'Correcto', errorCode: warning?.[0] ?? null, errorText: warning?.[1] ?? null, requestId };
    this.records.set(key, record);
    return { id, state: record.state, errorCode: record.errorCode, errorText: record.errorText, duplicateOf: null };
  }

  private query(request: XmlNode | undefined): TransportResult {
    const issuerTaxId = textAt(request, 'Cabecera', 'ObligadoEmision', 'NIF') ?? '';
    if (!request || issuerTaxId === '') return this.fault('Client', 'Codigo[4102].El XML no cumple con el esquema.');
    const period = { year: textAt(request, 'FiltroConsulta', 'PeriodoImputacion', 'Ejercicio') ?? '', month: textAt(request, 'FiltroConsulta', 'PeriodoImputacion', 'Periodo') ?? '' };
    const number = textAt(request, 'FiltroConsulta', 'NumSerieFactura');
    const found = [...this.records.values()].filter(
      (record) => record.issuerTaxId === issuerTaxId && record.issueDate.endsWith(`-${period.month}-${period.year}`) && (number === undefined || record.invoiceNumber === number)
    );
    return this.envelope(
      node(
        'tikLRRC:RespuestaConsultaFactuSistemaFacturacion',
        node('tikLRRC:Cabecera', leaf('tik:IDVersion', '1.0'), node('tik:ObligadoEmision', leaf('tik:NombreRazon', textAt(request, 'Cabecera', 'ObligadoEmision', 'NombreRazon') ?? ''), leaf('tik:NIF', issuerTaxId))),
        node('tikLRRC:PeriodoImputacion', leaf('tik:Ejercicio', period.year), leaf('tik:Periodo', period.month)),
        leaf('tikLRRC:IndicadorPaginacion', 'N'),
        leaf('tikLRRC:ResultadoConsulta', found.length > 0 ? 'ConDatos' : 'SinDatos'),
        ...found.map((record) =>
          node(
            'tikLRRC:RegistroRespuestaConsultaFactuSistemaFacturacion',
            node('tikLRRC:IDFactura', leaf('tik:IDEmisorFactura', record.issuerTaxId), leaf('tik:NumSerieFactura', record.invoiceNumber), leaf('tik:FechaExpedicionFactura', record.issueDate)),
            node('tikLRRC:DatosRegistroFacturacion', leaf('tikLRRC:TipoFactura', record.invoiceType), leaf('tikLRRC:CuotaTotal', record.taxTotal), leaf('tikLRRC:ImporteTotal', record.amountTotal), leaf('tikLRRC:TipoHuella', '01'), leaf('tikLRRC:Huella', record.hash)),
            node(
              'tikLRRC:EstadoRegistro',
              leaf('tikLRRC:TimestampUltimaModificacion', new Date().toISOString().slice(0, 19)),
              leaf('tikLRRC:EstadoRegistro', record.state),
              record.errorCode !== null && leaf('tikLRRC:CodigoErrorRegistro', record.errorCode),
              record.errorText !== null && leaf('tikLRRC:DescripcionErrorRegistro', record.errorText)
            )
          )
        )
      )
    );
  }
}

const globalForSimulator = globalThis as unknown as { korumAeatSimulator?: AeatSimulator };

/** El simulador del servidor con `PAYCOMET_MODE=mock`: uno por proceso, para que lo registrado siga ahí al consultar. */
export function getSharedAeatSimulator(): AeatSimulator {
  globalForSimulator.korumAeatSimulator ??= new AeatSimulator();
  return globalForSimulator.korumAeatSimulator;
}
