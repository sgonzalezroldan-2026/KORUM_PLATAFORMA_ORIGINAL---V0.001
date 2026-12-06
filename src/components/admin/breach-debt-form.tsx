'use client';

import { useLocale, useTranslations } from 'next-intl';
import { useId, useState, useTransition, type FormEvent } from 'react';
import { imposeBreachDebtAction, type BreachDebtActionResult } from '@/app/[locale]/(superadmin)/admin/deudas/actions';
import { primaryButton } from '@/components/auth/auth-ui';
import { useToast } from '@/components/ui/toast-provider';
import { CHARGEBACK_EXPLANATION_MAX, CHARGEBACK_EXPLANATION_MIN, explanationIsUnsafe, explanationLength, normalizeExplanation } from '@/core/finance/chargeback-review-rules';
import { BREACH_MAX_CENTS, BREACH_MIN_CENTS, breachKindFor } from '@/core/finance/entity-breach-debt-rules';
import { formatCents, MoneyParseError, parseEurosToCents } from '@/core/finance/money';
import type { EntityBreachReason } from '@/generated/prisma/enums';
import { Link, useRouter } from '@/i18n/navigation';
import { isLocale, type Locale } from '@/i18n/routing';
import { localizedPath } from '@/lib/seo/marketing-routes';
import { useFocusPainted } from '@/lib/use-focus-painted';
import type { BreachCandidate } from '@/services/admin/entity-breach-debts.service';

/**
 * Poner una deuda por incumplimiento a la entidad (Sprint 5.20c3, decisiones 196, 213 y 214), desde su ficha 360º: la iniciativa (que ya no recauda), el motivo
 * de la lista, la cifra y la explicación que recibe la entidad. El tipo no se elige: sale del motivo (la comisión que correspondía, con IVA dentro y factura, en una
 * campaña al 0 %; una penalización sin IVA, con justificante, en otro incumplimiento) y se enseña al elegirlo. En una campaña al 0 % liquidada cuyo dinero no fue a su destino, la cifra no pasa de su tope, que se enseña con su cuenta. El servidor lo vuelve a
 * comprobar todo con la campaña bloqueada. Si caducó el segundo factor lo dice y enlaza a pasarlo otra vez; al terminar, recarga la ficha.
 */
export function BreachDebtForm({ organizationId, candidates }: { organizationId: string; candidates: BreachCandidate[] }) {
  const t = useTranslations('admin.org360.breach');
  const tStatus = useTranslations('admin.org360.breach.statuses');
  const current = useLocale();
  const locale: Locale = isLocale(current) ? current : 'es';
  const router = useRouter();
  const { toast } = useToast();
  const focusPainted = useFocusPainted();
  const id = useId();
  const [initiativeId, setInitiativeId] = useState<number | null>(null);
  const [chosenReason, setReason] = useState<EntityBreachReason | null>(null);
  const [amountText, setAmountText] = useState('');
  const [explanation, setExplanation] = useState('');
  const [result, setResult] = useState<BreachDebtActionResult | null>(null);
  const [failed, setFailed] = useState(false);
  const [pending, startTransition] = useTransition();
  const [showErrors, setShowErrors] = useState(false);

  if (candidates.length === 0) {
    return (
      <p className="text-ink-soft" data-testid="breach-empty">
        {t('empty')}
      </p>
    );
  }

  const candidate = candidates.find((row) => row.initiativeId === initiativeId) ?? null;
  // El motivo «dinero en otro destino» solo existe en una campaña al 0 % ya liquidada; si se cambia de iniciativa, deja de estar elegido.
  const reasons: EntityBreachReason[] = candidate?.exemptMisuse ? ['EXEMPT_PURPOSE_MISUSE', 'OTHER_BREACH'] : ['OTHER_BREACH'];
  const reason = chosenReason !== null && reasons.includes(chosenReason) ? chosenReason : null;
  const capCents = reason === 'EXEMPT_PURPOSE_MISUSE' ? (candidate?.exemptMisuse?.capCents ?? 0) : BREACH_MAX_CENTS;
  const amountCents = (() => {
    try {
      const cents = parseEurosToCents(amountText.trim(), locale);
      return cents >= BREACH_MIN_CENTS && cents <= capCents ? cents : null;
    } catch (error) {
      if (error instanceof MoneyParseError) return null;
      throw error;
    }
  })();
  const normalized = normalizeExplanation(explanation);
  const explanationShort = explanationLength(normalized) < CHARGEBACK_EXPLANATION_MIN;
  const explanationUnsafe = !explanationShort && explanationIsUnsafe(normalized);
  const capExhausted = reason === 'EXEMPT_PURPOSE_MISUSE' && capCents < BREACH_MIN_CENTS;
  const kind = reason === null ? null : breachKindFor(reason);
  const errors = { initiative: candidate === null, reason: reason === null || capExhausted, amount: amountCents === null, explanation: explanationShort || explanationUnsafe };

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const first = (['initiative', 'reason', 'amount', 'explanation'] as const).find((field) => errors[field]);
    if (first) {
      setShowErrors(true);
      // El foco va al primer campo con error, en el orden del formulario: quien usa un lector de pantalla oye qué corregir.
      focusPainted(() => document.getElementById(`${id}-${first}`));
      return;
    }
    startTransition(async () => {
      setFailed(false);
      setResult(null);
      try {
        const response = await imposeBreachDebtAction({ organizationId, debt: { initiativeId, reason, amountCents, explanation: normalized, knownDebts: candidate?.breachDebts ?? 0 } });
        setResult(response);
        if (response.status === 'DONE') {
          toast({ tone: 'success', title: t(response.outcome.invoice === 'PENDING' ? 'donePendingInvoice' : 'done', { reference: response.outcome.reference }) });
          // El formulario vuelve a empezar: un segundo clic no pone otra deuda igual.
          setInitiativeId(null);
          setReason(null);
          setAmountText('');
          setExplanation('');
          setShowErrors(false);
          router.refresh();
          focusPainted(() => document.getElementById(`${id}-title`));
        }
      } catch {
        setFailed(true);
      }
    });
  }

  const invalid = (field: keyof typeof errors) => (showErrors && errors[field] ? true : undefined);
  const describedBy = (field: keyof typeof errors, hint: boolean) => `${hint ? `${id}-${field}-hint` : ''}${showErrors && errors[field] ? ` ${id}-${field}-error` : ''}`.trim() || undefined;
  const fieldError = (field: keyof typeof errors, message: string) =>
    showErrors && errors[field] ? (
      <p id={`${id}-${field}-error`} role="alert" className="text-sm font-semibold text-red-800">
        {message}
      </p>
    ) : null;
  const misuse = reason === 'EXEMPT_PURPOSE_MISUSE' ? (candidate?.exemptMisuse ?? null) : null;

  return (
    <form onSubmit={submit} className="flex flex-col gap-4" aria-labelledby={`${id}-title`} data-testid="breach-form">
      <p id={`${id}-title`} tabIndex={-1} className="text-sm text-ink-soft outline-offset-4">
        {t('intro')}
      </p>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${id}-initiative`} className="font-bold text-varsity-navy">
          {t('initiative')}
        </label>
        <select
          id={`${id}-initiative`}
          className="min-h-12 w-full rounded-xl border-2 border-varsity-navy bg-white px-4 text-base aria-invalid:border-red-700"
          value={initiativeId ?? ''}
          aria-invalid={invalid('initiative')}
          aria-describedby={describedBy('initiative', false)}
          onChange={(event) => setInitiativeId(event.target.value === '' ? null : Number(event.target.value))}
          data-testid="breach-initiative"
        >
          <option value="">{t('initiativeChoose')}</option>
          {candidates.map((row) => (
            <option key={row.initiativeId} value={row.initiativeId}>
              {t('initiativeOption', { title: row.title, status: tStatus(row.status), raised: formatCents(row.raisedCents, locale), exempt: row.exemptMisuse ? 'yes' : 'no' })}
            </option>
          ))}
        </select>
        {fieldError('initiative', t('initiativeMissing'))}
      </div>

      <fieldset className="flex flex-col gap-2" aria-describedby={describedBy('reason', false)}>
        <legend id={`${id}-reason`} tabIndex={-1} className="font-bold text-varsity-navy outline-offset-4">
          {t('reason')}
        </legend>
        {reasons.map((value) => (
          <label key={value} className="flex min-h-11 items-start gap-3 py-1">
            <input type="radio" name={`${id}-reason`} className="mt-0.5 size-5 shrink-0" checked={reason === value} onChange={() => setReason(value)} data-testid={`breach-reason-${value}`} />
            <span className="flex flex-col">
              <span className="font-semibold">{t(`reasons.${value}`)}</span>
              <span className="text-sm text-ink-soft">{t(`reasonHints.${value}`)}</span>
            </span>
          </label>
        ))}
        {fieldError('reason', capExhausted ? t('capExhausted') : t('reasonMissing'))}
      </fieldset>

      {kind ? (
        // El tipo sale del motivo (decisión 214): se enseña, no se elige.
        <dl className="flex flex-col gap-1" data-testid="breach-kind" data-kind={kind}>
          <dt className="font-bold text-varsity-navy">{t('kind')}</dt>
          <dd className="flex flex-col">
            <span className="font-semibold">{t(`kinds.${kind}`)}</span>
            <span className="text-sm text-ink-soft">{t(`kindHints.${kind}`)}</span>
          </dd>
        </dl>
      ) : null}

      <div className="flex flex-col gap-1">
        <label htmlFor={`${id}-amount`} className="font-bold text-varsity-navy">
          {t('amount')}
        </label>
        <input
          id={`${id}-amount`}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          className="min-h-12 w-full max-w-xs rounded-xl border-2 border-varsity-navy bg-white px-4 text-base tabular-nums aria-invalid:border-red-700"
          value={amountText}
          aria-invalid={invalid('amount')}
          aria-describedby={describedBy('amount', true)}
          onChange={(event) => setAmountText(event.target.value)}
          data-testid="breach-amount"
        />
        <p id={`${id}-amount-hint`} className="text-sm text-ink-soft" data-testid="breach-amount-hint">
          {misuse
            ? t('amountHintCap', { cap: formatCents(misuse.capCents, locale), commission: formatCents(misuse.commissionCents, locale), raised: formatCents(candidate?.raisedCents ?? 0, locale), imposed: formatCents(misuse.imposedCents, locale) })
            : t('amountHintOther', { min: formatCents(BREACH_MIN_CENTS, locale), max: formatCents(BREACH_MAX_CENTS, locale) })}
        </p>
        {fieldError('amount', t('amountWrong', { min: formatCents(BREACH_MIN_CENTS, locale), max: formatCents(capCents, locale) }))}
      </div>

      <div className="flex flex-col gap-1">
        <label htmlFor={`${id}-explanation`} className="font-bold text-varsity-navy">
          {t('explanation')}
        </label>
        <textarea
          id={`${id}-explanation`}
          className="min-h-28 w-full rounded-xl border-2 border-varsity-navy bg-white p-3 text-base aria-invalid:border-red-700"
          maxLength={CHARGEBACK_EXPLANATION_MAX}
          value={explanation}
          aria-invalid={invalid('explanation')}
          aria-describedby={describedBy('explanation', true)}
          onChange={(event) => setExplanation(event.target.value)}
          data-testid="breach-explanation"
        />
        <p id={`${id}-explanation-hint`} className="text-sm text-ink-soft">
          {t('explanationHint')}
        </p>
        {fieldError('explanation', explanationShort ? t('explanationShort', { min: CHARGEBACK_EXPLANATION_MIN }) : t('explanationUnsafe'))}
      </div>

      <button type="submit" className={`${primaryButton} sm:w-fit`} disabled={pending} data-testid="breach-submit">
        {pending ? t('sending') : t('submit')}
      </button>
      {failed ? (
        <p role="alert" className="text-sm font-semibold text-red-900">
          {t('result.FAILED')}
        </p>
      ) : result && result.status !== 'DONE' ? (
        <p role="alert" className="text-sm font-semibold text-red-900" data-testid="breach-result-error">
          {result.status === 'REJECTED' ? t(`result.${result.reason}`) : t(`result.${result.status}`)}
          {result.status === 'REAUTH_REQUIRED' ? (
            <>
              {' '}
              <Link href={{ pathname: '/acceso/doble-factor', query: { next: localizedPath(locale, `/admin/entidades/${organizationId}`) } }} className="inline-flex min-h-11 items-center underline">
                {t('reauthLink')}
              </Link>
            </>
          ) : null}
          {result.status === 'REJECTED' && (result.reason === 'OVER_CAP' || result.reason === 'STALE' || result.reason === 'NOT_ELIGIBLE' || result.reason === 'NOT_FOUND') ? (
            <>
              {' '}
              <button type="button" onClick={() => router.refresh()} className="inline-flex min-h-11 items-center font-bold underline">
                {t('reload')}
              </button>
            </>
          ) : null}
        </p>
      ) : null}
    </form>
  );
}
