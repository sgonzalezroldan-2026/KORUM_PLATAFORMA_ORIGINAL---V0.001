'use client';

import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { useId, useState, useTransition, type FormEvent } from 'react';
import { decideReferralExemptionAction, type ReferralExemptionActionResult } from '@/app/[locale]/(superadmin)/admin/entidades/[orgId]/referral-exemption-actions';
import { primaryButton } from '@/components/auth/auth-ui';
import { useToast } from '@/components/ui/toast-provider';
import { CHARGEBACK_EXPLANATION_MAX, CHARGEBACK_EXPLANATION_MIN, explanationIsUnsafe, explanationLength, normalizeExplanation } from '@/core/finance/chargeback-review-rules';
import { formatCents, parseCentsInRange } from '@/core/finance/money';
import { REFERRAL_EXEMPT_MAX_CENTS, REFERRAL_EXEMPT_MIN_CENTS } from '@/core/entity/referral-reward-rules';
import { Link, useRouter } from '@/i18n/navigation';
import { isLocale, type Locale } from '@/i18n/routing';
import { useFocusPainted } from '@/lib/use-focus-painted';
import type { ReferralReward, ReferralRow } from '@/repositories/referral-admin.repository';
import { ActionResultNotice } from './action-result-notice';

const STATE_STYLE = {
  PENDING: 'bg-slate-100 text-slate-900',
  GRANTED: 'bg-emerald-100 text-emerald-950',
  NOT_GRANTED: 'bg-amber-100 text-amber-950',
  CANCELLED: 'bg-slate-100 text-slate-900'
} as const;

function useMoney(): (cents: number) => string {
  const current = useLocale();
  const locale: Locale = isLocale(current) ? current : 'es';
  return (cents) => formatCents(cents, locale);
}

/** Estado de la exención de una recomendación: concedida, sin premio (con su motivo), anulada o pendiente de que la recomendada publique. Con texto, no solo color. */
export function ReferralRewardBadge({ reward }: { reward: ReferralReward }) {
  const t = useTranslations('admin.referrals.reward');
  return (
    <span className="flex flex-col gap-0.5">
      <span className={`w-fit rounded-full px-2.5 py-0.5 text-xs font-extrabold ${STATE_STYLE[reward.state]}`}>{t(`state.${reward.state}`)}</span>
      {reward.state === 'NOT_GRANTED' && reward.reason ? <span className="text-sm text-ink-soft">{t(`reason.${reward.reason}`)}</span> : null}
    </span>
  );
}

/** Concedido, usado, disponible y caducado, en una línea con cifras tabulares (vacío si no se concedió). */
export function ReferralRewardAmounts({ reward }: { reward: ReferralReward }) {
  const t = useTranslations('admin.referrals.reward');
  const money = useMoney();
  const format = useFormatter();
  if (reward.state !== 'GRANTED' && reward.state !== 'CANCELLED') return null;
  return (
    <span className="font-corp text-sm tabular-nums">
      {t('amounts', { granted: money(reward.grantedCents), used: money(reward.usedCents), available: money(reward.availableCents), expired: money(reward.expiredCents) })}
      {reward.state === 'GRANTED' && reward.lastDay ? ` · ${t('until', { date: format.dateTime(new Date(`${reward.lastDay}T12:00:00Z`), { dateStyle: 'medium', timeZone: 'Europe/Madrid' }) })}` : null}
    </span>
  );
}

/**
 * Las entidades que ha traído esta, con su exención por recomendación (Sprint 5.25e, decisión 84), en la ficha 360º de la que recomendó: la que sigue concedida y sin
 * usar se puede cambiar de importe o anular, con una explicación que recibe la entidad. Con la entidad cerrada solo se ve la lista.
 */
export function ReferralRewardsAdmin({ rows, archived }: { rows: ReferralRow[]; archived: boolean }) {
  const t = useTranslations('admin.referrals');
  if (rows.length === 0) return <p className="text-ink-soft">{t('nobody')}</p>;
  return (
    <ul className="flex flex-col gap-3" data-testid="referral-rewards-admin">
      {rows.map((row) => (
        <li key={row.id} id={rowId(row.id)} tabIndex={-1} className="flex flex-col gap-1 rounded-xl border border-varsity-navy/15 bg-white p-3 text-sm outline-offset-4" data-testid={`referral-reward-${row.id}`}>
          <span className="flex flex-wrap items-center justify-between gap-2">
            <Link href={`/admin/entidades/${row.referredId}`} className="inline-flex min-h-11 items-center font-bold text-varsity-navy underline">
              {row.referredName}
            </Link>
            <ReferralRewardBadge reward={row.reward} />
          </span>
          <ReferralRewardAmounts reward={row.reward} />
          {row.reward.editable && !archived ? <DecideForm row={row} /> : null}
        </li>
      ))}
    </ul>
  );
}

const rowId = (referralId: number): string => `admin-referral-reward-row-${referralId}`;

function DecideForm({ row }: { row: ReferralRow }) {
  const t = useTranslations('admin.referrals.decide');
  const router = useRouter();
  const { toast } = useToast();
  const focusPainted = useFocusPainted();
  const id = useId();
  const current = useLocale();
  const locale: Locale = isLocale(current) ? current : 'es';
  const [action, setAction] = useState<'CHANGE' | 'CANCEL'>('CHANGE');
  const [amountText, setAmountText] = useState('');
  const [explanation, setExplanation] = useState('');
  const [showErrors, setShowErrors] = useState(false);
  const [result, setResult] = useState<ReferralExemptionActionResult | null>(null);
  const [failed, setFailed] = useState(false);
  const [pending, startTransition] = useTransition();

  const normalized = normalizeExplanation(explanation);
  const length = explanationLength(normalized);
  const explanationError = length < CHARGEBACK_EXPLANATION_MIN || length > CHARGEBACK_EXPLANATION_MAX ? 'LENGTH' : explanationIsUnsafe(normalized) ? 'UNSAFE' : null;
  const cents = parseCentsInRange(amountText.trim(), locale, REFERRAL_EXEMPT_MIN_CENTS, REFERRAL_EXEMPT_MAX_CENTS);
  const amountError = action === 'CHANGE' && (cents === null || cents === row.reward.grantedCents);
  const limits = { min: formatCents(REFERRAL_EXEMPT_MIN_CENTS, locale), max: formatCents(REFERRAL_EXEMPT_MAX_CENTS, locale), current: formatCents(row.reward.grantedCents, locale) };

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (amountError || explanationError) {
      setShowErrors(true);
      focusPainted(() => document.getElementById(`${id}-${amountError ? 'amount' : 'explanation'}`));
      return;
    }
    startTransition(async () => {
      setFailed(false);
      setResult(null);
      try {
        const decision = action === 'CHANGE' ? { action, cents, explanation: normalized } : { action, explanation: normalized };
        const response = await decideReferralExemptionAction({ referralId: row.id, decision });
        setResult(response);
        if (response.status === 'DONE') {
          toast({ tone: 'success', title: t(action === 'CHANGE' ? 'changed' : 'cancelled', { name: row.referredName }) });
          document.getElementById(rowId(row.id))?.focus();
          router.refresh();
        } else if (response.status === 'REJECTED' && response.reason === 'NOT_EDITABLE') {
          // Al recargar, la fila deja de ser editable y este formulario desaparece: el motivo se dice en un aviso que no depende de él.
          toast({ tone: 'error', title: t('result.NOT_EDITABLE') });
          router.refresh();
        }
      } catch {
        setFailed(true);
      }
    });
  }

  return (
    <details className="mt-2 rounded-xl border border-varsity-navy/15 p-3">
      <summary className="flex min-h-11 cursor-pointer items-center font-bold text-varsity-navy">{t('open', { name: row.referredName })}</summary>
      <form onSubmit={submit} noValidate className="mt-2 flex flex-col gap-3" data-testid={`referral-decide-${row.id}`}>
        <fieldset className="flex flex-col gap-1">
          <legend className="font-bold text-varsity-navy">{t('what')}</legend>
          {(['CHANGE', 'CANCEL'] as const).map((value) => (
            <label key={value} className="flex min-h-11 items-center gap-2">
              <input type="radio" name={`${id}-action`} value={value} checked={action === value} onChange={() => setAction(value)} className="size-5" data-testid={`referral-decide-${value}-${row.id}`} />
              {t(`action.${value}`)}
            </label>
          ))}
        </fieldset>
        {action === 'CHANGE' ? (
          <div className="flex flex-col gap-1">
            <label htmlFor={`${id}-amount`} className="font-bold text-varsity-navy">
              {t('amount')}
            </label>
            <input
              id={`${id}-amount`}
              inputMode="decimal"
              autoComplete="off"
              className="min-h-11 w-full max-w-60 rounded-xl border-2 border-varsity-navy bg-white px-3 font-corp tabular-nums aria-invalid:border-red-700"
              value={amountText}
              aria-invalid={showErrors && amountError ? true : undefined}
              aria-describedby={`${id}-amount-hint${showErrors && amountError ? ` ${id}-amount-error` : ''}`}
              onChange={(event) => setAmountText(event.target.value)}
              data-testid={`referral-decide-amount-${row.id}`}
            />
            <p id={`${id}-amount-hint`} className="text-ink-soft">
              {t('amountHint', limits)}
            </p>
            {showErrors && amountError ? (
              <p id={`${id}-amount-error`} role="alert" className="font-semibold text-red-800">
                {t('amountWrong', limits)}
              </p>
            ) : null}
          </div>
        ) : (
          <p className="rounded-xl border-2 border-amber-300 bg-amber-50 p-3 font-semibold text-amber-950">{t('cancelWarning', { amount: limits.current })}</p>
        )}
        <label htmlFor={`${id}-explanation`} className="font-bold text-varsity-navy">
          {t('explanation')}
        </label>
        <textarea
          id={`${id}-explanation`}
          className="min-h-24 w-full rounded-xl border-2 border-varsity-navy bg-white p-3 text-base aria-invalid:border-red-700"
          maxLength={CHARGEBACK_EXPLANATION_MAX * 2}
          value={explanation}
          aria-invalid={showErrors && explanationError ? true : undefined}
          aria-describedby={`${id}-explanation-hint${showErrors && explanationError ? ` ${id}-explanation-error` : ''}`}
          onChange={(event) => setExplanation(event.target.value)}
          data-testid={`referral-decide-explanation-${row.id}`}
        />
        <p id={`${id}-explanation-hint`} className="text-ink-soft">
          {t('explanationHint')}
        </p>
        {showErrors && explanationError ? (
          <p id={`${id}-explanation-error`} role="alert" className="font-semibold text-red-800">
            {t(explanationError === 'LENGTH' ? 'explanationLength' : 'explanationUnsafe', { min: CHARGEBACK_EXPLANATION_MIN, max: CHARGEBACK_EXPLANATION_MAX })}
          </p>
        ) : null}
        <button type="submit" className={`${primaryButton} sm:w-fit`} disabled={pending} data-testid={`referral-decide-submit-${row.id}`}>
          {pending ? t('sending') : t(`submit.${action}`)}
        </button>
        <ActionResultNotice t={t} result={result} failed={failed} testId={`referral-decide-error-${row.id}`} reauthNext={`/admin/entidades/${row.referrerId}`} />
      </form>
    </details>
  );
}
