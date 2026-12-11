'use client';

import { useTranslations } from 'next-intl';
import { useId, useState, useTransition } from 'react';
import { reviewStuckNoticeAction, type StuckNoticeActionResult } from '@/app/[locale]/(superadmin)/admin/actions';
import { useToast } from '@/components/ui/toast-provider';
import { ADMIN_NOTE_MIN, KYB_NOTE_MAX } from '@/core/admin/org-360-rules';
import { useRouter } from '@/i18n/navigation';
import { ReauthLink } from './reauth-link';

const BUTTON = 'min-h-11 rounded-xl border-2 border-varsity-navy px-4 font-bold text-varsity-navy hover:bg-varsity-navy/5 disabled:opacity-60';

/**
 * Un aviso de PAYCOMET que la plataforma no puede asentar (alerta `PAYMENT_NOTICE_STUCK`, Sprint 5.20c3c, N48): el Super-Admin lo comprueba en PAYCOMET y lo da
 * por revisado con una nota (sin datos personales) y su segundo factor reciente. No mueve dinero: el aviso queda fuera de la conciliación y la alerta no vuelve.
 */
export function StuckNoticeReview({ eventId, describedBy }: { eventId: number; describedBy?: string }) {
  const t = useTranslations('admin.alerts.stuckNoticeReview');
  const router = useRouter();
  const { toast } = useToast();
  const noteId = useId();
  const hintId = useId();
  const [note, setNote] = useState('');
  const [checked, setChecked] = useState(false);
  const [pending, startTransition] = useTransition();
  const [result, setResult] = useState<StuckNoticeActionResult | null>(null);
  const [failed, setFailed] = useState(false);
  const length = note.trim().length;
  const ready = checked && length >= ADMIN_NOTE_MIN && length <= KYB_NOTE_MAX;
  const noteInvalid = result?.status === 'INVALID' && result.fields.includes('note');

  const submit = () =>
    startTransition(async () => {
      setFailed(false);
      try {
        const outcome = await reviewStuckNoticeAction({ eventId, review: { note, checkedInPaycomet: checked } });
        setResult(outcome);
        if (outcome.status === 'REVIEWED') {
          toast({ tone: 'success', title: t('done') });
          router.refresh();
          document.getElementById('admin-alerts')?.focus();
        }
      } catch {
        setFailed(true);
      }
    });

  return (
    <details className="rounded-xl border-2 border-varsity-navy/20 bg-white p-3" data-testid="stuck-notice-review">
      <summary className="min-h-11 cursor-pointer font-bold text-varsity-navy" aria-describedby={describedBy}>
        {t('summary')}
      </summary>
      <div className="mt-3 flex flex-col gap-2">
        <p className="text-sm text-ink-soft">{t('intro')}</p>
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
          data-testid="stuck-notice-note"
        />
        <p id={hintId} className="text-xs text-ink-soft">
          {t('noteHint', { min: ADMIN_NOTE_MIN, max: KYB_NOTE_MAX, count: length })}
        </p>
        <label className="flex min-h-11 items-start gap-2 text-sm">
          <input type="checkbox" checked={checked} onChange={(event) => setChecked(event.target.checked)} className="korum-check korum-check-start" data-testid="stuck-notice-checked" />
          <span>{t('checked')}</span>
        </label>
        <button type="button" onClick={submit} disabled={!ready || pending} className={BUTTON} data-testid="stuck-notice-submit">
          {pending ? t('saving') : t('save')}
        </button>
        {failed ? (
          <p role="alert" className="text-sm font-semibold text-red-900">
            {t('result.FAILED')}
          </p>
        ) : result && result.status !== 'REVIEWED' ? (
          <p role="alert" className="text-sm font-semibold text-red-900" data-testid="stuck-notice-error">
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
