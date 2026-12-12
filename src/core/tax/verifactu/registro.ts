import { validateTaxId } from '@/core/tax/tax-id';
import { formatCents as cents } from './huella';
import { clip, leaf, node, type XmlFragment } from './xml';

/**
 * Registro de facturación de alta de Veri*factu y mensaje de remisión a la AEAT (Sprint 5.23, decisión 247), según el diseño de registro de la AEAT
 * (`SuministroLR.xsd` y `SuministroInformacion.xsd`, versión 1.0) y su ejemplo oficial de alta. Funciones puras: lo que se envía sale solo de la factura ya
 * emitida, con los mismos valores con los que se calculó su huella (número, fecha, tipo, cuota total, importe total y momento de generación).
 */

const NS_ENVELOPE = 'http://schemas.xmlsoap.org/soap/envelope/';
const NS_BASE = 'https://www2.agenciatributaria.gob.es/static_files/common/internet/dep/aplicaciones/es/aeat/tike/cont/ws';
export const NS_SUMINISTRO_LR = `${NS_BASE}/SuministroLR.xsd`;
export const NS_SUMINISTRO_INFORMACION = `${NS_BASE}/SuministroInformacion.xsd`;
export const NS_CONSULTA_LR = `${NS_BASE}/ConsultaLR.xsd`;

/** Hasta 1.000 registros por envío (art. 16.2 de la Orden HAC/1177/2024). */
export const MAX_RECORDS_PER_SUBMISSION = 1000;

/** Identificación del sistema informático de facturación (bloque `SistemaInformatico`): KORUM lo produce y lo usa ella misma, solo en modo VERI*FACTU. */
export interface SistemaInformatico {
  producerName: string;
  producerTaxId: string;
  name: string;
  /** Dos caracteres. */
  id: string;
  version: string;
  installationNumber: string;
}

export interface VerifactuInvoiceIdentity {
  issuerTaxId: string;
  invoiceNumber: string;
  /** `dd-mm-aaaa`, en la hora de España. */
  issueDate: string;
}

export interface VerifactuDesgloseLine {
  taxRateBps: number;
  baseAmountCents: number;
  taxAmountCents: number;
}

/** Todo lo que lleva el registro de alta de una factura. Los importes, en céntimos; las cadenas, ya formateadas como en la huella. */
export interface VerifactuAltaInput extends VerifactuInvoiceIdentity {
  issuerName: string;
  invoiceType: 'F1' | 'F2' | 'R1' | 'R5';
  concept: string;
  /** Destinatario de una completa (`F1`) o de su rectificativa (`R1`); las simplificadas no llevan. */
  recipient: { name: string; taxId: string } | null;
  /** Factura que corrige una rectificativa. */
  rectified: VerifactuInvoiceIdentity | null;
  lines: VerifactuDesgloseLine[];
  taxAmountCents: number;
  totalAmountCents: number;
  /** `CuotaTotal` e `ImporteTotal` tal como entraron en la huella (`12.35`). */
  taxTotal: string;
  amountTotal: string;
  /** Registro anterior de la cadena, o `null` si esta es la primera factura. */
  previous: (VerifactuInvoiceIdentity & { hash: string }) | null;
  /** `aaaa-mm-ddThh:mm:ss+01:00`, el mismo de la huella. */
  generatedAt: string;
  hash: string;
}

/** Tipo impositivo en el formato de la AEAT: `2100` → `21`, `550` → `5.5`. */
export function formatRate(bps: number): string {
  const whole = Math.trunc(bps / 100);
  const decimals = Math.abs(bps % 100);
  return decimals === 0 ? String(whole) : `${whole}.${String(decimals).padStart(2, '0').replace(/0$/, '')}`;
}

/** Un bloque `DetalleDesglose` por tipo impositivo, con la suma de sus líneas (la bonificación del Auto-Impulso, en negativo, resta en el suyo). */
export function desgloseByRate(lines: readonly VerifactuDesgloseLine[]): VerifactuDesgloseLine[] {
  const byRate = new Map<number, VerifactuDesgloseLine>();
  for (const line of lines) {
    const current = byRate.get(line.taxRateBps) ?? { taxRateBps: line.taxRateBps, baseAmountCents: 0, taxAmountCents: 0 };
    current.baseAmountCents += line.baseAmountCents;
    current.taxAmountCents += line.taxAmountCents;
    byRate.set(line.taxRateBps, current);
  }
  return [...byRate.values()].sort((a, b) => b.taxRateBps - a.taxRateBps);
}

/** Un NIF válido y ya normalizado (nueve caracteres, en mayúsculas y sin separadores), como lo pide el esquema de la AEAT. */
function isSendableTaxId(value: string): boolean {
  const validation = validateTaxId(value);
  return validation.valid && validation.normalized === value;
}

const NUMBER_PATTERN = /^-?\d{1,12}\.\d{2}$/;
const DATE_PATTERN = /^\d{2}-\d{2}-\d{4}$/;
const HASH_PATTERN = /^[0-9A-F]{64}$/;

/** Código que guarda una factura que KORUM no llegó a enviar por sus propios datos (no es un código de la AEAT): su texto lleva los de `ALTA_PROBLEMS`. */
export const LOCAL_REJECTION_CODE = 'KORUM';

/**
 * Por qué KORUM no envía un registro (Sprint 5.23): un código por problema, que la factura guarda y la consola traduce (`admin.alerts.verifactu.problems`).
 * Los dos últimos los añade el lote: una factura anterior de la cadena que no está en la base y una huella que ya no sale de los datos de la factura.
 */
export const ALTA_PROBLEMS = [
  'ISSUER_TAX_ID',
  'ISSUER_NAME',
  'INVOICE_NUMBER',
  'ISSUE_DATE',
  'HASH_FORMAT',
  'PREVIOUS_ISSUER',
  'AMOUNT_FORMAT',
  'AMOUNTS_NOT_HASHED',
  'RECIPIENT',
  'SIMPLIFIED_WITH_RECIPIENT',
  'RECTIFIED_MISSING',
  'RECTIFIED_ISSUER',
  'NO_LINES',
  'LINE_WITHOUT_RATE',
  'BREAKDOWN_TOTALS',
  'PREVIOUS_NOT_FOUND',
  'HASH_MISMATCH'
] as const;
export type AltaProblem = (typeof ALTA_PROBLEMS)[number];

/**
 * Lo que la AEAT rechazaría del registro, comprobado antes de enviarlo: un registro mal formado haría que rechazara el envío entero y pararía la cola. Devuelve
 * los problemas encontrados (vacío si se puede enviar).
 */
export function altaProblems(input: VerifactuAltaInput): AltaProblem[] {
  const problems: AltaProblem[] = [];
  if (!isSendableTaxId(input.issuerTaxId)) problems.push('ISSUER_TAX_ID');
  if (clip(input.issuerName, 120) === '') problems.push('ISSUER_NAME');
  if (input.invoiceNumber.length === 0 || input.invoiceNumber.length > 60) problems.push('INVOICE_NUMBER');
  if (!DATE_PATTERN.test(input.issueDate)) problems.push('ISSUE_DATE');
  if (!HASH_PATTERN.test(input.hash) || (input.previous && !HASH_PATTERN.test(input.previous.hash))) problems.push('HASH_FORMAT');
  // El registro anterior se identifica entero en el encadenamiento: sin su NIF emisor o su fecha, el envío entero no cumpliría el esquema.
  if (input.previous && (!isSendableTaxId(input.previous.issuerTaxId) || !DATE_PATTERN.test(input.previous.issueDate) || input.previous.invoiceNumber.length === 0 || input.previous.invoiceNumber.length > 60)) {
    problems.push('PREVIOUS_ISSUER');
  }
  if (!NUMBER_PATTERN.test(input.taxTotal) || !NUMBER_PATTERN.test(input.amountTotal)) problems.push('AMOUNT_FORMAT');
  if (input.taxTotal !== cents(input.taxAmountCents) || input.amountTotal !== cents(input.totalAmountCents)) problems.push('AMOUNTS_NOT_HASHED');
  const complete = input.invoiceType === 'F1' || input.invoiceType === 'R1';
  if (complete && (!input.recipient || !isSendableTaxId(input.recipient.taxId) || clip(input.recipient.name, 120) === '')) problems.push('RECIPIENT');
  if (!complete && input.recipient) problems.push('SIMPLIFIED_WITH_RECIPIENT');
  const rectifying = input.invoiceType === 'R1' || input.invoiceType === 'R5';
  if (rectifying !== (input.rectified !== null)) problems.push('RECTIFIED_MISSING');
  if (input.rectified && (!isSendableTaxId(input.rectified.issuerTaxId) || !DATE_PATTERN.test(input.rectified.issueDate) || input.rectified.invoiceNumber.length === 0)) problems.push('RECTIFIED_ISSUER');
  if (input.lines.length === 0) problems.push('NO_LINES');
  const groups = desgloseByRate(input.lines);
  if (groups.some((group) => group.taxRateBps <= 0)) problems.push('LINE_WITHOUT_RATE');
  const taxSum = groups.reduce((sum, group) => sum + group.taxAmountCents, 0);
  const totalSum = groups.reduce((sum, group) => sum + group.baseAmountCents + group.taxAmountCents, 0);
  if (taxSum !== input.taxAmountCents || totalSum !== input.totalAmountCents) problems.push('BREAKDOWN_TOTALS');
  return problems;
}

const s1 = (name: string) => `sum1:${name}`;
const idFactura = (name: string, identity: VerifactuInvoiceIdentity): XmlFragment =>
  node(s1(name), leaf(s1('IDEmisorFactura'), identity.issuerTaxId), leaf(s1('NumSerieFactura'), identity.invoiceNumber), leaf(s1('FechaExpedicionFactura'), identity.issueDate));

/** Bloque `RegistroAlta` de una factura, en el orden del esquema. */
export function registroAlta(input: VerifactuAltaInput, system: SistemaInformatico): XmlFragment {
  const rectifying = input.invoiceType === 'R1' || input.invoiceType === 'R5';
  return node(
    s1('RegistroAlta'),
    leaf(s1('IDVersion'), '1.0'),
    idFactura('IDFactura', input),
    leaf(s1('NombreRazonEmisor'), clip(input.issuerName, 120)),
    leaf(s1('TipoFactura'), input.invoiceType),
    // KORUM rectifica siempre por diferencias: la rectificativa lleva en negativo lo que corrige.
    rectifying && leaf(s1('TipoRectificativa'), 'I'),
    rectifying && input.rectified && node(s1('FacturasRectificadas'), idFactura('IDFacturaRectificada', input.rectified)),
    leaf(s1('DescripcionOperacion'), clip(input.concept, 500) || 'Servicios de la plataforma KORUM'),
    input.recipient && node(s1('Destinatarios'), node(s1('IDDestinatario'), leaf(s1('NombreRazon'), clip(input.recipient.name, 120)), leaf(s1('NIF'), input.recipient.taxId))),
    node(
      s1('Desglose'),
      ...desgloseByRate(input.lines).map((group) =>
        node(
          s1('DetalleDesglose'),
          leaf(s1('ClaveRegimen'), '01'),
          leaf(s1('CalificacionOperacion'), 'S1'),
          leaf(s1('TipoImpositivo'), formatRate(group.taxRateBps)),
          leaf(s1('BaseImponibleOimporteNoSujeto'), cents(group.baseAmountCents)),
          leaf(s1('CuotaRepercutida'), cents(group.taxAmountCents))
        )
      )
    ),
    leaf(s1('CuotaTotal'), input.taxTotal),
    leaf(s1('ImporteTotal'), input.amountTotal),
    node(
      s1('Encadenamiento'),
      input.previous
        ? node(
            s1('RegistroAnterior'),
            leaf(s1('IDEmisorFactura'), input.previous.issuerTaxId),
            leaf(s1('NumSerieFactura'), input.previous.invoiceNumber),
            leaf(s1('FechaExpedicionFactura'), input.previous.issueDate),
            leaf(s1('Huella'), input.previous.hash)
          )
        : leaf(s1('PrimerRegistro'), 'S')
    ),
    node(
      s1('SistemaInformatico'),
      leaf(s1('NombreRazon'), clip(system.producerName, 120)),
      leaf(s1('NIF'), system.producerTaxId),
      leaf(s1('NombreSistemaInformatico'), clip(system.name, 30)),
      leaf(s1('IdSistemaInformatico'), clip(system.id, 2)),
      leaf(s1('Version'), clip(system.version, 50)),
      leaf(s1('NumeroInstalacion'), clip(system.installationNumber, 100)),
      leaf(s1('TipoUsoPosibleSoloVerifactu'), 'S'),
      leaf(s1('TipoUsoPosibleMultiOT'), 'N'),
      leaf(s1('IndicadorMultiplesOT'), 'N')
    ),
    leaf(s1('FechaHoraHusoGenRegistro'), input.generatedAt),
    leaf(s1('TipoHuella'), '01'),
    leaf(s1('Huella'), input.hash)
  );
}

const envelope = (namespaces: string, body: XmlFragment): string =>
  `<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="${NS_ENVELOPE}" ${namespaces}><soapenv:Header/><soapenv:Body>${body.xml}</soapenv:Body></soapenv:Envelope>`;

/** Mensaje `RegFactuSistemaFacturacion` con la cabecera del obligado a emitir y sus registros (todos del mismo NIF emisor). */
export function remisionEnvelope(issuer: { name: string; taxId: string }, records: readonly XmlFragment[]): string {
  if (records.length === 0 || records.length > MAX_RECORDS_PER_SUBMISSION) throw new RangeError(`Un envío lleva de 1 a ${MAX_RECORDS_PER_SUBMISSION} registros.`);
  const body = node(
    'sum:RegFactuSistemaFacturacion',
    node('sum:Cabecera', node(s1('ObligadoEmision'), leaf(s1('NombreRazon'), clip(issuer.name, 120)), leaf(s1('NIF'), issuer.taxId))),
    ...records.map((record) => node('sum:RegistroFactura', record))
  );
  return envelope(`xmlns:sum="${NS_SUMINISTRO_LR}" xmlns:sum1="${NS_SUMINISTRO_INFORMACION}"`, body);
}

/** Mensaje `ConsultaFactuSistemaFacturacion` de un registro concreto: por su ejercicio y mes de expedición y su número. */
export function consultaEnvelope(issuer: { name: string; taxId: string }, invoice: { invoiceNumber: string; issueDate: string }): string {
  const [, month, year] = invoice.issueDate.split('-');
  const body = node(
    'con:ConsultaFactuSistemaFacturacion',
    node('con:Cabecera', leaf(s1('IDVersion'), '1.0'), node(s1('ObligadoEmision'), leaf(s1('NombreRazon'), clip(issuer.name, 120)), leaf(s1('NIF'), issuer.taxId))),
    node('con:FiltroConsulta', node('con:PeriodoImputacion', leaf(s1('Ejercicio'), year ?? ''), leaf(s1('Periodo'), month ?? '')), leaf('con:NumSerieFactura', invoice.invoiceNumber))
  );
  return envelope(`xmlns:con="${NS_CONSULTA_LR}" xmlns:sum1="${NS_SUMINISTRO_INFORMACION}"`, body);
}
