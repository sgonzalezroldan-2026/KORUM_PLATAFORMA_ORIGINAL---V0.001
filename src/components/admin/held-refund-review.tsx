'use client';

import { useLocale, useTranslations } from 'next-intl';
import { useId, useState, useTransition, type FormEvent } from 'react';
import { reviewHeldRefundAction, type HeldRefundReviewActionResult } from '@/app/[locale]/(superadmin)/admin/contracargos/actions';
import { primaryButton } from '@/components/auth/auth-ui';
import { useToast } from '@/components/ui/toast-provider';
import { normalizeReviewNote, REVIEW_NOTE_MAX, REVIEW_NOTE_MIN, reviewNoteIsUnsafe, reviewNoteLength, type PartialRefundReviewOutcome } from '@/core/finance/partial-refund-review-rules';
import { Link, useRouter } from '@/i18n/navigation';
import { isLocale, type Locale } from '@/i18n/routing';
import { localizedPath } from '@/lib/seo/marketing-routes';
import { useFocusPainted } from '@/lib/use-focus-painted';

/**
 * Revisión de una devolución parcial retenida (Sprint 5.19c, N27): liberarla (se envía) o anularla (su contra-asiento, y se asientan los avisos que esperaban: lo de
 * unos vales vuelve a la campaña; la gestión de Mi Hucha, a los ingresos de KORUM), siempre con una nota interna. Si caducó el segundo factor lo dice y enlaza a pasarlo otra vez; si otra persona ya la resolvió, ofrece recargar.
 */
export function HeldRefundReview({ contributionId, outcomes, noticeCount, pledge }: { contributionId: number; outcomes: PartialRefundReviewOutcome[]; noticeCount: number; pledge: boolean }) {
  const t = useTranslations('admin.chargebacks.held.review');
  const current = useLocale();
  const locale: Locale = isLocale(current) ? current : 'es';
  const router = useRouter();
  const { toast } = useToast();
  const focusPainted = useFocusPainted();
  const id = useId();
  const [outcome, setOutcome] = useState<PartialRefundReviewOutcome | null>(null);
  const [note, setNote] = useState('');
  const [result, setResult] = useState<HeldRefundReviewActionResult | null>(null);
  const [failed, setFailed] = useState(false);
  const [pending, startTransition] = useTransition();
  const [showErrors, setShowErrors] = useState(false);

  const normalized = normalizeReviewNote(note);
  const noteShort = reviewNoteLength(normalized) < REVIEW_NOTE_MIN;
  const noteUnsafe = !noteShort && reviewNoteIsUnsafe(normalized);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (outcome === null) return;
    if (noteShort || noteUnsafe) {
      setShowErrors(true);
      return;
    }
    startTransition(async () => {
      setFailed(false);
      setResult(null);
      try {
        const response = await reviewHeldRefundAction({ contributionId, review: { outcome, note: normalized } });
        setResult(response);
        if (response.status === 'DONE') {
          toast({ tone: 'success', title: t(`done.${response.outcome}`), ...(response.noticesSettled > 0 ? { description: t('done.notices', { count: response.noticesSettled }) } : {}) });
          router.refresh();
          focusPainted(() => document.getElementById('chargebacks-title'));
        }
      } catch {
        setFailed(true);
      }
    });
  }

  const noteError = showErrors && (noteShort || noteUnsafe);
  return (
    <form onSubmit={submit} className="flex flex-col gap-3 border-t-2 border-varsity-navy/10 pt-3" aria-label={t('label')} data-testid={`held-refund-review-${contributionId}`}>
      <fieldset className="flex flex-col gap-2">
        <legend className="font-bold text-varsity-navy">{t('question')}</legend>
        {outcomes.map((value) => (
          <label key={value} className="flex min-h-11 items-start gap-3 py-1">
            <input type="radio" name={`${id}-outcome`} className="mt-0.5 size-5 shrink-0" checked={outcome === value} onChange={() => setOutcome(value)} data-testid={`held-refund-outcome-${contributionId}-${value}`} />
            <span className="flex flex-col">
              <span className="font-semibold">{t(`outcomes.${value}`)}</span>
              <span className="text-sm text-ink-soft">{value === 'CANCELLED' ? t(pledge ? 'hints.CANCELLED_PLEDGE' : 'hints.CANCELLED', { count: noticeCount }) : t('hints.RELEASED')}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {outcome !== null ? (
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-note`} className="font-bold text-varsity-navy">
            {t('note')}
          </label>
          <textarea
            id={`${id}-note`}
            className="min-h-28 w-full rounded-xl border-2 border-varsity-navy bg-white p-3 text-base aria-invalid:border-red-700"
            maxLength={REVIEW_NOTE_MAX}
            value={note}
            aria-invalid={noteError ? true : undefined}
            aria-describedby={`${id}-note-hint${noteError ? ` ${id}-note-error` : ''}`}
            onChange={(event) => setNote(event.target.value)}
            data-testid={`held-refund-note-${contributionId}`}
          />
          <p id={`${id}-note-hint`} className="text-sm text-ink-soft">
            {t('noteHint')}
          </p>
          {noteError ? (
            <p id={`${id}-note-error`} role="alert" className="text-sm font-semibold text-red-800">
              {noteShort ? t('noteShort', { min: REVIEW_NOTE_MIN }) : t('noteUnsafe')}
            </p>
          ) : null}
        </div>
      ) : null}
      <button type="submit" className={`${primaryButton} sm:w-fit`} disabled={outcome === null || pending} data-testid={`held-refund-submit-${contributionId}`}>
        {pending ? t('sending') : t('submit')}
      </button>
      {failed ? (
        <p role="alert" className="text-sm font-semibold text-red-900">
          {t('result.FAILED')}
        </p>
      ) : result && result.status !== 'DONE' ? (
        <p role="alert" className="text-sm font-semibold text-red-900" data-testid={`held-refund-error-${contributionId}`}>
          {result.status === 'REJECTED' ? t(`result.${result.reason}`) : t(`result.${result.status}`)}
          {result.status === 'REAUTH_REQUIRED' ? (
            <>
              {' '}
              <Link href={{ pathname: '/acceso/doble-factor', query: { next: localizedPath(locale, '/admin/contracargos') } }} className="inline-flex min-h-11 items-center underline">
                {t('reauthLink')}
              </Link>
            </>
          ) : null}
          {result.status === 'REJECTED' && result.reason !== 'NOTICE_FAILED' ? (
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
