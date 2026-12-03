import { getFormatter, getTranslations } from 'next-intl/server';
import { CurrencyText } from '@/components/ui/currency-text';
import type { OrgInvoiceView } from '@/services/admin/org-360-data';

const DATE = { dateStyle: 'medium', timeZone: 'Europe/Madrid' } as const;

/**
 * Facturas Veri*factu de la entidad, de la más reciente a la más antigua (las 100 últimas): número, fecha, concepto, total y estado ante el proveedor.
 * Una rectificativa (`R1`, `R5`) lo dice con texto y su importe puede ser negativo; una simplificada (`F2`, `R5`, Sprint 5.20b) es la de quien compra. Cada una
 * se descarga en PDF. Reenviar o resolver una factura atascada se hace desde su alerta en la portada.
 */
export async function OrgInvoices({ invoices, locale }: { invoices: OrgInvoiceView[]; locale: string }) {
  const t = await getTranslations({ locale, namespace: 'admin.org360.invoices' });
  const format = await getFormatter({ locale });

  if (invoices.length === 0) return <p className="text-ink-soft">{t('none')}</p>;
  return (
    <div className="overflow-x-auto" tabIndex={0} role="region" aria-label={t('region')} data-testid="org-invoices">
      <table className="w-full min-w-176 border-collapse text-start">
        <caption className="sr-only">{t('caption')}</caption>
        <thead>
          <tr className="border-b-2 border-varsity-navy/20 text-sm">
            <th scope="col" className="px-2 py-2 text-start font-corp font-bold">
              {t('number')}
            </th>
            <th scope="col" className="px-2 py-2 text-start font-corp font-bold">
              {t('date')}
            </th>
            <th scope="col" className="px-2 py-2 text-start font-corp font-bold">
              {t('concept')}
            </th>
            <th scope="col" className="px-2 py-2 text-end font-corp font-bold">
              {t('total')}
            </th>
            <th scope="col" className="px-2 py-2 text-start font-corp font-bold">
              {t('status')}
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-patio-rule">
          {invoices.map((invoice) => (
            <tr key={invoice.id} data-invoice={invoice.invoiceNumber}>
              <th scope="row" className="px-2 py-2 text-start font-mono text-sm font-bold">
                {invoice.invoiceNumber}
                {invoice.invoiceType === 'R1' || invoice.invoiceType === 'R5' ? <span className="ms-2 rounded bg-amber-100 px-1.5 py-0.5 font-sans text-xs text-amber-950">{t('rectification')}</span> : null}
                {invoice.invoiceType === 'F2' || invoice.invoiceType === 'R5' ? <span className="ms-2 rounded bg-varsity-navy/10 px-1.5 py-0.5 font-sans text-xs text-varsity-navy">{t('simplified')}</span> : null}
                <a
                  href={`/api/admin/facturas/${invoice.id}?lang=${locale}`}
                  className="ms-2 inline-flex min-h-11 min-w-11 items-center justify-center font-sans text-sm underline underline-offset-4"
                  aria-label={t('download', { number: invoice.invoiceNumber })}
                  data-testid={`org-invoice-pdf-${invoice.id}`}
                >
                  {t('pdf')}
                </a>
              </th>
              <td className="px-2 py-2 whitespace-nowrap">{format.dateTime(new Date(invoice.issuedAt), DATE)}</td>
              <td className="px-2 py-2">{invoice.concept}</td>
              <td className={`px-2 py-2 text-end ${invoice.totalAmountCents < 0 ? 'text-red-800' : ''}`}>
                <CurrencyText cents={invoice.totalAmountCents} className="font-bold" />
              </td>
              <td className="px-2 py-2 font-semibold">{t(`state.${invoice.verifactuStatus}` as 'state.PENDING')}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
