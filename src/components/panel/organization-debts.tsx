import { getFormatter, getTranslations } from 'next-intl/server';
import { CurrencyText } from '@/components/ui/currency-text';
import { formatBps, formatCents } from '@/core/finance/money';
import { Link } from '@/i18n/navigation';
import type { Locale } from '@/i18n/routing';
import type { ClosedBreachDebtView, DebtPaymentView, DebtSummaryView } from '@/services/panel/campaign-payouts-data';
import { DebtFullDeductionToggle } from './debt-full-deduction-toggle';
import { DebtPaymentForm } from './debt-payment-form';

const STAGE_STYLE = { IN_TERM: 'bg-slate-100 text-slate-900', OVERDUE: 'bg-amber-100 text-amber-950', FULL: 'bg-red-100 text-red-950' } as const;

/**
 * Lo que la entidad debe a KORUM (Sprint 5.20c, decisiones 190 a 192): cada deuda viva con de dónde sale (el cargo por las devoluciones que provocó, `CD-n`, lo
 * reclamado tras un contracargo, `CB-n`, o, desde el Sprint 5.20c3, la que puso KORUM por un incumplimiento, con su tipo, su motivo, la explicación de KORUM y
 * su factura o su justificante), lo que queda, el plazo y desde cuándo se cobra entera (la etapa del cobro la decide la deuda más antigua, decisión 191);
 * cómo se descuenta de las liquidaciones; y, si alguna ha vencido, que no se puede publicar nada nuevo (o que KORUM levantó ese bloqueo).
 *
 * Desde el Sprint 5.20c2, quien firma la paga desde aquí (decisiones 188 y 201), pide que se descuente entera de las liquidaciones (decisión 202) o pide un acuerdo
 * a KORUM por el buzón prioritario, citando la deuda; y ve sus pagos con su justificante. El Super-Admin lo ve sin poder pagar. Si ya no se debe nada pero hay
 * pagos, se enseñan igual.
 *
 * Desde el Sprint 5.20c2b dice si los umbrales son los particulares de la entidad (decisión 209) y, suspendida por una deuda vencida, que cada liquidación descuenta
 * primero toda la deuda que quepa (decisión 207).
 *
 * Desde el Sprint 5.20c3, las deudas por incumplimiento ya cerradas siguen aquí con su factura o su justificante.
 */
export async function OrganizationDebts({ orgSlug, locale, summary, canAct }: { orgSlug: string; locale: Locale; summary: DebtSummaryView; canAct: boolean }) {
  if (summary.debts.length === 0 && summary.payments.length === 0 && summary.paymentInProgress === null && summary.closedBreaches.length === 0) return null;
  const [t, format] = await Promise.all([getTranslations({ locale, namespace: 'panel.payouts.debts' }), getFormatter({ locale })]);
  const day = (iso: string) => format.dateTime(new Date(iso), { dateStyle: 'long', timeZone: 'Europe/Madrid' });
  const { rules } = summary;

  return (
    <section id="deudas" aria-labelledby="organization-debts" className="flex scroll-mt-24 flex-col gap-3" data-testid="organization-debts">
      <h2 id="organization-debts" className="font-corp text-xl font-extrabold text-varsity-navy">
        {t('title')}
      </h2>
      {summary.debts.length === 0 ? (
        <p className="w-fit rounded-xl border-2 border-varsity-emerald bg-emerald-50 p-3 font-semibold text-emerald-950" data-testid="organization-debts-none">
          {t('none')}
        </p>
      ) : null}
      {summary.debts.length > 0 ? (
        <p className="max-w-3xl text-sm text-ink-soft">
          {t('intro', {
            term: rules.termDays,
            full: rules.fullCollectionDays,
            small: formatCents(rules.smallCents, locale),
            inTerm: formatBps(rules.inTermBps, locale),
            overdue: formatBps(rules.overdueBps, locale)
          })}
        </p>
      ) : null}
      {summary.debts.length > 0 && summary.ownRules ? (
        <p className="max-w-3xl text-sm text-ink-soft" data-testid="organization-debts-own-rules">
          {t('ownRules')}
        </p>
      ) : null}
      {summary.suspendedForDebt ? (
        <p className="max-w-3xl rounded-xl border-2 border-amber-300 bg-amber-50 p-3 text-sm font-semibold text-amber-950" data-testid="organization-debts-suspended">
          {t('suspendedForDebt')}
        </p>
      ) : null}
      {summary.leaving ? (
        <p className="max-w-3xl rounded-xl border-2 border-amber-300 bg-amber-50 p-3 text-sm font-semibold text-amber-950" data-testid="organization-debts-leaving">
          {t('leaving')}
        </p>
      ) : null}
      {summary.publishBlocked ? (
        <p role="status" className="rounded-xl border-2 border-red-300 bg-red-50 p-3 text-sm font-semibold text-red-950" data-testid="organization-debts-blocked">
          {`⛔ ${t('blocked')}`}
        </p>
      ) : null}
      {summary.debts.length > 0 ? (
        <p className="w-fit rounded-xl border-2 border-amber-300 bg-amber-50 p-3 font-corp text-sm font-extrabold tabular-nums text-amber-950" data-testid="organization-debts-total">
          {t('total', { amount: formatCents(summary.outstandingCents, locale) })}
        </p>
      ) : null}
      <ul className="flex flex-col gap-3">
        {summary.debts.map((debt) => (
          <li key={debt.id} className="korum-trust-vault flex flex-col gap-2 rounded-xl border-2 border-varsity-navy/15 bg-white p-4" data-testid={`organization-debt-${debt.id}`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="wrap-break-word font-corp font-extrabold text-varsity-navy">{`${debt.reference} · ${debt.title}`}</span>
              <span className={`rounded-full px-2.5 py-0.5 text-xs font-extrabold ${STAGE_STYLE[debt.stage]}`} data-testid={`organization-debt-stage-${debt.id}`}>
                {t(`stages.${debt.stage}`)}
              </span>
            </div>
            <p className="font-corp text-sm tabular-nums text-ink-soft">{`${debt.walletEscrowId} · ${t(`origins.${debt.origin}`, { reference: debt.sourceReference, breachKind: debt.breach?.kind ?? 'COMMISSION' })}`}</p>
            {debt.breach ? (
              <div className="flex flex-col gap-1 text-sm" data-testid={`organization-debt-breach-${debt.id}`}>
                <p className="font-semibold text-varsity-navy">{t('breachReason', { reason: t(`breachReasons.${debt.breach.reason}`) })}</p>
                <p className="whitespace-pre-line wrap-anywhere text-ink">{t('breachExplanation', { explanation: debt.breach.explanation })}</p>
              </div>
            ) : null}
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
            <p className="text-sm text-ink-soft" data-testid={`organization-debt-vat-${debt.id}`}>
              {debt.invoiceNumber
                ? t(debt.origin === 'CHARGEBACK_CLAIM' ? 'vatClaimInvoice' : 'vatInvoice', { number: debt.invoiceNumber })
                : !debt.invoiced
                  ? t(debt.origin === 'CHARGEBACK_CLAIM' ? 'vatClaim' : 'vatPenalty')
                  : t(debt.origin === 'BREACH' ? 'vatPendingBreachInvoice' : debt.origin === 'CHARGEBACK_CLAIM' ? 'vatPendingClaimInvoice' : 'vatPendingInvoice')}
            </p>
            {(debt.origin === 'BREACH' || debt.origin === 'CHARGEBACK_CLAIM') && debt.invoiceId !== null ? (
              <a
                href={`/api/panel/facturas/${debt.invoiceId}?org=${encodeURIComponent(orgSlug)}&lang=${locale}`}
                className="inline-flex min-h-11 w-fit items-center text-sm font-bold text-varsity-navy underline underline-offset-4"
                data-testid={`organization-debt-invoice-${debt.id}`}
              >
                {t('downloadInvoice', { number: debt.invoiceNumber ?? '' })}
              </a>
            ) : null}
            {debt.breach?.kind === 'PENALTY' ? (
              <a
                href={`/api/panel/deudas/${debt.id}/justificante?org=${encodeURIComponent(orgSlug)}&lang=${locale}`}
                className="inline-flex min-h-11 w-fit items-center text-sm font-bold text-varsity-navy underline underline-offset-4"
                data-testid={`organization-debt-receipt-${debt.id}`}
              >
                {t('downloadReceipt', { reference: debt.reference })}
              </a>
            ) : null}
            {canAct ? (
              // Pedir un acuerdo (otra forma de pago o un plazo) por el buzón prioritario, ya con la deuda citada (Sprint 5.20c2).
              <Link href={{ pathname: `/panel/${orgSlug}/soporte`, query: { acuerdo: debt.reference }, hash: 'support-korum' }} className="inline-flex min-h-11 w-fit items-center text-sm font-bold text-varsity-navy underline underline-offset-4" data-testid={`organization-debt-agreement-${debt.id}`}>
                {t('agreement')}
              </Link>
            ) : null}
          </li>
        ))}
      </ul>
      {summary.paymentInProgress ? (
        <p role="status" className="rounded-xl border-2 border-amber-300 bg-amber-50 p-3 text-sm font-semibold text-amber-950" data-testid="debt-payment-in-progress">
          {t('inProgress', { amount: formatCents(summary.paymentInProgress.amountCents, locale), order: summary.paymentInProgress.order })}{' '}
          <Link href={{ pathname: `/panel/${orgSlug}/liquidaciones/pago-deuda`, query: { pedido: summary.paymentInProgress.order } }} className="font-bold underline underline-offset-4">
            {t('inProgressCta')}
          </Link>
        </p>
      ) : canAct && summary.debts.length > 0 ? (
        <DebtPaymentForm
          orgSlug={orgSlug}
          payoutPending={summary.payoutPending}
          debts={summary.debts.map((debt) => ({ id: debt.id, reference: debt.reference, title: debt.title, outstandingCents: debt.outstandingCents, origin: debt.origin, invoiced: debt.invoiced, invoiceNumber: debt.invoiceNumber }))}
        />
      ) : null}
      {summary.leaving ? (
        // Con la baja pedida o el cierre anunciado ya se descuenta toda la deuda que quepa (decisión 215): la casilla no cambiaría nada y no se ofrece (N86).
        <p className="text-sm font-semibold text-varsity-navy" data-testid="debt-full-deduction-leaving">
          {t('fullDeduction.leaving')}
        </p>
      ) : canAct && (summary.debts.length > 0 || summary.fullDeduction) ? (
        <DebtFullDeductionToggle orgSlug={orgSlug} on={summary.fullDeduction} payoutPending={summary.payoutPending} />
      ) : !canAct && summary.fullDeduction ? (
        <p className="text-sm font-semibold text-varsity-navy">{t('fullDeduction.stateOn')}</p>
      ) : null}
      {summary.payments.length > 0 ? <DebtPayments payments={summary.payments} locale={locale} /> : null}
      {summary.closedBreaches.length > 0 ? <ClosedBreachDebts debts={summary.closedBreaches} orgSlug={orgSlug} locale={locale} /> : null}
      <p className="max-w-3xl text-sm text-ink-soft">
        {t('help')}{' '}
        <Link href={`/panel/${orgSlug}/soporte`} className="inline-flex min-h-11 items-center font-bold text-varsity-navy underline underline-offset-4" data-testid="organization-debts-support">
          {t('helpCta')}
        </Link>
      </p>
    </section>
  );
}

/** Las deudas por incumplimiento ya cerradas: ya no se debe nada de ellas, pero su factura o su justificante siguen a mano. */
async function ClosedBreachDebts({ debts, orgSlug, locale }: { debts: readonly ClosedBreachDebtView[]; orgSlug: string; locale: Locale }) {
  const [t, format] = await Promise.all([getTranslations({ locale, namespace: 'panel.payouts.debts' }), getFormatter({ locale })]);
  const day = (iso: string) => format.dateTime(new Date(iso), { dateStyle: 'long', timeZone: 'Europe/Madrid' });
  const link = 'inline-flex min-h-11 w-fit items-center text-sm font-bold text-varsity-navy underline underline-offset-4';
  return (
    <div className="flex flex-col gap-2" data-testid="closed-breach-debts">
      <h3 className="font-corp text-lg font-extrabold text-varsity-navy">{t('closedBreaches.title')}</h3>
      <p className="max-w-3xl text-sm text-ink-soft">{t('closedBreaches.intro')}</p>
      <ul className="flex flex-col gap-2">
        {debts.map((debt) => (
          <li key={debt.id} className="korum-trust-vault flex flex-col gap-1 rounded-xl border border-varsity-navy/15 bg-white p-3 text-sm" data-testid={`closed-breach-debt-${debt.id}`}>
            <span className="wrap-break-word font-corp font-extrabold text-varsity-navy">{`${debt.reference} · ${debt.title}`}</span>
            <span className="font-corp tabular-nums text-ink-soft">
              {t('closedBreaches.line', { wallet: debt.walletEscrowId, kind: t(`breachKinds.${debt.kind}`), amount: formatCents(debt.originalCents, locale), date: day(debt.closedAt) })}
            </span>
            {debt.kind === 'COMMISSION' && debt.invoiceId !== null ? (
              <a href={`/api/panel/facturas/${debt.invoiceId}?org=${encodeURIComponent(orgSlug)}&lang=${locale}`} className={link} data-testid={`closed-breach-debt-invoice-${debt.id}`}>
                {t('downloadInvoice', { number: debt.invoiceNumber ?? '' })}
              </a>
            ) : null}
            {debt.kind === 'PENALTY' ? (
              <a href={`/api/panel/deudas/${debt.id}/justificante?org=${encodeURIComponent(orgSlug)}&lang=${locale}`} className={link} data-testid={`closed-breach-debt-receipt-${debt.id}`}>
                {t('downloadReceipt', { reference: debt.reference })}
              </a>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Los pagos de deuda hechos desde el panel, con su justificante (el número de pedido), lo que bajó de la deuda y, si sobró algo, que se devolvió. */
async function DebtPayments({ payments, locale }: { payments: readonly DebtPaymentView[]; locale: Locale }) {
  const [t, format] = await Promise.all([getTranslations({ locale, namespace: 'panel.payouts.debts.payments' }), getFormatter({ locale })]);
  const day = (iso: string) => format.dateTime(new Date(iso), { dateStyle: 'long', timeZone: 'Europe/Madrid' });
  return (
    <div className="flex flex-col gap-2" data-testid="debt-payments">
      <h3 className="font-corp text-lg font-extrabold text-varsity-navy">{t('title')}</h3>
      <ul className="flex flex-col gap-2">
        {payments.map((payment) => (
          <li key={payment.id} className="korum-trust-vault flex flex-col gap-1 rounded-xl border border-varsity-navy/15 bg-white p-3 text-sm" data-testid={`debt-payment-${payment.id}`}>
            <span className="flex flex-wrap items-center justify-between gap-2">
              <span className="wrap-break-word font-corp font-extrabold tabular-nums text-varsity-navy">{t('line', { order: payment.order, date: day(payment.at), method: t(`methods.${payment.method}`) })}</span>
              <span className={`rounded-full px-2.5 py-0.5 text-xs font-extrabold ${payment.status === 'CHARGEBACK' ? 'bg-red-100 text-red-950' : 'bg-emerald-100 text-emerald-950'}`}>{t(`status.${payment.status}`)}</span>
            </span>
            <span className="font-corp tabular-nums">{t('amounts', { amount: formatCents(payment.amountCents, locale), applied: formatCents(payment.appliedCents, locale) })}</span>
            {payment.excessCents > 0 && payment.status === 'COMPLETED' ? (
              <span className="font-corp tabular-nums text-ink-soft">{t(payment.excessRefunded ? 'excessRefunded' : 'excessPending', { amount: formatCents(payment.excessCents, locale) })}</span>
            ) : null}
            {payment.status === 'CHARGEBACK' ? (
              <span className="text-ink-soft" data-testid={`debt-payment-chargeback-${payment.id}`}>
                {/* Con la deuda ya revisada a vuestro favor, lo devuelto por el banco baja lo que KORUM os transfiere y no vuelve a deberse (Sprint 5.20c3c). */}
                {payment.revivedCents >= payment.appliedCents
                  ? t('chargedBack')
                  : payment.revivedCents === 0
                    ? t('chargedBackReviewed')
                    : t('chargedBackPartlyReviewed', { amount: formatCents(payment.revivedCents, locale) })}
              </span>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
