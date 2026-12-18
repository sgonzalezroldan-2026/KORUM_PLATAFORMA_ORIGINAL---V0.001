'use client';

import { useTranslations } from 'next-intl';
import { useId, useRef, useState, useTransition } from 'react';
import { answerCampaignFeedbackAction } from '@/app/[locale]/(dashboard)/panel/[orgSlug]/(gestion)/feedback-actions';
import { CAMPAIGN_RATINGS, type CampaignRatingName } from '@/core/measure/funnel-rules';
import { useFocusPainted } from '@/lib/use-focus-painted';
import type { PendingFeedback } from '@/services/panel/campaign-feedback.service';

/**
 * «¿Cómo ha ido?» en el cuadro de mandos (Sprint 5.26, R-28; decisión 265): una campaña terminada, cuatro respuestas y «Ahora no». Aparece 30 días y se contesta una vez. Cada
 * pregunta es independiente: al contestar una se queda el aviso de que se guardó y las demás siguen ahí.
 */

const FACE: Record<CampaignRatingName, string> = { VERY_GOOD: '😀', GOOD: '🙂', OK: '😐', BAD: '🙁' };

type Phase = 'asking' | 'done' | 'skipped';

function FeedbackQuestion({ orgSlug, item }: { orgSlug: string; item: PendingFeedback }) {
  const t = useTranslations('panel.feedback');
  const titleId = useId();
  const [phase, setPhase] = useState<Phase>('asking');
  const [failed, setFailed] = useState(false);
  const [pending, startTransition] = useTransition();
  const status = useRef<HTMLParagraphElement>(null);
  const focusPainted = useFocusPainted();

  function answer(rating: CampaignRatingName | 'SKIP') {
    startTransition(async () => {
      try {
        const result = await answerCampaignFeedbackAction(orgSlug, { initiativeId: item.initiativeId, rating });
        const ok = result.status === 'OK';
        setFailed(!ok);
        if (ok) setPhase(rating === 'SKIP' ? 'skipped' : 'done');
      } catch {
        setFailed(true);
      }
      // El mensaje (gracias o error) recibe el foco: teclado y lector de pantalla. Si falla, las respuestas siguen ahí para reintentar.
      focusPainted(() => status.current);
    });
  }

  if (phase !== 'asking') {
    return (
      <p ref={status} tabIndex={-1} role="status" className="text-sm font-semibold text-ink focus:outline-none" data-testid="campaign-feedback-done">
        {t(phase === 'done' ? 'thanks' : 'skipped')}
      </p>
    );
  }

  return (
    <div className="space-y-2" data-testid="campaign-feedback-question">
      {failed ? (
        <p ref={status} tabIndex={-1} role="alert" className="text-sm font-semibold text-red-800 focus:outline-none" data-testid="campaign-feedback-failed">
          {t('failed')}
        </p>
      ) : null}
      <p id={titleId} className="font-semibold text-ink wrap-anywhere">
        {t(item.achieved ? 'questionAchieved' : 'question', { title: item.title })}
      </p>
      <div role="group" aria-labelledby={titleId} className="flex flex-wrap gap-2">
        {CAMPAIGN_RATINGS.map((rating) => (
          <button key={rating} type="button" disabled={pending} onClick={() => answer(rating)} className="inline-flex min-h-11 items-center gap-2 rounded-xl border-2 border-patio-rule-strong bg-white px-3 text-sm font-bold text-varsity-navy hover:bg-patio-cream disabled:opacity-60" data-testid={`feedback-${rating}`}>
            <span aria-hidden="true">{FACE[rating]}</span>
            {t(`ratings.${rating}`)}
          </button>
        ))}
        <button type="button" disabled={pending} onClick={() => answer('SKIP')} className="inline-flex min-h-11 items-center rounded-xl px-3 text-sm font-bold text-ink-soft underline underline-offset-4 hover:bg-patio-cream disabled:opacity-60" data-testid="feedback-skip">
          {t('skip')}
        </button>
      </div>
    </div>
  );
}

export function CampaignFeedbackCard({ orgSlug, items }: { orgSlug: string; items: PendingFeedback[] }) {
  const t = useTranslations('panel.feedback');
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="korum-trust-vault space-y-3 p-4" data-testid="campaign-feedback">
      <h2 id={headingId} className="font-corp text-lg font-extrabold text-varsity-navy">
        <span aria-hidden="true">{'💬 '}</span>
        {t('title')}
      </h2>
      <p className="text-sm text-ink-soft">{t('hint')}</p>
      {items.map((item) => (
        <FeedbackQuestion key={item.initiativeId} orgSlug={orgSlug} item={item} />
      ))}
    </section>
  );
}
