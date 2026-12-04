import { getFormatter, getTranslations } from 'next-intl/server';
import { CurrencyText } from '@/components/ui/currency-text';
import { formatCents } from '@/core/finance/money';
import type { Locale } from '@/i18n/routing';
import type { EntityChargeView } from '@/services/panel/campaign-payouts-data';

/**
 * Cargos por devoluciones (Sprint 5.20b2; decisiones 63, 69, 70, 179, 184 y 185): lo que la entidad paga a KORUM por las devoluciones que provocó en cada venta,
 * cuánto se descontó de su liquidación, lo que queda como deuda (su aviso y su cobro llegan con el Sprint 5.20c) y la factura, que descarga quien firma.
 */
export async function EntityCharges({ orgSlug, locale, charges, totals }: { orgSlug: string; locale: Locale; charges: EntityChargeView[]; totals: { count: number; debtCents: number } }) {
  const [t, format] = await Promise.all([getTranslations({ locale, namespace: 'panel.payouts.charges' }), getFormatter({ locale })]);
  if (charges.length === 0) return null;
  const date = (iso: string) =>
    format.dateTime(new Date(iso), {
      dateStyle: 'medium',
      timeZone: 'Europe/Madrid'
    });
  const money = (cents: number) => formatCents(cents, locale);

  return (
    <section aria-labelledby="entity-charges" className="flex flex-col gap-3" data-testid="entity-charges">
      <h2 id="entity-charges" className="font-corp text-xl font-extrabold text-varsity-navy">
        {t('title')}
      </h2>
      <p className="max-w-3xl text-sm text-ink-soft">{t('intro')}</p>
      {totals.debtCents > 0 ? (
        <p className="w-fit rounded-xl border-2 border-amber-300 bg-amber-50 p-3 font-corp text-sm font-extrabold tabular-nums text-amber-950" data-testid="entity-charges-debt-total">
          {t('debtTotal', { amount: money(totals.debtCents) })}
        </p>
      ) : null}
      <ul className="flex flex-col gap-3">
        {charges.map((charge) => (
          <li
            key={charge.id}
            className="korum-trust-vault flex flex-col gap-2 rounded-xl border-2 border-varsity-navy/15 bg-white p-4"
            data-testid={`entity-charge-${charge.initiativeId}`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="wrap-break-word font-corp font-extrabold text-varsity-navy">{`${charge.reference} · ${charge.title}`}</span>
              <span className="font-corp text-sm tabular-nums text-ink-soft">{date(charge.createdAt)}</span>
            </div>
            <p className="font-corp text-sm tabular-nums text-ink-soft">{`${charge.walletEscrowId} · ${t('refunds', { refunds: charge.refunds })}`}</p>
            <p className="flex flex-wrap items-baseline gap-2 font-corp tabular-nums text-varsity-navy">
              <span className="text-sm font-bold">{t('total')}</span>
              <span className="text-lg font-extrabold">
                <CurrencyText cents={charge.totalCents} />
              </span>
            </p>
            {charge.payoutReference && charge.deductedCents > 0 ? (
              <p className="font-corp text-sm tabular-nums text-ink-soft">
                {t('deducted', {
                  payout: charge.payoutReference,
                  amount: money(charge.deductedCents)
                })}
              </p>
            ) : null}
            {charge.debtCents > 0 ? (
              <p
                className="rounded-xl border-2 border-amber-300 bg-amber-50 p-3 font-corp text-sm font-semibold tabular-nums text-amber-950"
                data-testid={`entity-charge-debt-${charge.initiativeId}`}
              >
                {t('debt', { amount: money(charge.debtCents) })}
              </p>
            ) : (
              <p className="text-sm text-emerald-950">{`✅ ${t('noDebt')}`}</p>
            )}
            {charge.invoice ? (
              <a
                href={`/api/panel/facturas/${charge.invoice.id}?org=${encodeURIComponent(orgSlug)}&lang=${locale}`}
                className="inline-flex min-h-11 w-fit items-center font-bold text-varsity-navy underline underline-offset-4"
                data-testid={`entity-charge-invoice-${charge.initiativeId}`}
              >
                {`🧾 ${t('invoice', { number: charge.invoice.number })}`}
              </a>
            ) : (
              <p className="text-sm text-ink-soft">{t('invoicePending')}</p>
            )}
          </li>
        ))}
      </ul>
      {totals.count > charges.length ? <p className="text-sm text-ink-soft">{t('truncated', { shown: charges.length, total: totals.count })}</p> : null}
    </section>
  );
}
