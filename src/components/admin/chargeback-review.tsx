'use client';

import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { useId, useState, useTransition, type FormEvent, type ReactNode } from 'react';
import { markReviewReturnAction, reviewChargebackCaseAction, type ChargebackReviewActionResult, type ReviewReturnActionResult } from '@/app/[locale]/(superadmin)/admin/contracargos/actions';
import { primaryButton } from '@/components/auth/auth-ui';
import { useToast } from '@/components/ui/toast-provider';
import { CHARGEBACK_REVIEW_OUTCOMES, isValidReviewReturnReference, REVIEW_RETURN_REFERENCE_MAX, type ChargebackReviewOutcomeKey } from '@/core/finance/chargeback-case-review-rules';
import { CHARGEBACK_EXPLANATION_MAX, CHARGEBACK_EXPLANATION_MIN, explanationIsUnsafe, explanationLength, normalizeExplanation } from '@/core/finance/chargeback-review-rules';
import { formatCents } from '@/core/finance/money';
import { Link, useRouter } from '@/i18n/navigation';
import { isLocale, type Locale } from '@/i18n/routing';
import { localizedPath } from '@/lib/seo/marketing-routes';
import { useFocusPainted } from '@/lib/use-focus-painted';
import type { ReviewRequestView } from '@/services/admin/chargeback-review-requests';

/** Motivos que recargar no arregla: lo escrito, una cuenta sin verificar (se verifica en la ficha de la entidad) o un caso que no se puede revisar. */
const NOT_FIXED_BY_RELOAD: ReadonlySet<string> = new Set(['INVALID', 'ACCOUNT_NOT_VERIFIED', 'ENTITY_CLOSED', 'NOT_CLAIMED', 'REQUEST_LATE']);
const TIME = { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Madrid' } as const;
const DAY = { dateStyle: 'medium', timeZone: 'Europe/Madrid' } as const;

/**
 * Lo que se dice al fallar una de las dos acciones: el motivo, volver a pasar el segundo factor, recargar si otra persona ya lo hizo o algo cambió, o ir a la
 * ficha de la entidad si sus documentos no están verificados.
 */
function ActionError({ result, failed, testId, entityHref }: { result: ChargebackReviewActionResult | ReviewReturnActionResult | null; failed: boolean; testId: string; entityHref?: string }): ReactNode {
  const t = useTranslations('admin.chargebacks.review');
  const router = useRouter();
  const current = useLocale();
  const locale: Locale = isLocale(current) ? current : 'es';
  if (failed) {
    return (
      <p role="alert" className="text-sm font-semibold text-red-900">
        {t('result.FAILED')}
      </p>
    );
  }
  if (!result || result.status === 'DONE') return null;
  const stale = result.status === 'REJECTED' && !NOT_FIXED_BY_RELOAD.has(result.reason);
  const unverified = result.status === 'REJECTED' && result.reason === 'ACCOUNT_NOT_VERIFIED' && entityHref !== undefined;
  return (
    <p role="alert" className="text-sm font-semibold text-red-900" data-testid={testId}>
      {result.status === 'REJECTED' ? t(`result.${result.reason}`) : t(`result.${result.status}`)}
      {result.status === 'REAUTH_REQUIRED' ? (
        <>
          {' '}
          <Link href={{ pathname: '/acceso/doble-factor', query: { next: localizedPath(locale, '/admin/contracargos') } }} className="inline-flex min-h-11 items-center underline">
            {t('reauthLink')}
          </Link>
        </>
      ) : null}
      {stale ? (
        <>
          {' '}
          <button type="button" onClick={() => router.refresh()} className="inline-flex min-h-11 items-center font-bold underline">
            {t('reload')}
          </button>
        </>
      ) : null}
      {unverified ? (
        <>
          {' '}
          <Link href={entityHref} className="inline-flex min-h-11 items-center font-bold underline">
            {t('openEntity')}
          </Link>
        </>
      ) : null}
    </p>
  );
}

/**
 * Volver a revisar un contracargo cerrado que se reclamó a la entidad (Sprint 5.20c3c, N35), una sola vez: se mantiene o a favor de la entidad, con lo que
 * movería cada respuesta a la vista y una explicación que recibe la entidad (sin datos personales ni enlaces). Pide el segundo factor reciente. Desde el Sprint
 * 5.20c3d (decisión 226), solo a petición de la entidad: se elige el mensaje del buzón prioritario con el que la pidió (cita la referencia y llegó en los 15 días
 * naturales desde el cierre); sin ninguno, se dice hasta cuándo puede pedirla o que el plazo ya terminó.
 */
export function ChargebackReviewForm({
  caseId,
  reference,
  preview,
  requests,
  deadline,
  today
}: {
  caseId: number;
  reference: string;
  preview: { forgivenCents: number; returnCents: number } | null;
  requests: ReviewRequestView[];
  deadline: string | null;
  today: string;
}) {
  const format = useFormatter();
  const t = useTranslations('admin.chargebacks.review');
  const current = useLocale();
  const locale: Locale = isLocale(current) ? current : 'es';
  const router = useRouter();
  const { toast } = useToast();
  const focusPainted = useFocusPainted();
  const id = useId();
  const [open, setOpen] = useState(false);
  const [outcome, setOutcome] = useState<ChargebackReviewOutcomeKey | null>(null);
  const [requestId, setRequestId] = useState<number | null>(requests.length === 1 ? (requests[0]?.id ?? null) : null);
  const [explanation, setExplanation] = useState('');
  const [result, setResult] = useState<ChargebackReviewActionResult | null>(null);
  const [failed, setFailed] = useState(false);
  const [showErrors, setShowErrors] = useState(false);
  const [pending, startTransition] = useTransition();

  const normalized = normalizeExplanation(explanation);
  const explanationShort = explanationLength(normalized) < CHARGEBACK_EXPLANATION_MIN;
  const explanationUnsafe = !explanationShort && explanationIsUnsafe(normalized);
  const explanationError = showErrors && (explanationShort || explanationUnsafe);

  if (requests.length === 0) {
    const late = deadline !== null && deadline < today;
    return (
      <p className="text-sm text-ink-soft" data-testid={`chargeback-review-unrequested-${caseId}`}>
        {deadline === null ? t('noRequest', { reference }) : t(late ? 'requestLate' : 'requestUntil', { reference, date: format.dateTime(new Date(`${deadline}T12:00:00Z`), DAY) })}
      </p>
    );
  }

  if (!open) {
    return (
      <button
        type="button"
        className="inline-flex min-h-11 w-fit items-center rounded-xl border-2 border-varsity-navy px-4 font-bold text-varsity-navy"
        onClick={() => {
          setOpen(true);
          focusPainted(() => document.getElementById(`${id}-legend`));
        }}
        data-testid={`chargeback-review-open-${caseId}`}
      >
        {t('open')}
      </button>
    );
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (outcome === null) return;
    if (requestId === null) {
      setShowErrors(true);
      focusPainted(() => document.getElementById(`${id}-requests`));
      return;
    }
    if (explanationShort || explanationUnsafe) {
      setShowErrors(true);
      // El foco va al campo con el error, que lo lee junto con su etiqueta (como en el pago de deudas).
      focusPainted(() => document.getElementById(`${id}-explanation`));
      return;
    }
    startTransition(async () => {
      setFailed(false);
      setResult(null);
      try {
        const response = await reviewChargebackCaseAction({ caseId, review: { outcome, requestTicketId: requestId, explanation: normalized } });
        setResult(response);
        if (response.status === 'DONE') {
          toast({ tone: response.entityNotified ? 'success' : 'info', title: t(`done.${response.outcome}`, { reference }), ...(response.entityNotified ? {} : { description: t('done.notNotified') }) });
          router.refresh();
          focusPainted(() => document.getElementById('chargebacks-title'));
        }
      } catch {
        setFailed(true);
      }
    });
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-3 border-t-2 border-varsity-navy/10 pt-3" aria-label={t('label', { reference })} data-testid={`chargeback-review-${caseId}`}>
      <p className="text-sm text-ink-soft">{t('intro')}</p>
      <fieldset className="flex flex-col gap-2" aria-describedby={showErrors && requestId === null ? `${id}-requests-error` : undefined}>
        <legend id={`${id}-requests`} tabIndex={-1} className="font-bold text-varsity-navy outline-offset-4">
          {t('request')}
        </legend>
        {requests.map((request) => (
          <label key={request.id} className="flex min-h-11 items-start gap-3 py-1">
            <input
              type="radio"
              name={`${id}-request`}
              className="mt-0.5 size-5 shrink-0"
              checked={requestId === request.id}
              onChange={() => setRequestId(request.id)}
              data-testid={`chargeback-review-request-${caseId}-${request.id}`}
            />
            <span className="flex flex-col">
              <span className="font-semibold wrap-anywhere">{`${request.ticketCode} · ${request.subject}`}</span>
              <span className="text-sm text-ink-soft">
                {format.dateTime(new Date(request.sentAt), TIME)}
                {request.attachments > 0 ? ` · ${t('requestAttachments', { count: request.attachments })}` : ''}
              </span>
            </span>
          </label>
        ))}
        <Link href="/admin/soporte" className="inline-flex min-h-11 w-fit items-center text-sm font-bold text-varsity-navy underline">
          {t('requestRead')}
        </Link>
        {showErrors && requestId === null ? (
          <p id={`${id}-requests-error`} role="alert" className="text-sm font-semibold text-red-800">
            {t('requestMissing')}
          </p>
        ) : null}
      </fieldset>
      <fieldset className="flex flex-col gap-2">
        <legend id={`${id}-legend`} tabIndex={-1} className="font-bold text-varsity-navy outline-offset-4">
          {t('question')}
        </legend>
        {CHARGEBACK_REVIEW_OUTCOMES.map((value) => (
          <label key={value} className="flex min-h-11 items-start gap-3 py-1">
            <input type="radio" name={`${id}-outcome`} className="mt-0.5 size-5 shrink-0" checked={outcome === value} onChange={() => setOutcome(value)} data-testid={`chargeback-review-outcome-${caseId}-${value}`} />
            <span className="flex flex-col">
              <span className="font-semibold">{t(`outcomes.${value}`)}</span>
              <span className="text-sm text-ink-soft">
                {value === 'IN_FAVOR' && preview
                  ? t('hints.IN_FAVOR', { forgiven: formatCents(preview.forgivenCents, locale), returned: formatCents(preview.returnCents, locale) })
                  : t(`hints.${value === 'IN_FAVOR' ? 'IN_FAVOR_UNKNOWN' : value}`)}
              </span>
            </span>
          </label>
        ))}
      </fieldset>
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
            data-testid={`chargeback-review-explanation-${caseId}`}
          />
          <p id={`${id}-explanation-hint`} className="text-sm text-ink-soft">
            {t('explanationHint')}
          </p>
          {explanationError ? (
            <p id={`${id}-explanation-error`} role="alert" className="text-sm font-semibold text-red-800">
              {explanationShort ? t('explanationShort', { min: CHARGEBACK_EXPLANATION_MIN }) : t('explanationUnsafe')}
            </p>
          ) : null}
        </div>
      ) : null}
      <div className="flex flex-wrap gap-3">
        <button type="submit" className={`${primaryButton} sm:w-fit`} disabled={outcome === null || pending} data-testid={`chargeback-review-submit-${caseId}`}>
          {pending ? t('sending') : t('submit')}
        </button>
        <button type="button" className="inline-flex min-h-11 items-center font-bold text-varsity-navy underline" onClick={() => setOpen(false)} disabled={pending}>
          {t('cancel')}
        </button>
      </div>
      <ActionError result={result} failed={failed} testId={`chargeback-review-error-${caseId}`} />
    </form>
  );
}

/**
 * Marcar hecha la transferencia de KORUM a la entidad tras una revisión a su favor: el Super-Admin la hace desde la cuenta de KORUM a la cuenta verificada de la
 * entidad y escribe aquí la referencia que verá la entidad en su banco. Pide el segundo factor reciente; si el banco de la entidad le ha devuelto algo mientras
 * tanto, lo pendiente ya no coincide y se pide volver a mirarlo.
 */
export function ReviewReturnTransfer({ reviewId, reference, pendingCents, organizationId }: { reviewId: number; reference: string; pendingCents: number; organizationId: string }) {
  const t = useTranslations('admin.chargebacks.review.transfer');
  const current = useLocale();
  const locale: Locale = isLocale(current) ? current : 'es';
  const router = useRouter();
  const { toast } = useToast();
  const focusPainted = useFocusPainted();
  const id = useId();
  const [transferRef, setTransferRef] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [result, setResult] = useState<ReviewReturnActionResult | null>(null);
  const [failed, setFailed] = useState(false);
  const [showErrors, setShowErrors] = useState(false);
  const [pending, startTransition] = useTransition();

  const trimmed = transferRef.trim();
  const referenceInvalid = !isValidReviewReturnReference(trimmed);
  const referenceError = showErrors && referenceInvalid;
  const confirmError = showErrors && !confirmed;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (referenceInvalid || !confirmed) {
      setShowErrors(true);
      // El foco va al primer campo con error: la referencia o, si está bien, la casilla.
      focusPainted(() => document.getElementById(referenceInvalid ? `${id}-reference` : `${id}-confirm`));
      return;
    }
    startTransition(async () => {
      setFailed(false);
      setResult(null);
      try {
        const response = await markReviewReturnAction({ reviewId, transfer: { reference: trimmed, expectedPendingCents: pendingCents } });
        setResult(response);
        if (response.status === 'DONE') {
          toast({ tone: response.entityNotified ? 'success' : 'info', title: t('done', { amount: formatCents(response.transferredCents, locale), reference }), ...(response.entityNotified ? {} : { description: t('notNotified') }) });
          router.refresh();
          focusPainted(() => document.getElementById('chargebacks-title'));
        }
      } catch {
        setFailed(true);
      }
    });
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-3 border-t-2 border-varsity-navy/10 pt-3" aria-label={t('label', { reference })} data-testid={`review-return-${reviewId}`}>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${id}-reference`} className="font-bold text-varsity-navy">
          {t('reference')}
        </label>
        <input
          id={`${id}-reference`}
          type="text"
          className="min-h-12 w-full rounded-xl border-2 border-varsity-navy bg-white px-4 text-base aria-invalid:border-red-700 sm:max-w-md"
          maxLength={REVIEW_RETURN_REFERENCE_MAX}
          value={transferRef}
          autoComplete="off"
          aria-invalid={referenceError ? true : undefined}
          aria-describedby={`${id}-reference-hint${referenceError ? ` ${id}-reference-error` : ''}`}
          onChange={(event) => setTransferRef(event.target.value)}
          data-testid={`review-return-reference-${reviewId}`}
        />
        <p id={`${id}-reference-hint`} className="text-sm text-ink-soft">
          {t('referenceHint', { max: REVIEW_RETURN_REFERENCE_MAX })}
        </p>
        {referenceError ? (
          <p id={`${id}-reference-error`} role="alert" className="text-sm font-semibold text-red-800">
            {t('referenceInvalid')}
          </p>
        ) : null}
      </div>
      <label className="flex min-h-11 items-start gap-3 py-1">
        <input
          id={`${id}-confirm`}
          type="checkbox"
          className="korum-check korum-check-start"
          checked={confirmed}
          onChange={(event) => setConfirmed(event.target.checked)}
          aria-invalid={confirmError ? true : undefined}
          aria-describedby={confirmError ? `${id}-confirm-error` : undefined}
          data-testid={`review-return-confirm-${reviewId}`}
        />
        <span>{t('confirm', { amount: formatCents(pendingCents, locale) })}</span>
      </label>
      {confirmError ? (
        <p id={`${id}-confirm-error`} role="alert" className="text-sm font-semibold text-red-800">
          {t('confirmMissing')}
        </p>
      ) : null}
      <button type="submit" className={`${primaryButton} sm:w-fit`} disabled={pending} data-testid={`review-return-submit-${reviewId}`}>
        {pending ? t('sending') : t('submit')}
      </button>
      <ActionError result={result} failed={failed} testId={`review-return-error-${reviewId}`} entityHref={`/admin/entidades/${organizationId}`} />
    </form>
  );
}
