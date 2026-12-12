import QRCode from 'qrcode';
import type { InvoiceLineAmounts } from '@/core/finance/invoice-lines';
import { formatCents } from '@/core/finance/money';
import { renderLinesPdf, wrapPdfText, type PdfLine, type PdfQr } from '@/core/pdf/text-pdf';
import type { InvoiceLineKind } from '@/generated/prisma/enums';

/**
 * Factura en PDF (Sprint 5.20b, decisiones 21 y 183): completa (`F1`, a la entidad o al comercio), simplificada (`F2`, a quien compra) y sus rectificativas
 * (`R1`, `R5`), con lo que exige el Reglamento de facturación (RD 1619/2012, arts. 6 y 7): número y serie, fecha, emisor con su NIF (y su domicilio en la
 * completa), destinatario con su NIF y su domicilio en la completa, concepto, base, tipo, cuota y total, y en una rectificativa la factura que corrige. Una
 * simplificada dice «IVA incluido». Varias facturas de una misma compra (la simplificada y sus rectificativas) salen en el mismo documento, una detrás de otra.
 *
 * Solo maquetación: los textos llegan traducidos a través de `t` (`invoiceDocument.*`). Una factura que se envía a la AEAT (Sprint 5.23, decisión 246) lleva al
 * principio el QR tributario, con «QR tributario:» encima y «Factura verificable en la sede electrónica de la AEAT» debajo, en castellano en todos los idiomas
 * (Orden HAC/1177/2024, art. 20, y especificaciones del QR de la AEAT: nivel de corrección M y de 30 a 40 mm). Con el envío apagado no lleva ni QR ni leyenda,
 * porque no sería verificable.
 */

export type InvoiceDocumentTranslator = (key: string, values?: Record<string, string>) => string;
export type InvoiceDocumentType = 'F1' | 'F2' | 'R1' | 'R5';
// Los mismos tipos de línea que guarda la base (`InvoiceLineKind`) y la misma forma que las del libro (`InvoiceLineAmounts`): una línea nueva solo se añade allí.
export type InvoiceDocumentLineKind = InvoiceLineKind;

export type InvoiceDocumentLine = InvoiceLineAmounts;

export interface InvoiceDocumentData {
  invoiceNumber: string;
  invoiceType: InvoiceDocumentType;
  issuedAt: Date;
  issuer: { name: string | null; taxId: string | null; address: string | null };
  /** Destinatario de una completa o de su rectificativa; `null` en una simplificada. */
  recipient: { name: string | null; taxId: string | null; address: string | null } | null;
  /** Cumplido el plazo de conservación (tabla de plazos §3.1) se borran el nombre, el NIF y el domicilio del destinatario. */
  recipientPurged: boolean;
  rectifies: { invoiceNumber: string; issuedAt: Date } | null;
  concept: string;
  lines: readonly InvoiceDocumentLine[];
  baseAmountCents: number;
  taxAmountCents: number;
  totalAmountCents: number;
  /** Dirección del QR tributario de la AEAT; `null` si la factura no se envía (con el envío a la AEAT apagado al emitirla). */
  verifactuQrUrl: string | null;
}

export interface InvoiceDocumentInput {
  invoices: readonly InvoiceDocumentData[];
  /** Nota del pie: de qué es la factura y de qué no (`purchase` a quien compra, `payout` a la entidad, `sponsor` al comercio). */
  note: 'purchase' | 'payout' | 'sponsor' | 'entityCharge' | 'entityBreach' | 'korumService';
  generatedAt: Date;
  locale: 'es' | 'ca' | 'en';
}

const SIMPLIFIED: ReadonlySet<InvoiceDocumentType> = new Set(['F2', 'R5']);
const RECTIFICATION: ReadonlySet<InvoiceDocumentType> = new Set(['R1', 'R5']);

/** «21 %» a partir de puntos básicos, sin coma flotante: el tipo de IVA siempre es un número entero de puntos básicos. */
function ratePercent(bps: number, locale: InvoiceDocumentInput['locale']): string {
  const whole = Math.trunc(bps / 100);
  const fraction = bps % 100;
  // En inglés, «21%» con punto decimal; en castellano y catalán, «21 %» con coma.
  const [decimal, sign] = locale === 'en' ? ['.', '%'] : [',', ' %'];
  return fraction === 0 ? `${whole}${sign}` : `${whole}${decimal}${String(fraction).padStart(2, '0').replace(/0$/, '')}${sign}`;
}

/** Matriz del QR tributario, con el nivel de corrección M que pide la AEAT. */
export function verifactuQrMatrix(url: string): PdfQr {
  const { modules } = QRCode.create(url, { errorCorrectionLevel: 'M' });
  return { size: modules.size, data: modules.data };
}

export function buildInvoiceDocumentLines(input: InvoiceDocumentInput, t: InvoiceDocumentTranslator): PdfLine[] {
  const money = (cents: number) => formatCents(cents, input.locale);
  const day = (value: Date) => new Intl.DateTimeFormat(input.locale === 'en' ? 'en-GB' : input.locale, { dateStyle: 'long', timeZone: 'Europe/Madrid' }).format(value);
  const lines: PdfLine[] = [];
  const paragraph = (text: string) => {
    for (const line of wrapPdfText(text)) lines.push({ style: 'body', text: line });
  };
  const blank = () => lines.push({ style: 'body', text: '' });

  for (const [index, invoice] of input.invoices.entries()) {
    if (index > 0) {
      blank();
      blank();
    }
    if (invoice.verifactuQrUrl) {
      lines.push({ style: 'body', text: t('qrTitle'), keepWithNext: true });
      lines.push({ style: 'qr', text: invoice.verifactuQrUrl, qr: verifactuQrMatrix(invoice.verifactuQrUrl), keepWithNext: true });
      lines.push({ style: 'body', text: t('verifactu') });
      blank();
    }
    lines.push({ style: 'title', text: t(`title.${invoice.invoiceType}`) });
    lines.push({ style: 'body', text: `${t('number')}: ${invoice.invoiceNumber}` });
    lines.push({ style: 'body', text: `${t('issuedAt')}: ${day(invoice.issuedAt)}` });
    if (RECTIFICATION.has(invoice.invoiceType) && invoice.rectifies) {
      paragraph(t('rectifies', { number: invoice.rectifies.invoiceNumber, date: day(invoice.rectifies.issuedAt) }));
    }
    blank();

    lines.push({ style: 'heading', text: t('issuer') });
    if (invoice.issuer.name) paragraph(invoice.issuer.name);
    if (invoice.issuer.taxId) lines.push({ style: 'body', text: `${t('taxId')}: ${invoice.issuer.taxId}` });
    if (invoice.issuer.address) paragraph(invoice.issuer.address);
    blank();

    if (!SIMPLIFIED.has(invoice.invoiceType)) {
      lines.push({ style: 'heading', text: t('recipient') });
      if (invoice.recipientPurged || !invoice.recipient) paragraph(t('recipientPurged'));
      else {
        if (invoice.recipient.name) paragraph(invoice.recipient.name);
        if (invoice.recipient.taxId) lines.push({ style: 'body', text: `${t('taxId')}: ${invoice.recipient.taxId}` });
        if (invoice.recipient.address) paragraph(invoice.recipient.address);
      }
      blank();
    }

    lines.push({ style: 'heading', text: t('concept') });
    paragraph(invoice.concept);
    blank();

    lines.push({ style: 'heading', text: t('detail') });
    for (const line of invoice.lines) {
      lines.push({ style: 'body', text: `${t(`line.${line.kind}`)}`, keepWithNext: true });
      lines.push({
        style: 'body',
        text: `   ${t('lineAmounts', { base: money(line.baseAmountCents), rate: ratePercent(line.taxRateBps, input.locale), tax: money(line.taxAmountCents), total: money(line.totalAmountCents) })}`
      });
    }
    blank();

    lines.push({ style: 'heading', text: t('totals') });
    lines.push({ style: 'body', text: `${t('base')}: ${money(invoice.baseAmountCents)}` });
    lines.push({ style: 'body', text: `${t('tax', { rate: ratePercent(invoice.lines[0]?.taxRateBps ?? 2100, input.locale) })}: ${money(invoice.taxAmountCents)}` });
    lines.push({ style: 'heading', text: `${t('total')}: ${money(invoice.totalAmountCents)}${SIMPLIFIED.has(invoice.invoiceType) ? ` (${t('vatIncluded')})` : ''}` });
  }

  blank();
  lines.push({ style: 'heading', text: t('notes') });
  paragraph(t(`note.${input.note}`));
  blank();
  lines.push({ style: 'body', text: t('generated', { date: day(input.generatedAt) }) });
  return lines;
}

export function renderInvoiceDocumentPdf(input: InvoiceDocumentInput, t: InvoiceDocumentTranslator): Uint8Array {
  const first = input.invoices[0];
  return renderLinesPdf(buildInvoiceDocumentLines(input, t), { keepHeadings: true, ...(first ? { title: first.invoiceNumber } : {}) });
}
