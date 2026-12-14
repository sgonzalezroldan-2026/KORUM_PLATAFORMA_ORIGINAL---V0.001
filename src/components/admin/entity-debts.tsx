import { getFormatter, getTranslations } from 'next-intl/server';
import { CurrencyText } from '@/components/ui/currency-text';
import { addCalendarDays } from '@/core/finance/entity-debt-rules';
import { madridIsoDate } from '@/core/studio/madrid-dates';
import { Link } from '@/i18n/navigation';
import type { Locale } from '@/i18n/routing';
import { MADRID_DATE_TIME } from '@/lib/madrid-date-time';
import { DEBT_EXTENSION_MAX_DAYS } from '@/services/admin/entity-debts-admin.service';
import type { DebtConsoleRow } from '@/services/admin/entity-debts-console';
import { DebtAdjustForm } from './debt-adjust-form';

const DAY = { dateStyle: 'medium', timeZone: 'Europe/Madrid' } as const;
const STAGE_STYLE = { IN_TERM: 'bg-slate-100 text-slate-900', OVERDUE: 'bg-amber-100 text-amber-950', FULL: 'bg-red-100 text-red-950' } as const;

/**
 * Tarjetas de las deudas de las entidades (Sprint 5.20c, decisión 190): de dónde sale cada una (el cargo por las devoluciones que provocó, `CD-n`, lo reclamado
 * tras un contracargo, `CB-n`, o, desde el Sprint 5.20c3, la que puso KORUM por un incumplimiento, con su tipo, su motivo y su explicación), lo que se debía y lo que queda, el plazo, desde cuándo se cobra entera, si bloquea publicar y sus movimientos (lo descontado de
 * cada liquidación, lo rebajado y lo que se dejó de reclamar). En las vivas, debajo, lo que se puede hacer con ella. Sin datos de personas.
 */
export async function EntityDebts({ debts, locale, emptyKey }: { debts: DebtConsoleRow[]; locale: Locale; emptyKey: 'emptyOpen' | 'emptySettled' }) {
  const [t, format] = await Promise.all([getTranslations({ locale, namespace: 'admin.debts' }), getFormatter({ locale })]);
  if (debts.length === 0) {
    return (
      <p className="rounded-xl bg-white p-4 text-ink-soft" data-testid={`debts-${emptyKey}`}>
        {t(emptyKey)}
      </p>
    );
  }
  // Un plazo termina a las 23:59 de España: pasada esa hora, «hoy» ya no sirve como plazo nuevo y el primer día que se ofrece es mañana.
  const now = new Date();
  const today = madridIsoDate(new Date(now.getTime() + 60_000));
  const maxDay = addCalendarDays(today, DEBT_EXTENSION_MAX_DAYS);
  return (
    <ul className="flex flex-col gap-4" data-testid={emptyKey === 'emptyOpen' ? 'debts-open' : 'debts-settled'}>
      {debts.map((debt) => {
        const dayAfterDue = addCalendarDays(madridIsoDate(new Date(debt.dueAt)), 1);
        const minDay = dayAfterDue > today ? dayAfterDue : today;
        return (
          <li key={debt.id} id={`deuda-${debt.id}`} className="flex scroll-mt-24 flex-col gap-3 rounded-2xl border-2 border-varsity-navy/20 bg-white p-4" data-testid={`debt-${debt.id}`}>
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="flex flex-col gap-1">
                <h3 className="font-corp text-lg font-extrabold text-varsity-navy wrap-anywhere">{`${debt.reference} · ${debt.initiativeTitle}`}</h3>
                <Link href={`/admin/entidades/${debt.organizationId}`} className="inline-flex min-h-11 w-fit items-center font-semibold text-varsity-navy underline">
                  {debt.organizationName}
                </Link>
              </div>
              <p className={`rounded-full px-3 py-1 text-sm font-bold ${debt.settledAt ? 'bg-emerald-100 text-emerald-950' : STAGE_STYLE[debt.stage]}`} data-testid={`debt-stage-${debt.id}`}>
                {debt.settledAt ? t('stages.SETTLED') : t(`stages.${debt.stage}`)}
              </p>
            </div>
            <dl className="mobile-stack grid gap-3 text-sm sm:grid-cols-2">
              <div>
                <dt className="font-bold text-varsity-navy">{t('fields.origin')}</dt>
                <dd>{t(`origins.${debt.origin}`, { reference: debt.sourceReference })}</dd>
              </div>
              <div>
                <dt className="font-bold text-varsity-navy">{t('fields.invoice')}</dt>
                <dd className="font-corp tabular-nums wrap-anywhere">{debt.invoiced ? (debt.invoiceNumber ?? t('invoicePending')) : t(debt.origin === 'CHARGEBACK_CLAIM' ? 'noInvoiceClaim' : 'noInvoicePenalty')}</dd>
              </div>
              {debt.breach ? (
                <>
                  <div>
                    <dt className="font-bold text-varsity-navy">{t('fields.breachKind')}</dt>
                    <dd data-testid={`debt-breach-kind-${debt.id}`}>{t(`breach.kinds.${debt.breach.kind}`)}</dd>
                  </div>
                  <div>
                    <dt className="font-bold text-varsity-navy">{t('fields.breachReason')}</dt>
                    <dd>{t(`breach.reasons.${debt.breach.reason}`)}</dd>
                  </div>
                  <div className="sm:col-span-2">
                    <dt className="font-bold text-varsity-navy">{t('fields.breachExplanation')}</dt>
                    <dd className="whitespace-pre-line wrap-anywhere">{debt.breach.explanation}</dd>
                  </div>
                </>
              ) : null}
              <div>
                <dt className="font-bold text-varsity-navy">{t('fields.original')}</dt>
                <dd className="font-corp tabular-nums">
                  <CurrencyText cents={debt.originalCents} />
                </dd>
              </div>
              <div>
                <dt className="font-bold text-varsity-navy">{t('fields.outstanding')}</dt>
                <dd className="font-corp tabular-nums" data-testid={`debt-outstanding-${debt.id}`}>
                  <CurrencyText cents={debt.outstandingCents} />
                </dd>
              </div>
              <div>
                <dt className="font-bold text-varsity-navy">{t('fields.noticeAt')}</dt>
                <dd>{format.dateTime(new Date(debt.noticeAt), MADRID_DATE_TIME)}</dd>
              </div>
              <div>
                <dt className="font-bold text-varsity-navy">{t('fields.dueAt')}</dt>
                <dd data-testid={`debt-due-${debt.id}`}>{format.dateTime(new Date(debt.dueAt), DAY)}</dd>
              </div>
              {debt.settledAt ? (
                <div>
                  <dt className="font-bold text-varsity-navy">{t('fields.settledAt')}</dt>
                  <dd>{format.dateTime(new Date(debt.settledAt), MADRID_DATE_TIME)}</dd>
                </div>
              ) : (
                <>
                  <div>
                    <dt className="font-bold text-varsity-navy">{t('fields.fullCollectionAt')}</dt>
                    <dd>{format.dateTime(new Date(debt.fullCollectionFrom), DAY)}</dd>
                  </div>
                  <div>
                    <dt className="font-bold text-varsity-navy">{t('fields.publishing')}</dt>
                    <dd data-testid={`debt-block-${debt.id}`}>{t(debt.blocksPublishing ? 'publishing.blocked' : debt.blockLifted ? 'publishing.lifted' : 'publishing.free')}</dd>
                  </div>
                </>
              )}
            </dl>
            {debt.movements.length > 0 ? (
              <div className="flex flex-col gap-1 text-sm">
                <h4 className="font-bold text-varsity-navy">{t('movements.title')}</h4>
                <ul className="flex flex-col gap-1" data-testid={`debt-movements-${debt.id}`}>
                  {debt.movements.map((movement, index) => (
                    <li key={index} className="flex flex-wrap gap-x-2">
                      <span>{format.dateTime(new Date(movement.createdAt), MADRID_DATE_TIME)}</span>
                      <span className="font-semibold">
                        {movement.kind === 'PAYOUT_COLLECTION'
                          ? t('movements.PAYOUT_COLLECTION', { payout: movement.payoutReference ?? '' })
                          : movement.kind === 'PANEL_PAYMENT' || movement.kind === 'PANEL_PAYMENT_REVERSED'
                            ? t(`movements.${movement.kind}`, { order: movement.paymentOrder ?? '' })
                            : t(`movements.${movement.kind}`, { reason: movement.reason ? t(`reasons.${movement.reason}`) : '' })}
                      </span>
                      <span className="font-corp tabular-nums">
                        <CurrencyText cents={movement.amountCents} />
                      </span>
                      {movement.rectificationNumber ? <span className="font-corp tabular-nums">{t('movements.rectification', { number: movement.rectificationNumber })}</span> : null}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {debt.settledAt === null ? (
              <DebtAdjustForm
                debtId={debt.id}
                reference={debt.reference}
                origin={debt.origin}
                invoiced={debt.invoiced}
                outstandingCents={debt.outstandingCents}
                hasInvoice={debt.invoiceNumber !== null}
                claimFeeLeft={debt.claimFeeLeft}
                blocksPublishing={debt.blocksPublishing}
                minDay={minDay}
                maxDay={maxDay}
              />
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
