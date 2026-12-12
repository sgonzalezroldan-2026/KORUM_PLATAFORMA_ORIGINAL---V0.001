import { childOf, childrenOf, parseXml, textAt, type XmlNode } from './xml';

/**
 * Respuestas de la AEAT a Veri*factu (Sprint 5.23): la de una remisión (`RespuestaSuministro.xsd`), la de una consulta (`RespuestaConsultaLR.xsd`) y el
 * `SOAPFault` con que rechaza un envío entero. Funciones puras: de un texto a lo que significa para cada factura, sin tocar la base de datos.
 */

export interface SoapFault {
  /** `CLIENT`: el mensaje o su cabecera están mal (no se reintenta igual); `SERVER`: la AEAT no pudo atenderlo (se reintenta). */
  kind: 'CLIENT' | 'SERVER';
  /** Código de la AEAT si la descripción lo trae (`Codigo[4104].…`). */
  code: string | null;
  text: string;
}

export type RecordState = 'Correcto' | 'AceptadoConErrores' | 'Incorrecto';

export interface RespuestaLinea {
  issuerTaxId: string;
  invoiceNumber: string;
  state: RecordState;
  errorCode: string | null;
  errorText: string | null;
  /** El registro ya estaba presentado (error 3000): su estado en la AEAT. */
  duplicate: { state: string; errorCode: string | null; errorText: string | null } | null;
}

export interface RemisionResponse {
  kind: 'RESPONSE';
  csv: string | null;
  /** `TiempoEsperaEnvio`, en segundos. */
  waitSeconds: number | null;
  sendState: 'Correcto' | 'ParcialmenteCorrecto' | 'Incorrecto';
  lines: RespuestaLinea[];
}

export type ParsedRemision = RemisionResponse | { kind: 'FAULT'; fault: SoapFault } | { kind: 'UNREADABLE'; reason: string };

export interface ConsultaRecord {
  issuerTaxId: string;
  invoiceNumber: string;
  issueDate: string;
  state: 'Correcto' | 'AceptadoConErrores' | 'Anulado';
  errorCode: string | null;
  errorText: string | null;
  hash: string | null;
}

export type ParsedConsulta = { kind: 'RESPONSE'; records: ConsultaRecord[] } | { kind: 'FAULT'; fault: SoapFault } | { kind: 'UNREADABLE'; reason: string };

/** Lo que significa para una factura la línea de la respuesta: su estado de registro, con el código y la descripción del error si los hay. */
export interface RecordOutcome {
  status: 'ACCEPTED' | 'ACCEPTED_WITH_ERRORS' | 'REJECTED';
  errorCode: string | null;
  errorText: string | null;
}

const SEND_STATES = new Set(['Correcto', 'ParcialmenteCorrecto', 'Incorrecto']);
const RECORD_STATES = new Set(['Correcto', 'AceptadoConErrores', 'Incorrecto']);
const CONSULTA_STATES = new Set(['Correcto', 'AceptadoConErrores', 'Anulado']);
const DUPLICATE_RECORD = '3000';

const optional = (value: string | undefined): string | null => (value === undefined || value === '' ? null : value);

function bodyOf(source: string): XmlNode | { reason: string } {
  try {
    const root = parseXml(source);
    if (root.name !== 'Envelope') return { reason: 'no es un sobre SOAP' };
    const body = childOf(root, 'Body');
    return body ?? { reason: 'sobre SOAP sin cuerpo' };
  } catch (error) {
    return { reason: error instanceof Error ? error.message : 'XML ilegible' };
  }
}

function faultOf(body: XmlNode): SoapFault | null {
  const fault = childOf(body, 'Fault');
  if (!fault) return null;
  const faultCode = textAt(fault, 'faultcode') ?? '';
  const text = (textAt(fault, 'faultstring') ?? '').replace(/\s+/g, ' ').trim();
  const code = /Codigo\[(\d+)\]/.exec(text)?.[1] ?? null;
  // `soapenv:Server`, `env:Server`…: la parte local decide. Un código que no es de cliente se trata como del servidor (se reintenta).
  return { kind: faultCode.slice(faultCode.indexOf(':') + 1) === 'Client' ? 'CLIENT' : 'SERVER', code, text: text.slice(0, 1000) };
}

/** Lee la respuesta a un `RegFactuSistemaFacturacion`. */
export function parseRemisionResponse(source: string): ParsedRemision {
  const body = bodyOf(source);
  if ('reason' in body) return { kind: 'UNREADABLE', reason: body.reason };
  const fault = faultOf(body);
  if (fault) return { kind: 'FAULT', fault };
  const response = childOf(body, 'RespuestaRegFactuSistemaFacturacion');
  if (!response) return { kind: 'UNREADABLE', reason: 'sin RespuestaRegFactuSistemaFacturacion' };
  const sendState = textAt(response, 'EstadoEnvio') ?? '';
  if (!SEND_STATES.has(sendState)) return { kind: 'UNREADABLE', reason: `estado del envío desconocido «${sendState}»` };
  const wait = textAt(response, 'TiempoEsperaEnvio');
  const waitSeconds = wait !== undefined && /^\d{1,6}$/.test(wait) ? Number(wait) : null;
  const lines: RespuestaLinea[] = [];
  for (const line of childrenOf(response, 'RespuestaLinea')) {
    const state = textAt(line, 'EstadoRegistro') ?? '';
    const invoiceNumber = textAt(line, 'IDFactura', 'NumSerieFactura');
    if (!RECORD_STATES.has(state) || !invoiceNumber) return { kind: 'UNREADABLE', reason: 'línea de respuesta sin número o con un estado desconocido' };
    const duplicate = childOf(line, 'RegistroDuplicado');
    lines.push({
      issuerTaxId: textAt(line, 'IDFactura', 'IDEmisorFactura') ?? '',
      invoiceNumber,
      state: state as RecordState,
      errorCode: optional(textAt(line, 'CodigoErrorRegistro')),
      errorText: optional(textAt(line, 'DescripcionErrorRegistro')),
      duplicate: duplicate
        ? { state: textAt(duplicate, 'EstadoRegistroDuplicado') ?? '', errorCode: optional(textAt(duplicate, 'CodigoErrorRegistro')), errorText: optional(textAt(duplicate, 'DescripcionErrorRegistro')) }
        : null
    });
  }
  return { kind: 'RESPONSE', csv: optional(textAt(response, 'CSV')), waitSeconds, sendState: sendState as RemisionResponse['sendState'], lines };
}

/**
 * Estado que queda en la factura según su línea, o `null` si aún no se sabe. Un registro ya presentado (3000) no es un rechazo, pero la AEAT puede tener con
 * ese número otra factura (una base restaurada, el entorno de pruebas tras volver a sembrar): la factura se queda en `SENT` y la consulta compara la huella
 * antes de darla por registrada (con otra huella, la resuelve una persona). Así reenviar nunca la duplica ni da por buena otra.
 */
export function outcomeOfLine(line: RespuestaLinea): RecordOutcome | null {
  if (line.state === 'Correcto') return { status: 'ACCEPTED', errorCode: null, errorText: null };
  if (line.state === 'AceptadoConErrores') return { status: 'ACCEPTED_WITH_ERRORS', errorCode: line.errorCode, errorText: line.errorText };
  if (line.errorCode === DUPLICATE_RECORD) return null;
  return { status: 'REJECTED', errorCode: line.errorCode, errorText: line.errorText };
}

/** Lee la respuesta a un `ConsultaFactuSistemaFacturacion`. */
export function parseConsultaResponse(source: string): ParsedConsulta {
  const body = bodyOf(source);
  if ('reason' in body) return { kind: 'UNREADABLE', reason: body.reason };
  const fault = faultOf(body);
  if (fault) return { kind: 'FAULT', fault };
  const response = childOf(body, 'RespuestaConsultaFactuSistemaFacturacion');
  if (!response) return { kind: 'UNREADABLE', reason: 'sin RespuestaConsultaFactuSistemaFacturacion' };
  const result = textAt(response, 'ResultadoConsulta');
  if (result !== 'ConDatos' && result !== 'SinDatos') return { kind: 'UNREADABLE', reason: `resultado de la consulta desconocido «${result ?? ''}»` };
  const records: ConsultaRecord[] = [];
  for (const record of childrenOf(response, 'RegistroRespuestaConsultaFactuSistemaFacturacion')) {
    const status = childOf(record, 'EstadoRegistro');
    const state = textAt(status, 'EstadoRegistro') ?? '';
    const invoiceNumber = textAt(record, 'IDFactura', 'NumSerieFactura');
    if (!CONSULTA_STATES.has(state) || !invoiceNumber) return { kind: 'UNREADABLE', reason: 'registro consultado sin número o con un estado desconocido' };
    records.push({
      issuerTaxId: textAt(record, 'IDFactura', 'IDEmisorFactura') ?? '',
      invoiceNumber,
      issueDate: textAt(record, 'IDFactura', 'FechaExpedicionFactura') ?? '',
      state: state as ConsultaRecord['state'],
      errorCode: optional(textAt(status, 'CodigoErrorRegistro')),
      errorText: optional(textAt(status, 'DescripcionErrorRegistro')),
      // Su propia huella es hija directa: la del registro anterior va dentro de `Encadenamiento`.
      hash: optional(textAt(record, 'DatosRegistroFacturacion', 'Huella'))
    });
  }
  return { kind: 'RESPONSE', records: result === 'SinDatos' ? [] : records };
}

/**
 * Texto de un error de la AEAT para guardarlo en la factura y enseñarlo en la consola, sin datos de nadie: la AEAT a veces repite el NIF y la razón social
 * (`NIF:… NOMBRE_RAZON:…`), y la alerta y la auditoría no llevan datos personales. Corta lo que sigue a `NOMBRE_RAZON` y tapa cualquier NIF.
 */
export function sanitizeAeatText(text: string | null): string | null {
  if (text === null) return null;
  const cut = text.split(/NOMBRE_RAZON/i)[0] ?? '';
  const masked = cut.replace(/\b[A-Z0-9]\d{7}[A-Z0-9]\b/gi, '[NIF]').replace(/\s+/g, ' ').trim();
  return masked.slice(0, 500) || null;
}
