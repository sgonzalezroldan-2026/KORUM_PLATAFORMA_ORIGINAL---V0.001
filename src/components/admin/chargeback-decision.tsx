'use client';

import { useLocale, useTranslations } from 'next-intl';
import { useId, useState, useTransition, type FormEvent } from 'react';
import { resolveChargebackCaseAction, type ChargebackDecisionActionResult } from '@/app/[locale]/(superadmin)/admin/contracargos/actions';
import { primaryButton } from '@/components/auth/auth-ui';
import { useToast } from '@/components/ui/toast-provider';
import {
  CHARGEBACK_CLAIM_REASONS,
  CHARGEBACK_EXPLANATION_MAX,
  CHARGEBACK_EXPLANATION_MIN,
  explanationIsUnsafe,
  explanationLength,
  normalizeExplanation,
  type ChargebackClaimReasonKey,
  type ChargebackOutcomeKey
} from '@/core/finance/chargeback-review-rules';
import { formatCents } from '@/core/finance/money';
import { Link, useRouter } from '@/i18n/navigation';
import { isLocale, type Locale } from '@/i18n/routing';
import { localizedPath } from '@/lib/seo/marketing-routes';
import { useFocusPainted } from '@/lib/use-focus-painted';

/**
 * Cierre de un caso de contracargo (Sprint 5.19b, decisión 53): ganado ante el banco, lo asume KORUM o se reclama a la entidad lo que llegó a la campaña (con un
 * motivo de la lista). Siempre con una explicación, que la entidad recibe con el resultado si se le pidió información. Si caducó el segundo factor lo dice y
 * enlaza a pasarlo otra vez; si otra persona ya lo cerró, ofrece recargar. Al terminar, recarga la bandeja.
 */
export function ChargebackDecision({ caseId, reference, outcomes, claimableCents }: { caseId: number; reference: string; outcomes: ChargebackOutcomeKey[]; claimableCents: number }) {
  const t = useTranslations('admin.chargebacks.decision');
  const tReasons = useTranslations('admin.chargebacks.reasons');
  const current = useLocale();
  const locale: Locale = isLocale(current) ? current : 'es';
  const router = useRouter();
  const { toast } = useToast();
  const focusPainted = useFocusPainted();
  const id = useId();
  const [outcome, setOutcome] = useState<ChargebackOutcomeKey | null>(null);
  const [reason, setReason] = useState<ChargebackClaimReasonKey | ''>('');
  const [explanation, setExplanation] = useState('');
  const [result, setResult] = useState<ChargebackDecisionActionResult | null>(null);
  const [failed, setFailed] = useState(false);
  const [pending, startTransition] = useTransition();
  const [showErrors, setShowErrors] = useState(false);

  // Se mide y se comprueba lo que guardará el servidor, contado como lo cuenta la base de datos.
  const normalized = normalizeExplanation(explanation);
  const explanationShort = explanationLength(normalized) < CHARGEBACK_EXPLANATION_MIN;
  const explanationUnsafe = !explanationShort && explanationIsUnsafe(normalized);
  const reasonMissing = outcome === 'CLAIMED_FROM_ENTITY' && reason === '';

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (outcome === null) return;
    if (explanationShort || explanationUnsafe || reasonMissing) {
      setShowErrors(true);
      return;
    }
    startTransition(async () => {
      setFailed(false);
      setResult(null);
      try {
        const decision = outcome === 'CLAIMED_FROM_ENTITY' ? { outcome, reason, explanation: normalized } : { outcome, explanation: normalized };
        const response = await resolveChargebackCaseAction({ caseId, decision });
        setResult(response);
        if (response.status === 'DONE') {
          // Si el caso afectaba a la entidad y no salió ningún email (no le quedan firmantes), se dice: la conclusión no le ha llegado.
          const unsent = claimableCents > 0 && !response.entityNotified;
          toast({ tone: unsent ? 'info' : 'success', title: t(`done.${response.outcome}`, { reference }), ...(unsent ? { description: t('done.notNotified') } : {}) });
          router.refresh();
          // El formulario desaparece al recargar: el foco vuelve al título de la página, no se pierde en el documento.
          focusPainted(() => document.getElementById('chargebacks-title'));
        }
      } catch {
        setFailed(true);
      }
    });
  }

  const explanationError = showErrors && (explanationShort || explanationUnsafe);
  return (
    <form onSubmit={submit} className="flex flex-col gap-3 border-t-2 border-varsity-navy/10 pt-3" aria-label={t('label', { reference })} data-testid={`chargeback-decision-${caseId}`}>
      <fieldset className="flex flex-col gap-2">
        <legend className="font-bold text-varsity-navy">{t('question')}</legend>
        {outcomes.map((value) => (
          <label key={value} className="flex min-h-11 items-start gap-3 py-1">
            <input type="radio" name={`${id}-outcome`} className="mt-0.5 size-5 shrink-0" checked={outcome === value} onChange={() => setOutcome(value)} data-testid={`chargeback-outcome-${caseId}-${value}`} />
            <span className="flex flex-col">
              <span className="font-semibold">{value === 'CLAIMED_FROM_ENTITY' ? t('outcomes.CLAIMED_FROM_ENTITY', { amount: formatCents(claimableCents, locale) }) : t(`outcomes.${value}`)}</span>
              <span className="text-sm text-ink-soft">{t(`hints.${value}`)}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {outcome === 'CLAIMED_FROM_ENTITY' ? (
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-reason`} className="font-bold text-varsity-navy">
            {t('reason')}
          </label>
          <select
            id={`${id}-reason`}
            className="min-h-12 w-full rounded-xl border-2 border-varsity-navy bg-white px-4 text-base aria-invalid:border-red-700"
            value={reason}
            aria-invalid={showErrors && reasonMissing ? true : undefined}
            aria-describedby={showErrors && reasonMissing ? `${id}-reason-error` : undefined}
            onChange={(event) => setReason((CHARGEBACK_CLAIM_REASONS as readonly string[]).includes(event.target.value) ? (event.target.value as ChargebackClaimReasonKey) : '')}
            data-testid={`chargeback-reason-${caseId}`}
          >
            <option value="">{t('reasonChoose')}</option>
            {CHARGEBACK_CLAIM_REASONS.map((value) => (
              <option key={value} value={value}>
                {tReasons(value)}
              </option>
            ))}
          </select>
          {showErrors && reasonMissing ? (
            <p id={`${id}-reason-error`} role="alert" className="text-sm font-semibold text-red-800">
              {t('reasonMissing')}
            </p>
          ) : null}
        </div>
      ) : null}
      {outcome !== null ? (
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-explanation`} className="font-bold text-varsity-navy">
            {t('explanation')}
          </label>
          <textarea
            id={`${id}-explanation`}
            className="min-h-28 w-full rounded-xl border-2 border-varsity-navy bg-white p-3 text-base aria-invalid:border-red-700"
            maxLength={CHARGEBACK_EXPLANATION_MAX}
            value={explanation}
            aria-invalid={explanationError ? true : undefined}
            aria-describedby={`${id}-explanation-hint${explanationError ? ` ${id}-explanation-error` : ''}`}
            onChange={(event) => setExplanation(event.target.value)}
            data-testid={`chargeback-explanation-${caseId}`}
          />
          <p id={`${id}-explanation-hint`} className="text-sm text-ink-soft">
            {claimableCents > 0 ? t('explanationHintEntity') : t('explanationHintInternal')}
          </p>
          {explanationError ? (
            <p id={`${id}-explanation-error`} role="alert" className="text-sm font-semibold text-red-800">
              {explanationShort ? t('explanationShort', { min: CHARGEBACK_EXPLANATION_MIN }) : t('explanationUnsafe')}
            </p>
          ) : null}
        </div>
      ) : null}
      <button type="submit" className={`${primaryButton} sm:w-fit`} disabled={outcome === null || pending} data-testid={`chargeback-submit-${caseId}`}>
        {pending ? t('sending') : t('submit')}
      </button>
      {failed ? (
        <p role="alert" className="text-sm font-semibold text-red-900">
          {t('result.FAILED')}
        </p>
      ) : result && result.status !== 'DONE' ? (
        <p role="alert" className="text-sm font-semibold text-red-900" data-testid={`chargeback-result-error-${caseId}`}>
          {result.status === 'REJECTED' ? t(`result.${result.reason}`) : t(`result.${result.status}`)}
          {result.status === 'REAUTH_REQUIRED' ? (
            <>
              {' '}
              <Link href={{ pathname: '/acceso/doble-factor', query: { next: localizedPath(locale, '/admin/contracargos') } }} className="inline-flex min-h-11 items-center underline">
                {t('reauthLink')}
              </Link>
            </>
          ) : null}
          {result.status === 'REJECTED' && (result.reason === 'NOT_OPEN' || result.reason === 'NOT_FOUND') ? (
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
