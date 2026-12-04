import { getFormatter, getTranslations } from 'next-intl/server';
import { CurrencyText } from '@/components/ui/currency-text';
import { formatBps, formatCents } from '@/core/finance/money';
import { Link } from '@/i18n/navigation';
import type { Locale } from '@/i18n/routing';
import type { DebtSummaryView } from '@/services/panel/campaign-payouts-data';

const STAGE_STYLE = { IN_TERM: 'bg-slate-100 text-slate-900', OVERDUE: 'bg-amber-100 text-amber-950', FULL: 'bg-red-100 text-red-950' } as const;

/**
 * Lo que la entidad debe a KORUM (Sprint 5.20c, decisiones 190 a 192): cada deuda viva con de dónde sale (el cargo por las devoluciones que provocó, `CD-n`, o lo
 * reclamado tras un contracargo, `CB-n`), lo que queda, el plazo y desde cuándo se cobra entera (la etapa del cobro la decide la deuda más antigua, decisión 191);
 * cómo se descuenta de las liquidaciones; y, si alguna ha vencido, que no se puede publicar nada nuevo (o que KORUM levantó ese bloqueo). Solo dice lo que existe hoy: se descuenta de las liquidaciones, y para otra forma de pago o un desacuerdo se escribe a KORUM
 * desde el buzón prioritario (el pago desde el panel llega en el Sprint 5.20c2). Lo ven quienes firman y el Super-Admin; no tiene nada que firmar.
 */
export async function OrganizationDebts({ orgSlug, locale, summary }: { orgSlug: string; locale: Locale; summary: DebtSummaryView }) {
  if (summary.debts.length === 0) return null;
  const [t, format] = await Promise.all([getTranslations({ locale, namespace: 'panel.payouts.debts' }), getFormatter({ locale })]);
  const day = (iso: string) => format.dateTime(new Date(iso), { dateStyle: 'long', timeZone: 'Europe/Madrid' });
  const { rules } = summary;

  return (
    <section id="deudas" aria-labelledby="organization-debts" className="flex scroll-mt-24 flex-col gap-3" data-testid="organization-debts">
      <h2 id="organization-debts" className="font-corp text-xl font-extrabold text-varsity-navy">
        {t('title')}
      </h2>
      <p className="max-w-3xl text-sm text-ink-soft">
        {t('intro', {
          term: rules.termDays,
          full: rules.fullCollectionDays,
          small: formatCents(rules.smallCents, locale),
          inTerm: formatBps(rules.inTermBps, locale),
          overdue: formatBps(rules.overdueBps, locale)
        })}
      </p>
      {summary.publishBlocked ? (
        <p role="status" className="rounded-xl border-2 border-red-300 bg-red-50 p-3 text-sm font-semibold text-red-950" data-testid="organization-debts-blocked">
          {`⛔ ${t('blocked')}`}
        </p>
      ) : null}
      <p className="w-fit rounded-xl border-2 border-amber-300 bg-amber-50 p-3 font-corp text-sm font-extrabold tabular-nums text-amber-950" data-testid="organization-debts-total">
        {t('total', { amount: formatCents(summary.outstandingCents, locale) })}
      </p>
      <ul className="flex flex-col gap-3">
        {summary.debts.map((debt) => (
          <li key={debt.id} className="korum-trust-vault flex flex-col gap-2 rounded-xl border-2 border-varsity-navy/15 bg-white p-4" data-testid={`organization-debt-${debt.id}`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="wrap-break-word font-corp font-extrabold text-varsity-navy">{`${debt.reference} · ${debt.title}`}</span>
              <span className={`rounded-full px-2.5 py-0.5 text-xs font-extrabold ${STAGE_STYLE[debt.stage]}`} data-testid={`organization-debt-stage-${debt.id}`}>
                {t(`stages.${debt.stage}`)}
              </span>
            </div>
            <p className="font-corp text-sm tabular-nums text-ink-soft">{`${debt.walletEscrowId} · ${t(`origins.${debt.origin}`, { reference: debt.sourceReference })}`}</p>
            <p className="flex flex-wrap items-baseline gap-2 font-corp tabular-nums text-varsity-navy">
              <span className="text-sm font-bold">{t('outstanding')}</span>
              <span className="text-lg font-extrabold" data-testid={`organization-debt-outstanding-${debt.id}`}>
                <CurrencyText cents={debt.outstandingCents} />
              </span>
              {debt.outstandingCents !== debt.originalCents ? <span className="text-sm text-ink-soft">{t('of', { amount: formatCents(debt.originalCents, locale) })}</span> : null}
            </p>
            <p className="text-sm text-ink" data-testid={`organization-debt-due-${debt.id}`}>
              {debt.stage === 'IN_TERM'
                ? t(summary.collectionStage === 'FULL' ? 'dueInTermCollectedInFull' : 'dueInTerm', { date: day(debt.dueAt), full: day(debt.fullCollectionFrom) })
                : debt.stage === 'OVERDUE'
                  ? t(debt.blockLifted ? 'dueOverdueLifted' : 'dueOverdue', { date: day(debt.dueAt), full: day(debt.fullCollectionFrom) })
                  : t(debt.blockLifted ? 'dueFullLifted' : 'dueFull', { date: day(debt.dueAt) })}
            </p>
          </li>
        ))}
      </ul>
      <p className="max-w-3xl text-sm text-ink-soft">
        {t('help')}{' '}
        <Link href={`/panel/${orgSlug}/soporte`} className="inline-flex min-h-11 items-center font-bold text-varsity-navy underline underline-offset-4" data-testid="organization-debts-support">
          {t('helpCta')}
        </Link>
      </p>
    </section>
  );
}
