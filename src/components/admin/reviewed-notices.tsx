'use client';

import { useFormatter, useTranslations } from 'next-intl';
import { useId, useState, useTransition } from 'react';
import { undoStuckNoticeReviewAction, type UndoNoticeReviewActionResult } from '@/app/[locale]/(superadmin)/admin/actions';
import { useToast } from '@/components/ui/toast-provider';
import { ADMIN_NOTE_MIN, KYB_NOTE_MAX } from '@/core/admin/org-360-rules';
import { useRouter } from '@/i18n/navigation';
import type { ReviewedNoticeView } from '@/services/admin/stuck-notices.service';
import { ReauthLink } from './reauth-link';

const BUTTON = 'min-h-11 rounded-xl border-2 border-varsity-navy px-4 font-bold text-varsity-navy hover:bg-varsity-navy/5 disabled:opacity-60';
const TIME = { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Madrid' } as const;

/**
 * Deshacer la revisión de un aviso de PAYCOMET dado por revisado por error (Sprint 5.20c3d, decisión 228): con una nota (sin datos personales) y el segundo factor
 * reciente. El aviso vuelve a asentarse al momento; si vuelve a fallar, su alerta se abre otra vez para revisarlo. Se dice qué pasó.
 */
function UndoNoticeReview({ eventId, describedBy }: { eventId: number; describedBy: string }) {
  const t = useTranslations('admin.reviewedNotices');
  const router = useRouter();
  const { toast } = useToast();
  const noteId = useId();
  const hintId = useId();
  const [note, setNote] = useState('');
  const [pending, startTransition] = useTransition();
  const [result, setResult] = useState<UndoNoticeReviewActionResult | null>(null);
  const [failed, setFailed] = useState(false);
  const length = note.trim().length;
  const ready = length >= ADMIN_NOTE_MIN && length <= KYB_NOTE_MAX;
  const noteInvalid = result?.status === 'INVALID' && result.fields.includes('note');

  const submit = () =>
    startTransition(async () => {
      setFailed(false);
      try {
        const outcome = await undoStuckNoticeReviewAction({ eventId, undo: { note } });
        setResult(outcome);
        if (outcome.status === 'UNDONE') {
          toast({ tone: outcome.replay === 'APPLIED' ? 'success' : 'info', title: t(`done.${outcome.replay}`) });
          router.refresh();
          document.getElementById('reviewed-notices-title')?.focus();
        }
      } catch {
        setFailed(true);
      }
    });

  return (
    <details className="rounded-xl border-2 border-varsity-navy/20 bg-white p-3" data-testid={`reviewed-notice-undo-${eventId}`}>
      <summary className="min-h-11 cursor-pointer font-bold text-varsity-navy" aria-describedby={describedBy}>
        {t('undo')}
      </summary>
      <div className="mt-3 flex flex-col gap-2">
        <p className="text-sm text-ink-soft">{t('undoIntro')}</p>
        <label htmlFor={noteId} className="text-sm font-semibold text-ink-soft">
          {t('note')}
        </label>
        <textarea
          id={noteId}
          value={note}
          maxLength={KYB_NOTE_MAX}
          rows={3}
          onChange={(event) => setNote(event.target.value)}
          aria-describedby={hintId}
          aria-invalid={noteInvalid}
          className="w-full rounded-lg border-2 border-varsity-navy/30 bg-white p-3 text-base"
          data-testid={`reviewed-notice-note-${eventId}`}
        />
        <p id={hintId} className="text-xs text-ink-soft">
          {t('noteHint', { min: ADMIN_NOTE_MIN, max: KYB_NOTE_MAX, count: length })}
        </p>
        <button type="button" onClick={submit} disabled={!ready || pending} className={BUTTON} data-testid={`reviewed-notice-submit-${eventId}`}>
          {pending ? t('saving') : t('save')}
        </button>
        {failed ? (
          <p role="alert" className="text-sm font-semibold text-red-900">
            {t('result.FAILED')}
          </p>
        ) : result && result.status !== 'UNDONE' ? (
          <p role="alert" className="text-sm font-semibold text-red-900" data-testid={`reviewed-notice-error-${eventId}`}>
            {t(`result.${result.status}`)}
            {result.status === 'REAUTH_REQUIRED' ? (
              <>
                {' '}
                <ReauthLink next="/admin">
                  {t('reauthLink')}
                </ReauthLink>
              </>
            ) : null}
          </p>
        ) : null}
      </div>
    </details>
  );
}

/** Los avisos de PAYCOMET revisados a mano (los más recientes), con lo que hace falta para reconocerlos en PAYCOMET y la nota con la que se revisaron. */
export function ReviewedNotices({ notices }: { notices: ReviewedNoticeView[] }) {
  const t = useTranslations('admin.reviewedNotices');
  const format = useFormatter();
  if (notices.length === 0) {
    return (
      <p className="rounded-xl bg-white p-4 text-ink-soft" data-testid="reviewed-notices-empty">
        {t('empty')}
      </p>
    );
  }
  return (
    <ul className="flex flex-col gap-3" data-testid="reviewed-notices">
      {notices.map((notice) => (
        <li key={notice.eventId} className="flex flex-col gap-2 rounded-2xl border-2 border-varsity-navy/20 bg-white p-4" data-testid={`reviewed-notice-${notice.eventId}`}>
          <p id={`reviewed-notice-title-${notice.eventId}`} className="font-corp font-extrabold text-varsity-navy wrap-anywhere">
            {t(`kind.${notice.notice}`, { order: notice.order ?? t('noOrder') })}
          </p>
          <p className="text-sm text-ink-soft">{t('dates', { received: format.dateTime(new Date(notice.receivedAt), TIME), reviewed: format.dateTime(new Date(notice.reviewedAt), TIME) })}</p>
          <p className="text-sm whitespace-pre-line wrap-anywhere">{t('noteLine', { note: notice.note })}</p>
          <UndoNoticeReview eventId={notice.eventId} describedBy={`reviewed-notice-title-${notice.eventId}`} />
        </li>
      ))}
    </ul>
  );
}
