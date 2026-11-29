'use client';

import { useLocale, useTranslations } from 'next-intl';
import { useId, useState, useTransition, type FormEvent } from 'react';
import { decideExemptReviewAction, type ExemptDecisionActionResult } from '@/app/[locale]/(superadmin)/admin/revisiones/actions';
import { primaryButton, secondaryButton } from '@/components/auth/auth-ui';
import { useToast } from '@/components/ui/toast-provider';
import { EXEMPT_LIMITS, EXEMPT_REJECT_REASONS, type ExemptRejectReason } from '@/core/studio/exempt-review-rules';
import { Link, useRouter } from '@/i18n/navigation';
import type { Locale } from '@/i18n/routing';
import { localizedPath } from '@/lib/seo/marketing-routes';

/**
 * Decisión sobre una campaña al 0 % en revisión (Sprint 5.18a3, decisiones 138 y 139): aprobar, con una nota opcional que llega a quienes firman, o rechazar
 * con un motivo de la lista cerrada y un texto que lo explica (al menos 10 caracteres). Si caducó el segundo factor lo dice y enlaza a pasarlo otra vez; si
 * otra persona ya la decidió, ofrece recargar. Al terminar, recarga la bandeja.
 */
export function ExemptReviewDecision({ reviewId, title }: { reviewId: number; title: string }) {
  const t = useTranslations('admin.exemptReviews.decision');
  const locale = useLocale() as Locale;
  const router = useRouter();
  const { toast } = useToast();
  const id = useId();
  const [decision, setDecision] = useState<'APPROVE' | 'REJECT' | null>(null);
  const [reason, setReason] = useState<ExemptRejectReason | ''>('');
  const [note, setNote] = useState('');
  const [outcome, setOutcome] = useState<ExemptDecisionActionResult | null>(null);
  const [failed, setFailed] = useState(false);
  const [pending, startTransition] = useTransition();
  const [showErrors, setShowErrors] = useState(false);

  const noteTooShort = decision === 'REJECT' && note.trim().length < EXEMPT_LIMITS.noteMin;
  const reasonMissing = decision === 'REJECT' && reason === '';

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (decision === null) return;
    if (noteTooShort || reasonMissing) {
      setShowErrors(true);
      return;
    }
    startTransition(async () => {
      setFailed(false);
      setOutcome(null);
      try {
        const body = decision === 'APPROVE' ? { decision, ...(note.trim() ? { note: note.trim() } : {}) } : { decision, reason, note: note.trim() };
        const result = await decideExemptReviewAction({ reviewId, decision: body });
        setOutcome(result);
        if (result.status === 'DONE') {
          toast({ tone: 'success', title: result.decision === 'REJECTED' ? t('done.rejected', { title }) : result.published ? t('done.published', { title }) : t('done.approvedNotPublished', { title }) });
          router.refresh();
        }
      } catch {
        setFailed(true);
      }
    });
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-3" aria-label={t('label', { title })} data-testid={`exempt-decision-${reviewId}`}>
      <fieldset className="flex flex-col gap-2">
        <legend className="font-bold text-varsity-navy">{t('question')}</legend>
        <label className="flex min-h-11 items-center gap-3">
          <input type="radio" name={`${id}-decision`} className="size-5" checked={decision === 'APPROVE'} onChange={() => setDecision('APPROVE')} data-testid={`exempt-approve-${reviewId}`} />
          <span className="font-semibold">{t('approve')}</span>
        </label>
        <label className="flex min-h-11 items-center gap-3">
          <input type="radio" name={`${id}-decision`} className="size-5" checked={decision === 'REJECT'} onChange={() => setDecision('REJECT')} data-testid={`exempt-reject-${reviewId}`} />
          <span className="font-semibold">{t('reject')}</span>
        </label>
      </fieldset>
      {decision === 'REJECT' ? (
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
            onChange={(event) => setReason((EXEMPT_REJECT_REASONS as readonly string[]).includes(event.target.value) ? (event.target.value as ExemptRejectReason) : '')}
            data-testid={`exempt-reason-${reviewId}`}
          >
            <option value="">{t('reasonChoose')}</option>
            {EXEMPT_REJECT_REASONS.map((value) => (
              <option key={value} value={value}>
                {t(`reasons.${value}`)}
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
      {decision !== null ? (
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-note`} className="font-bold text-varsity-navy">
            {decision === 'REJECT' ? t('noteRequired') : t('noteOptional')}
          </label>
          <textarea
            id={`${id}-note`}
            className="min-h-24 w-full rounded-xl border-2 border-varsity-navy bg-white p-3 text-base aria-invalid:border-red-700"
            maxLength={EXEMPT_LIMITS.noteMax}
            value={note}
            aria-invalid={showErrors && noteTooShort ? true : undefined}
            aria-describedby={`${id}-note-hint${showErrors && noteTooShort ? ` ${id}-note-error` : ''}`}
            onChange={(event) => setNote(event.target.value)}
            data-testid={`exempt-note-${reviewId}`}
          />
          <p id={`${id}-note-hint`} className="text-sm text-ink-soft">
            {t('noteHint')}
          </p>
          {showErrors && noteTooShort ? (
            <p id={`${id}-note-error`} role="alert" className="text-sm font-semibold text-red-800">
              {t('noteTooShort', { min: EXEMPT_LIMITS.noteMin })}
            </p>
          ) : null}
        </div>
      ) : null}
      <button type="submit" className={`${decision === 'REJECT' ? secondaryButton : primaryButton} sm:w-fit`} disabled={decision === null || pending} data-testid={`exempt-submit-${reviewId}`}>
        {pending ? t('sending') : decision === 'REJECT' ? t('submitReject') : t('submitApprove')}
      </button>
      {failed ? (
        <p role="alert" className="text-sm font-semibold text-red-900">
          {t('outcome.FAILED')}
        </p>
      ) : outcome && outcome.status !== 'DONE' ? (
        <p role="alert" className="text-sm font-semibold text-red-900" data-testid={`exempt-outcome-${reviewId}`}>
          {outcome.status === 'REJECTED' ? t(`outcome.${outcome.reason}`) : t(`outcome.${outcome.status}`)}
          {outcome.status === 'REAUTH_REQUIRED' ? (
            <>
              {' '}
              <Link href={{ pathname: '/acceso/doble-factor', query: { next: localizedPath(locale, '/admin/revisiones') } }} className="inline-flex min-h-11 items-center underline">
                {t('reauthLink')}
              </Link>
            </>
          ) : null}
          {outcome.status === 'REJECTED' && outcome.reason === 'NOT_PENDING' ? (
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
