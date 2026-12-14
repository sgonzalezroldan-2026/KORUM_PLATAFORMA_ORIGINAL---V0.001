'use client';

import { useFormatter, useTranslations } from 'next-intl';
import { MADRID_DATE_TIME } from '@/lib/madrid-date-time';
import type { ModerationSponsorView } from '@/services/panel/sponsor-moderation-data';

/**
 * Lo que la entidad debe saber de los plazos de un comercio en publicidad (Sprint 5.16c), en su tarjeta de la bandeja: hasta cuándo puede decidir y que, si no decide,
 * quedará admitido (decisión 78); que quedó admitido sin decisión; y que una renovación pagada dos veces espera a que el comercio diga si la quiere recuperar. El texto
 * lleva la fecha y la hora: el color no es lo único que lo dice (Regla 03 §8).
 */
export function SponsorDeadlineNotes({ sponsor }: { sponsor: ModerationSponsorView }) {
  const t = useTranslations('panel.sponsors.deadline');
  const format = useFormatter();
  const at = (iso: string) => format.dateTime(new Date(iso), MADRID_DATE_TIME);
  return (
    <>
      {sponsor.needsDecision && sponsor.decisionDeadline ? (
        <p className="rounded-xl border-2 border-amber-300 bg-amber-50 p-3 text-sm font-semibold text-amber-950" data-testid="sponsor-decision-deadline">
          {t('pending', { date: at(sponsor.decisionDeadline) })}
        </p>
      ) : null}
      {sponsor.admittedTacitly && (sponsor.status === 'APPROVED' || sponsor.status === 'CREDIT_POOL') ? (
        <p className="text-sm text-ink-soft" data-testid="sponsor-admitted-tacitly">
          {t('tacit')}
        </p>
      ) : null}
      {sponsor.duplicateHeldUntil ? (
        <p className="rounded-xl border-2 border-sky-200 bg-sky-50 p-3 text-sm text-sky-950" data-testid="sponsor-duplicate-held">
          {t('duplicate', { date: at(sponsor.duplicateHeldUntil) })}
        </p>
      ) : null}
    </>
  );
}
