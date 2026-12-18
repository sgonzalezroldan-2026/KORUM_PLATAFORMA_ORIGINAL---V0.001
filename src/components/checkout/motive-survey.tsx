'use client';

import { useTranslations } from 'next-intl';
import { useId, useRef, useState, useTransition } from 'react';
import { answerMotiveAction } from '@/app/[locale]/(public)/[orgSlug]/iniciativas/[id]/aportar/resultado/actions';
import { SUPPORT_MOTIVES, type SupportMotiveName } from '@/core/measure/funnel-rules';
import { useFocusPainted } from '@/lib/use-focus-painted';

/**
 * «¿Qué te ha animado a aportar?» en la vuelta del pago (Sprint 5.26, R-28; decisión 264): una pregunta cerrada, de un toque y que se puede dejar. No dice quién eres: la
 * respuesta suma uno a un total de la iniciativa y no se guarda junto al pago. El reto del curso, equipo o grupo solo se ofrece a quien aportó con uno.
 */

type Phase = 'asking' | 'answered' | 'skipped' | 'failed';

export interface MotiveSurveyProps {
  orgSlug: string;
  initiativeId: number;
  order: string;
  signature: string;
  /** La persona aportó con un curso, equipo o grupo: su reto es una respuesta posible. */
  hasChallenge: boolean;
}

export function MotiveSurvey({ orgSlug, initiativeId, order, signature, hasChallenge }: MotiveSurveyProps) {
  const t = useTranslations('portal.result.survey');
  const titleId = useId();
  const [phase, setPhase] = useState<Phase>('asking');
  const [pending, startTransition] = useTransition();
  const done = useRef<HTMLParagraphElement>(null);
  const focusPainted = useFocusPainted();

  function answer(value: SupportMotiveName | 'SKIP') {
    startTransition(async () => {
      try {
        const result = await answerMotiveAction({ orgSlug, initiativeId, order, signature, answer: value });
        setPhase(result === 'NOT_FOUND' ? 'failed' : value === 'SKIP' ? 'skipped' : 'answered');
      } catch {
        setPhase('failed');
      }
      // Los botones desaparecen: el foco pasa al mensaje para que quien usa teclado o lector de pantalla no se quede sin sitio.
      focusPainted(() => done.current);
    });
  }

  if (phase !== 'asking') {
    return (
      <p ref={done} tabIndex={-1} role={phase === 'failed' ? 'alert' : 'status'} className="rounded-2xl bg-patio-cream p-3 text-sm font-semibold text-ink focus:outline-none" data-testid="motive-survey-done">
        {t(phase)}
      </p>
    );
  }

  const options = SUPPORT_MOTIVES.filter((motive) => hasChallenge || motive !== 'COURSE_CHALLENGE');
  return (
    <section aria-labelledby={titleId} className="space-y-3 rounded-2xl border-2 border-patio-rule bg-white p-4 text-left" data-testid="motive-survey">
      <div>
        <h2 id={titleId} className="font-joy text-base font-bold text-varsity-navy">
          {t('title')}
        </h2>
        <p className="text-sm text-ink-soft">{t('hint')}</p>
      </div>
      <div role="group" aria-labelledby={titleId} className="flex flex-wrap gap-2">
        {options.map((motive) => (
          <button key={motive} type="button" disabled={pending} onClick={() => answer(motive)} className="inline-flex min-h-11 items-center rounded-xl border-2 border-patio-rule-strong bg-white px-3 text-sm font-bold text-varsity-navy hover:bg-patio-cream disabled:opacity-60" data-testid={`motive-${motive}`}>
            {t(`options.${motive}`)}
          </button>
        ))}
        <button type="button" disabled={pending} onClick={() => answer('SKIP')} className="inline-flex min-h-11 items-center rounded-xl px-3 text-sm font-bold text-ink-soft underline underline-offset-4 hover:bg-patio-cream disabled:opacity-60" data-testid="motive-skip">
          {t('skip')}
        </button>
      </div>
    </section>
  );
}
