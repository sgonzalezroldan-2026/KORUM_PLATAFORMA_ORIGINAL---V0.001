import { getFormatter, getTranslations } from 'next-intl/server';
import { CurrencyText } from '@/components/ui/currency-text';
import { formatCents, type MoneyLocale } from '@/core/finance/money';
import { Link } from '@/i18n/navigation';
import { isLocale } from '@/i18n/routing';
import { MADRID_DATE_TIME } from '@/lib/madrid-date-time';
import type { ExemptPayoutRow } from '@/services/admin/exempt-payouts';

/**
 * Liquidaciones de las campañas al 0 % (Sprint 5.20c3, N32): para comprobar que el dinero fue al destino declarado. Cada tarjeta dice el destino, a quién se
 * pagaría y la fecha de la actividad, lo recaudado y lo entregado, quién confirmó con su casilla el destino (por su puesto) y cuándo, o que salió como entrega
 * automática, los justificantes (se abren en una pestaña nueva, con registro) y las deudas por incumplimiento que ya tiene. Solo se lee: si el dinero no fue a lo
 * declarado, la deuda se pone desde la ficha 360º de la entidad.
 */
export async function ExemptPayouts({ rows, locale }: { rows: ExemptPayoutRow[]; locale: string }) {
  const [t, tPurpose, tRole, tStatus, format] = await Promise.all([
    getTranslations({ locale, namespace: 'admin.exemptReviews.payouts' }),
    getTranslations({ locale, namespace: 'panel.studio.exempt.purposes' }),
    getTranslations({ locale, namespace: 'admin.org360.seats.role' }),
    getTranslations({ locale, namespace: 'admin.exemptReviews.payouts.status' }),
    getFormatter({ locale })
  ]);
  const money: MoneyLocale = isLocale(locale) ? locale : 'es';
  if (rows.length === 0) {
    return (
      <p className="rounded-xl bg-white p-4 text-ink-soft" data-testid="exempt-payouts-empty">
        {t('empty')}
      </p>
    );
  }
  return (
    <ul className="flex flex-col gap-4" data-testid="exempt-payouts">
      {rows.map((row) => {
        const query = new URLSearchParams({ orgSlug: row.organizationSlug }).toString();
        const payoutEvidenceHref = row.payoutEvidenceFileId ? `/api/panel/liquidaciones/factura/${row.payoutEvidenceFileId}?${query}` : null;
        const reviewEvidenceHref = row.reviewEvidenceFileId ? `/api/panel/campana-justificante/${row.reviewEvidenceFileId}?${query}` : null;
        const confirmation =
          row.confirmation.kind === 'AUTOMATIC'
            ? t('confirmation.automatic', { date: format.dateTime(new Date(row.confirmation.at), MADRID_DATE_TIME) })
            : row.confirmation.kind === 'CONFIRMED'
              ? row.confirmation.role
                ? t('confirmation.byRole', { role: tRole(row.confirmation.role), date: format.dateTime(new Date(row.confirmation.at), MADRID_DATE_TIME) })
                : t('confirmation.confirmed', { date: format.dateTime(new Date(row.confirmation.at), MADRID_DATE_TIME) })
              : t('confirmation.none');
        return (
          <li key={row.payoutId} className="flex flex-col gap-3 rounded-2xl border-2 border-varsity-navy/20 bg-white p-4" data-testid={`exempt-payout-${row.payoutId}`}>
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="flex flex-col gap-1">
                <p className="font-corp text-lg font-extrabold text-varsity-navy wrap-anywhere">{`${row.title} · ${row.walletEscrowId}`}</p>
                <Link href={`/admin/entidades/${row.organizationId}`} className="inline-flex min-h-11 w-fit items-center font-semibold text-varsity-navy underline">
                  {row.organizationName}
                </Link>
              </div>
              <div className="flex flex-wrap gap-2 text-sm">
                {row.sealed ? <span className="rounded-full bg-emerald-100 px-3 py-1 font-bold text-emerald-950">{t('sealed')}</span> : <span className="rounded-full bg-slate-100 px-3 py-1 font-semibold text-ink-soft">{t('notSealed')}</span>}
                <span className="rounded-full bg-slate-100 px-3 py-1 font-semibold text-ink-soft">{tStatus(row.status)}</span>
              </div>
            </div>
            <dl className="mobile-stack grid gap-2 text-sm md:grid-cols-2">
              <div>
                <dt className="font-semibold text-ink-soft">{t('fields.purpose')}</dt>
                <dd className="font-bold">{tPurpose(row.purposeType)}</dd>
              </div>
              <div>
                <dt className="font-semibold text-ink-soft">{t('fields.payee')}</dt>
                <dd className="wrap-anywhere">{row.payeeName ?? t('fields.none')}</dd>
              </div>
              <div>
                <dt className="font-semibold text-ink-soft">{t('fields.activity')}</dt>
                <dd>{row.activityOn ? format.dateTime(new Date(`${row.activityOn}T12:00:00Z`), { dateStyle: 'long', timeZone: 'Europe/Madrid' }) : t('fields.noDate')}</dd>
              </div>
              <div>
                <dt className="font-semibold text-ink-soft">{t('fields.approvedAt')}</dt>
                <dd>{row.approvedAt ? format.dateTime(new Date(row.approvedAt), MADRID_DATE_TIME) : t('fields.none')}</dd>
              </div>
              <div>
                <dt className="font-semibold text-ink-soft">{t('fields.raised')}</dt>
                <dd>
                  <CurrencyText cents={row.raisedCents} className="font-bold" />
                </dd>
              </div>
              <div>
                <dt className="font-semibold text-ink-soft">{t('fields.netPaid')}</dt>
                <dd>
                  <CurrencyText cents={row.netPaidCents} className="font-bold" />
                </dd>
              </div>
              <div className="md:col-span-2">
                <dt className="font-semibold text-ink-soft">{t('fields.confirmation')}</dt>
                <dd data-testid={`exempt-payout-confirmation-${row.payoutId}`} data-confirmation={row.confirmation.kind}>
                  {confirmation}
                </dd>
              </div>
            </dl>
            <div className="flex flex-col gap-1 text-sm">
              {payoutEvidenceHref ? (
                <a href={payoutEvidenceHref} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 w-fit items-center font-bold text-varsity-navy underline underline-offset-4" data-testid={`exempt-payout-evidence-${row.payoutId}`}>
                  {t('openPayoutEvidence')}
                </a>
              ) : (
                <p className="text-ink-soft">{t('noPayoutEvidence')}</p>
              )}
              {reviewEvidenceHref ? (
                <a href={reviewEvidenceHref} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 w-fit items-center font-bold text-varsity-navy underline underline-offset-4">
                  {t('openReviewEvidence')}
                </a>
              ) : null}
            </div>
            {row.breachDebts.length > 0 ? (
              <div className="flex flex-col gap-1 text-sm" data-testid={`exempt-payout-debts-${row.payoutId}`}>
                <p className="font-semibold">{t('debtsTitle')}</p>
                <ul className="flex flex-col gap-1">
                  {row.breachDebts.map((debt) => (
                    <li key={debt.reference}>
                      {t('debtLine', { reference: debt.reference, breachKind: debt.kind, amount: formatCents(debt.originalCents, money), outstanding: formatCents(debt.outstandingCents, money) })}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {row.closed ? (
              <Link href={`/admin/entidades/${row.organizationId}#deuda-manual`} className="inline-flex min-h-11 w-fit items-center font-bold text-varsity-navy underline underline-offset-4" data-testid={`exempt-payout-breach-${row.payoutId}`}>
                {t('imposeDebt')}
              </Link>
            ) : (
              <p className="text-sm text-ink-soft" data-testid={`exempt-payout-breach-later-${row.payoutId}`}>
                {t('imposeDebtAfterClose')}
              </p>
            )}
          </li>
        );
      })}
    </ul>
  );
}
