import { isTestQrUrl } from '@/core/tax/verifactu/huella';
import type { EmailContent, EmailInvoice, TemplateContext } from './email-content';

/**
 * Bloque de la factura simplificada en el email de una compra (Sprint 5.20b, decisión 21; skill korum-fiscal-invoicing §2): un solo email, sin adjuntos,
 * con los datos de la factura y el enlace a su PDF. Si la emisión quedó pendiente (faltan los datos del emisor en la consola), dice que se está preparando
 * y deja el mismo enlace, que la abrirá en cuanto exista. Una factura enviada a la AEAT (Sprint 5.23) añade el QR tributario (como imagen adjunta, porque los
 * clientes de correo no pintan SVG), con «QR tributario:» y la leyenda de Veri*factu en castellano y el enlace para comprobarla en la AEAT.
 */
export function invoiceBlock(invoice: EmailInvoice, context: Pick<TemplateContext, 't' | 'formatMoney' | 'formatDate'>): NonNullable<EmailContent['invoice']> {
  const { t, formatMoney } = context;
  const link = { label: t('invoice.download'), url: invoice.url };
  if (invoice.status === 'PENDING') return { title: t('invoice.title'), facts: [], note: t('invoice.pending'), link };
  const facts = [
    { label: t('invoice.number'), value: t('invoice.numberValue', { number: invoice.invoiceNumber, date: context.formatDate(invoice.issuedAt) }) },
    ...invoice.lines.map((line) => ({ label: t(`invoice.line.${line.kind}`), value: formatMoney(line.totalAmountCents) })),
    { label: t('invoice.base'), value: formatMoney(invoice.baseAmountCents) },
    { label: t('invoice.tax'), value: formatMoney(invoice.taxAmountCents) }
  ];
  if (invoice.rectifiedCents !== 0) facts.push({ label: t('invoice.rectified'), value: formatMoney(invoice.rectifiedCents) });
  return {
    title: t('invoice.title'),
    facts,
    note: t('invoice.note', { issuer: invoice.issuerName ?? 'KORUM', taxId: invoice.issuerTaxId ?? '' }),
    link,
    ...(invoice.verifactuQrUrl
      ? { verifactu: { title: t('invoice.qrTitle'), legend: t('invoice.verifactu'), attached: t('invoice.qrAttached'), link: { label: t(isTestQrUrl(invoice.verifactuQrUrl) ? 'invoice.verifyTest' : 'invoice.verify'), url: invoice.verifactuQrUrl } } }
      : {})
  };
}
