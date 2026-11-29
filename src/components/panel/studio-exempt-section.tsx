'use client';

import { useFormatter, useTranslations } from 'next-intl';
import { useRef, useState, type FormEvent } from 'react';
import { removeExemptEvidenceAction, withdrawExemptReviewAction } from '@/app/[locale]/(dashboard)/panel/[orgSlug]/(gestion)/estudio/actions';
import { Field, FormAlert, SelectField, secondaryButton } from '@/components/auth/auth-ui';
import { DATED_PURPOSES, EXEMPT_LIMITS, EXEMPT_PURPOSE_TYPES, EXEMPT_REVIEW_DAYS, type ExemptPurposeDraft, type ExemptPurposeType } from '@/core/studio/exempt-review-rules';
import type { PublishBlocker } from '@/core/studio/studio-board';
import { useRouter } from '@/i18n/navigation';
import { CLOSING_FORMAT } from '@/lib/closing-format';

/**
 * Campaña al 0 % en el Estudio (Sprint 5.18a3, decisiones 138 a 143): el destino del dinero que se declara al publicarla, el justificante opcional y el estado
 * de su revisión por KORUM. Mientras es borrador, la entidad elige el destino de una lista, a quién se pagará y la fecha de la actividad; puede adjuntar el
 * presupuesto, la reserva o la carta de la ONG, y las que lo traen se revisan antes. En revisión, todo se enseña sin poder cambiarlo, con el día en que, como
 * muy tarde, se publica y un botón para retirarla y seguir editando. Rechazada, el motivo de KORUM. Publicada, lo declarado, que ya no cambia, y si lleva el sello.
 */

export interface ExemptReviewView {
  /** Revisión en curso: hasta cuándo se espera a KORUM. */
  pendingDeadlineIso: string | null;
  /** La última revisión ya decidida (o retirada). */
  last: { status: 'APPROVED' | 'AUTO_APPROVED' | 'REJECTED' | 'WITHDRAWN' | 'PENDING'; rejectReason: string | null; note: string | null; publishFailure: string | null; published: boolean } | null;
  /** Hay una aprobación sin publicar de este mismo texto, presupuesto y destino: se publica sin volver a revisión. */
  approvedReusable: boolean;
  evidenceFileId: string | null;
  /** La aprobó KORUM y se publicó con ella: lleva el sello. */
  approvedAtIso: string | null;
}

export interface StudioExemptSectionProps {
  orgSlug: string;
  initiativeId: number | null;
  purpose: ExemptPurposeDraft;
  onChange: (purpose: ExemptPurposeDraft) => void;
  editable: boolean;
  /** Avisos junto a cada campo tras el primer intento de publicar. */
  showErrors: boolean;
  blockers: readonly PublishBlocker[];
  review: ExemptReviewView | null;
  today: string;
  maxBytes: number;
}

const ERRORS: Partial<Record<PublishBlocker, 'type' | 'payee' | 'activity'>> = {
  EXEMPT_PURPOSE_MISSING: 'type',
  EXEMPT_PAYEE_MISSING: 'payee',
  EXEMPT_ACTIVITY_DATE_MISSING: 'activity',
  EXEMPT_ACTIVITY_DATE_INVALID: 'activity'
};

export function StudioExemptSection({ orgSlug, initiativeId, purpose, onChange, editable, showErrors, blockers, review, today, maxBytes }: StudioExemptSectionProps) {
  const t = useTranslations('panel.studio.exempt');
  const tBlockers = useTranslations('panel.studio.blockers');
  const format = useFormatter();
  const router = useRouter();
  const [busy, setBusy] = useState<'upload' | 'remove' | 'withdraw' | null>(null);
  const [notice, setNoticeState] = useState<{ tone: 'error' | 'success'; text: string; during: string | null } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const errors: Partial<Record<'type' | 'payee' | 'activity', string>> = {};
  if (showErrors) {
    for (const blocker of blockers) {
      const field = ERRORS[blocker];
      if (field && !errors[field]) errors[field] = tBlockers(blocker);
    }
  }
  const dated = purpose.type !== null && DATED_PURPOSES.has(purpose.type);
  const pending = review?.pendingDeadlineIso ?? null;
  // Un aviso de la sección («Justificante adjuntado») solo vale en el estado en que se dio: al pasar a revisión o salir de ella ya no se enseña (revisión de experiencia del 5.18a3).
  const shownNotice = notice !== null && notice.during === pending ? notice : null;
  const setNotice = (next: { tone: 'error' | 'success'; text: string } | null) => setNoticeState(next === null ? null : { ...next, during: pending });
  const last = review?.last ?? null;
  const evidenceHref = review?.evidenceFileId ? `/api/panel/campana-justificante/${review.evidenceFileId}?${new URLSearchParams({ orgSlug }).toString()}` : null;
  const purposeLabel = (type: ExemptPurposeType) => t(`purposes.${type}`);

  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (initiativeId === null) return;
    const file = fileInput.current?.files?.[0];
    if (!file) {
      setNotice({ tone: 'error', text: t('evidence.choose') });
      return;
    }
    if (file.size > maxBytes) {
      setNotice({ tone: 'error', text: t('evidence.tooLarge') });
      return;
    }
    setBusy('upload');
    setNotice(null);
    try {
      const data = new FormData();
      data.set('file', file);
      const response = await fetch(`/api/panel/campana-justificante?${new URLSearchParams({ orgSlug, initiativeId: String(initiativeId) }).toString()}`, { method: 'POST', body: data });
      if (response.ok) {
        setNotice({ tone: 'success', text: t('evidence.uploaded') });
        if (fileInput.current) fileInput.current.value = '';
        router.refresh();
      } else {
        setNotice({ tone: 'error', text: t(response.status === 413 ? 'evidence.tooLarge' : response.status === 429 ? 'evidence.rateLimited' : 'evidence.failed') });
      }
    } finally {
      setBusy(null);
    }
  }

  async function removeEvidence() {
    if (initiativeId === null) return;
    setBusy('remove');
    setNotice(null);
    try {
      const result = await removeExemptEvidenceAction(orgSlug, initiativeId);
      if (result.status === 'OK') {
        setNotice({ tone: 'success', text: t('evidence.removed') });
        router.refresh();
      } else setNotice({ tone: 'error', text: t('evidence.failed') });
    } finally {
      setBusy(null);
    }
  }

  async function withdraw() {
    if (initiativeId === null) return;
    setBusy('withdraw');
    setNotice(null);
    try {
      const result = await withdrawExemptReviewAction(orgSlug, initiativeId);
      if (result.status === 'WITHDRAWN') router.refresh();
      else setNotice({ tone: 'error', text: t('review.withdrawFailed') });
    } finally {
      setBusy(null);
    }
  }

  return (
    <section aria-labelledby="studio-exempt-title" className="flex flex-col gap-4 rounded-2xl border-2 border-varsity-emerald bg-emerald-50/60 p-4" data-testid="studio-exempt">
      <div className="flex flex-col gap-1">
        <h2 id="studio-exempt-title" className="font-corp text-lg font-extrabold text-varsity-navy">
          <span aria-hidden="true">{'💚 '}</span>
          {t('title')}
        </h2>
        <p className="text-sm text-ink">{t('intro', { days: EXEMPT_REVIEW_DAYS })}</p>
        <p className="text-sm font-semibold text-emerald-900">
          <span aria-hidden="true">{'✅ '}</span>
          {t('sealPromise', { days: EXEMPT_REVIEW_DAYS })}
        </p>
      </div>

      {pending ? (
        <div role="status" className="flex flex-col gap-2 rounded-xl border-2 border-varsity-gold bg-amber-50 p-3 text-sm text-amber-950" data-testid="exempt-review-pending">
          <p className="font-extrabold">
            <span aria-hidden="true">{'⏳ '}</span>
            {t('review.pendingTitle')}
          </p>
          <p>{t('review.pendingBody', { date: format.dateTime(new Date(pending), CLOSING_FORMAT) })}</p>
          <button type="button" className={`${secondaryButton} sm:w-fit`} disabled={busy !== null} onClick={withdraw} data-testid="exempt-review-withdraw">
            {busy === 'withdraw' ? t('review.withdrawing') : t('review.withdraw')}
          </button>
        </div>
      ) : last?.status === 'REJECTED' ? (
        <div role="status" className="flex flex-col gap-1 rounded-xl border-2 border-red-700 bg-red-50 p-3 text-sm text-red-950" data-testid="exempt-review-rejected">
          <p className="font-extrabold">{t('review.rejectedTitle')}</p>
          <p>
            <span className="font-bold">{t('review.reason')}</span> {t(`reasons.${last.rejectReason ?? 'OTHER'}`)}
          </p>
          {last.note ? <p className="whitespace-pre-line wrap-anywhere">{last.note}</p> : null}
          <p>{t('review.rejectedNext')}</p>
        </div>
      ) : (last?.status === 'APPROVED' || last?.status === 'AUTO_APPROVED') && !last.published && last.publishFailure ? (
        <div role="status" className="flex flex-col gap-1 rounded-xl border-2 border-varsity-gold bg-amber-50 p-3 text-sm text-amber-950" data-testid="exempt-review-failed">
          <p className="font-extrabold">{t(last.status === 'AUTO_APPROVED' ? 'review.failedTitleAuto' : 'review.failedTitle')}</p>
          <p>{t(`failures.${last.publishFailure}`)}</p>
          <p>{t(review?.approvedReusable ? 'review.failedReusable' : 'review.failedChanged')}</p>
        </div>
      ) : review?.approvedAtIso ? (
        <p role="status" className="rounded-xl bg-emerald-100 p-3 text-sm font-semibold text-emerald-950" data-testid="exempt-review-sealed">
          <span aria-hidden="true">{'✅ '}</span>
          {t('review.sealed', { date: format.dateTime(new Date(review.approvedAtIso), { dateStyle: 'long', timeZone: 'Europe/Madrid' }) })}
        </p>
      ) : null}

      {editable && !pending ? (
        <div className="flex flex-col gap-4">
          <SelectField
            label={t('fields.type')}
            hint={purpose.type ? t(`purposeHints.${purpose.type}`) : t('fields.typeHint')}
            value={purpose.type ?? ''}
            error={errors.type}
            onChange={(event) => onChange({ ...purpose, type: (EXEMPT_PURPOSE_TYPES as readonly string[]).includes(event.target.value) ? (event.target.value as ExemptPurposeType) : null })}
            options={[{ value: '', label: t('fields.typeChoose') }, ...EXEMPT_PURPOSE_TYPES.map((type) => ({ value: type, label: purposeLabel(type) }))]}
            data-testid="exempt-purpose-type"
          />
          <div className="mobile-stack grid gap-4 sm:grid-cols-2">
            <Field label={t('fields.payee')} hint={t('fields.payeeHint')} value={purpose.payeeName} maxLength={EXEMPT_LIMITS.payeeMax} error={errors.payee} onChange={(event) => onChange({ ...purpose, payeeName: event.target.value })} data-testid="exempt-payee" />
            <Field
              type="date"
              label={dated ? t('fields.activityRequired') : t('fields.activityOptional')}
              hint={t('fields.activityHint')}
              value={purpose.activityOn ?? ''}
              min={today}
              error={errors.activity}
              onChange={(event) => onChange({ ...purpose, activityOn: event.target.value === '' ? null : event.target.value })}
              data-testid="exempt-activity"
            />
          </div>
          <div className="flex flex-col gap-2 rounded-xl border-2 border-dashed border-varsity-emerald/60 bg-white p-3" data-testid="exempt-evidence">
            <p className="font-bold text-varsity-navy">{t('evidence.title')}</p>
            <p className="text-sm text-ink-soft">{t('evidence.hint')}</p>
            {initiativeId === null ? (
              <p className="text-sm font-semibold text-ink-soft">{t('evidence.saveFirst')}</p>
            ) : (
              <>
                {evidenceHref ? (
                  <p className="flex flex-wrap items-center gap-x-4 text-sm">
                    <a href={evidenceHref} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center font-bold text-varsity-navy underline underline-offset-4" data-testid="exempt-evidence-open">
                      <span aria-hidden="true">{'📎 '}</span>
                      {t('evidence.open')}
                    </a>
                    <button type="button" className="inline-flex min-h-11 items-center font-semibold text-red-800 underline underline-offset-4 disabled:opacity-60" disabled={busy !== null} onClick={removeEvidence} data-testid="exempt-evidence-remove">
                      {busy === 'remove' ? t('evidence.removing') : t('evidence.remove')}
                    </button>
                  </p>
                ) : null}
                <form onSubmit={upload} className="flex flex-col gap-2 sm:flex-row sm:items-end">
                  <label className="flex flex-col gap-1 text-sm font-semibold text-varsity-navy">
                    {evidenceHref ? t('evidence.replace') : t('evidence.choose')}
                    <input ref={fileInput} type="file" accept="application/pdf,image/png,image/jpeg,image/webp" className="min-h-11 text-sm" data-testid="exempt-evidence-file" />
                  </label>
                  <button type="submit" className={`${secondaryButton} sm:w-fit`} disabled={busy !== null} data-testid="exempt-evidence-upload">
                    {busy === 'upload' ? t('evidence.uploading') : t('evidence.upload')}
                  </button>
                </form>
              </>
            )}
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-3" data-testid="exempt-declared">
        <dl className="mobile-stack grid gap-3 text-sm sm:grid-cols-2">
          <div>
            <dt className="font-bold text-varsity-navy">{t('fields.type')}</dt>
            <dd>{purpose.type ? purposeLabel(purpose.type) : t('declared.none')}</dd>
          </div>
          <div>
            <dt className="font-bold text-varsity-navy">{t('fields.payee')}</dt>
            <dd className="wrap-anywhere">{purpose.payeeName.trim() !== '' ? purpose.payeeName : t('declared.none')}</dd>
          </div>
          <div>
            <dt className="font-bold text-varsity-navy">{t('declared.activity')}</dt>
            <dd>{purpose.activityOn ? format.dateTime(new Date(`${purpose.activityOn}T12:00:00Z`), { dateStyle: 'long', timeZone: 'Europe/Madrid' }) : t('declared.none')}</dd>
          </div>
          <div>
            <dt className="font-bold text-varsity-navy">{t('evidence.title')}</dt>
            <dd>
              {evidenceHref ? (
                <a href={evidenceHref} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center font-bold text-varsity-navy underline underline-offset-4">
                  {t('evidence.open')}
                </a>
              ) : (
                t('declared.noEvidence')
              )}
            </dd>
          </div>
        </dl>
        {!pending ? <p className="text-sm text-ink-soft">{t('declared.locked')}</p> : null}
        </div>
      )}

      {shownNotice ? <FormAlert tone={shownNotice.tone}>{shownNotice.text}</FormAlert> : null}
    </section>
  );
}
