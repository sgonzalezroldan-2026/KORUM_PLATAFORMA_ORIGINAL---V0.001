'use client';

import { useLocale, useTranslations } from 'next-intl';
import { formatCents } from '@/core/finance/money';
import { donationTicketRefCents } from '@/core/finance/tco.service';
import type { StudioContext } from '@/core/studio/studio-board';
import { isLocale } from '@/i18n/routing';

/**
 * Orientación de meta alcanzable (Sprint 5.25b, R-19): cuántas aportaciones hacen falta con el importe sugerido y cuántas tuvo la última campaña. Solo informa:
 * nunca impide guardar ni publicar.
 */
export function StudioGoalGuide({ goalCents, context }: { goalCents: number; context: Pick<StudioContext, 'donationTicketCents' | 'lastCampaign'> }) {
  const t = useTranslations('panel.studio.goalGuide');
  const current = useLocale();
  const locale = isLocale(current) ? current : 'es';
  if (goalCents <= 0) return null;
  // El mismo importe de referencia con el que la pizarra estima los cobros: nunca por debajo de la donación mínima.
  const ticketCents = donationTicketRefCents(context.donationTicketCents);
  const count = Math.ceil(goalCents / ticketCents);
  const last = context.lastCampaign;

  return (
    <p className="rounded-xl border-2 border-sky-300 bg-sky-50 p-3 text-sm text-sky-950 tabular-nums" data-testid="studio-goal-guide">
      {t('needed', { amount: formatCents(ticketCents, locale), count })}
      {last ? ` ${t('last', { title: last.title, count: last.contributions })}` : ''}
    </p>
  );
}
