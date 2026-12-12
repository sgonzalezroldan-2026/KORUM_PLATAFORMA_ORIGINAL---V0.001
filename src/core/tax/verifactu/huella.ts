import { createHash } from 'node:crypto';

/**
 * Registro de facturación de alta de Veri*factu: huella SHA-256 encadenada, según las especificaciones de la AEAT (versión 0.1.2), y URL del
 * QR (especificaciones del QR, versión 0.5.0). Funciones puras, comprobadas con los ejemplos oficiales. KORUM calcula la huella para encadenar las facturas
 * en orden, la envía a la AEAT con su registro (Sprint 5.23, envío directo) y la AEAT la comprueba.
 */

const HUSO_ZONE = 'Europe/Madrid';
/** Cotejo de la factura en la sede electrónica de la AEAT: el real y el del entorno de pruebas (Sprint 5.23), según el entorno al que va la factura. */
export const VERIFACTU_QR_BASE_URL = 'https://www2.agenciatributaria.gob.es/wlpl/TIKE-CONT/ValidarQR';
export const VERIFACTU_QR_TEST_BASE_URL = 'https://prewww2.aeat.es/wlpl/TIKE-CONT/ValidarQR';
/** ¿Es el QR de una factura enviada al entorno de pruebas de la AEAT (cobros simulados o de prueba)? Su enlace lo dice, porque allí no vale como factura. */
export const isTestQrUrl = (url: string): boolean => url.startsWith(`${VERIFACTU_QR_TEST_BASE_URL}?`);

export interface VerifactuRecord {
  issuerTaxId: string;
  invoiceNumber: string;
  /** `dd-mm-aaaa` */
  issueDate: string;
  invoiceType: string;
  /** Con punto decimal: `12.35`. */
  taxTotal: string;
  amountTotal: string;
  previousHash: string | null;
  /** `aaaa-mm-ddThh:mm:ss+01:00` */
  generatedAt: string;
}

/** Una rectificativa por diferencias lleva importes negativos: el signo va delante también por debajo de un euro (`-0.50`, nunca `0.50`). */
export const formatCents = (cents: number): string => `${cents < 0 ? '-' : ''}${Math.floor(Math.abs(cents) / 100)}.${String(Math.abs(cents) % 100).padStart(2, '0')}`;

function madridParts(date: Date) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: HUSO_ZONE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset' }).formatToParts(date);
  const pick = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)!.value;
  return { year: pick('year'), month: pick('month'), day: pick('day'), hour: pick('hour'), minute: pick('minute'), second: pick('second'), offset: pick('timeZoneName').replace('GMT', '') || '+00:00' };
}

/** Fecha de expedición en hora de Madrid: una factura de las 00:30 del 1 de enero es del año nuevo aunque en UTC aún sea el anterior. */
export function issueDateOf(date: Date): string {
  const { day, month, year } = madridParts(date);
  return `${day}-${month}-${year}`;
}

export function generatedAtOf(date: Date): string {
  const { year, month, day, hour, minute, second, offset } = madridParts(date);
  return `${year}-${month}-${day}T${hour}:${minute}:${second}${offset}`;
}

export const invoiceYearOf = (date: Date): number => Number(madridParts(date).year);

/** La cadena exacta sobre la que se calcula la huella. El primer registro lleva `Huella=` sin valor. */
export function hashInput(record: VerifactuRecord): string {
  return [
    `IDEmisorFactura=${record.issuerTaxId.trim()}`,
    `NumSerieFactura=${record.invoiceNumber.trim()}`,
    `FechaExpedicionFactura=${record.issueDate.trim()}`,
    `TipoFactura=${record.invoiceType.trim()}`,
    `CuotaTotal=${record.taxTotal.trim()}`,
    `ImporteTotal=${record.amountTotal.trim()}`,
    `Huella=${record.previousHash?.trim() ?? ''}`,
    `FechaHoraHusoGenRegistro=${record.generatedAt.trim()}`
  ].join('&');
}

/** Hexadecimal, mayúsculas, 64 caracteres. */
export const computeVerifactuHash = (record: VerifactuRecord): string => createHash('sha256').update(hashInput(record), 'utf8').digest('hex').toUpperCase();

/** Reconstruye el registro de una factura desde lo guardado: el mismo que se usó para calcular su huella. */
export function recordOfInvoice(
  invoice: { invoiceNumber: string; invoiceType?: string; taxAmountCents: number; totalAmountCents: number; prevVerifactuHash: string | null; issuedAt: Date },
  issuerTaxId: string
): VerifactuRecord {
  return {
    issuerTaxId,
    invoiceNumber: invoice.invoiceNumber,
    issueDate: issueDateOf(invoice.issuedAt),
    invoiceType: invoice.invoiceType ?? 'F1',
    taxTotal: formatCents(invoice.taxAmountCents),
    amountTotal: formatCents(invoice.totalAmountCents),
    previousHash: invoice.prevVerifactuHash,
    generatedAt: generatedAtOf(invoice.issuedAt)
  };
}

export function verifactuQrUrl(record: Pick<VerifactuRecord, 'issuerTaxId' | 'invoiceNumber' | 'issueDate' | 'amountTotal'>, baseUrl: string = VERIFACTU_QR_BASE_URL): string {
  const query = new URLSearchParams({ nif: record.issuerTaxId, numserie: record.invoiceNumber, fecha: record.issueDate, importe: record.amountTotal });
  return `${baseUrl}?${query.toString()}`;
}
