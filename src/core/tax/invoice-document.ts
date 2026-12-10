import { formatCents } from '@/core/finance/money';
import { renderLinesPdf, wrapPdfText, type PdfLine } from '@/core/pdf/text-pdf';

/**
 * Factura en PDF (Sprint 5.20b, decisiones 21 y 183): completa (`F1`, a la entidad o al comercio), simplificada (`F2`, a quien compra) y sus rectificativas
 * (`R1`, `R5`), con lo que exige el Reglamento de facturación (RD 1619/2012, arts. 6 y 7): número y serie, fecha, emisor con su NIF (y su domicilio en la
 * completa), destinatario con su NIF y su domicilio en la completa, concepto, base, tipo, cuota y total, y en una rectificativa la factura que corrige. Una
 * simplificada dice «IVA incluido». Varias facturas de una misma compra (la simplificada y sus rectificativas) salen en el mismo documento, una detrás de otra.
 *
 * Solo maquetación: los textos llegan traducidos a través de `t` (`invoiceDocument.*`). La leyenda y el QR de Veri*factu llegan con el registro real (Sprint 5.23):
 * hasta entonces el PDF no dice que la factura sea verificable en la Agencia Tributaria, porque aún no lo es.
 */

export type InvoiceDocumentTranslator = (key: string, values?: Record<string, string>) => string;
export type InvoiceDocumentType = 'F1' | 'F2' | 'R1' | 'R5';
export type InvoiceDocumentLineKind =
  | 'BRACKET_FEE'
  | 'MAINTENANCE_FEE'
  | 'GATEWAY_FEE'
  | 'DIGITAL_FEE'
  | 'PLEDGE_FEE'
  | 'SPONSOR_FEE'
  // El cargo a la entidad por las devoluciones que provocó (Sprint 5.20b2).
  | 'REFUNDED_DIGITAL_FEE'
  | 'REFUNDED_GATEWAY_FEE'
  | 'REFUND_COST'
  // La tasa de PAYCOMET de un contracargo perdido que asume la entidad (Sprint 5.20c3d, decisión 225), con el IVA encima.
  | 'CHARGEBACK_FEE'
  // Un servicio que el Super-Admin pide a una entidad (Sprint 5.20c4, decisión 233), con el IVA encima.
  | 'KORUM_SERVICE'
  // La bonificación comercial del Auto-Impulso sobre la comisión (Sprint 5.21, decisiones 81 y 237), en negativo.
  | 'SELF_BOOST_DISCOUNT';

export interface InvoiceDocumentLine {
  kind: InvoiceDocumentLineKind;
  baseAmountCents: number;
  taxRateBps: number;
  taxAmountCents: number;
  totalAmountCents: number;
}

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
