import { z } from 'zod';
import { CAMPAIGN_RATINGS } from './funnel-rules';

/**
 * «¿Cómo ha ido?» (Sprint 5.26, R-28; decisión 265): cuándo se le pregunta a la entidad por una campaña terminada. Funciones puras: el servicio lee las iniciativas y aquí se decide.
 * Se pregunta por toda iniciativa que ya no recauda **haya salido bien o no** (conseguida, cerrada, vencida o devuelta), durante 30 días y una sola vez; se descartan las que nunca
 * llegaron a recaudar (borradores y canceladas) y las que siguen abiertas o en votación.
 */

export const FEEDBACK_STATUSES = ['GOAL_REACHED', 'CLOSED', 'EXPIRED', 'REFUNDING', 'REFUNDED'] as const;
export type FeedbackStatus = (typeof FEEDBACK_STATUSES)[number];
export const FEEDBACK_WINDOW_DAYS = 30;
/** Cuántas preguntas se enseñan a la vez en el panel: la entidad no ve una lista de encuestas. */
export const FEEDBACK_MAX_SHOWN = 2;

export interface FeedbackCandidate {
  status: string;
  closesAt: Date;
  /** Cuándo la cerró la entidad antes de su fecha (Sprint 5.17b); vacío si siguió recaudando hasta su fecha límite. */
  closedEarlyAt: Date | null;
}

export const isFeedbackStatus = (status: string): status is FeedbackStatus => (FEEDBACK_STATUSES as readonly string[]).includes(status);

/**
 * Cuándo terminó de recaudar: su fecha límite o, si la entidad la cerró antes con su firma, ese día. Una campaña que llega a su meta sigue recaudando hasta entonces (decisión 68),
 * así que la fecha de la meta no cuenta: con ella, una campaña de 60 días que llegó a la meta el día 10 nunca llegaría a preguntarse.
 */
export function feedbackEndedAt(candidate: FeedbackCandidate): Date {
  return candidate.closedEarlyAt ?? candidate.closesAt;
}

/** ¿Toca preguntar hoy? Terminó hace como mucho 30 días y no hace falta que ya haya terminado en el futuro (una fecha límite aún por llegar no cuenta). */
export function feedbackIsDue(candidate: FeedbackCandidate, now: Date): boolean {
  if (!isFeedbackStatus(candidate.status)) return false;
  const endedAt = feedbackEndedAt(candidate).getTime();
  return endedAt <= now.getTime() && endedAt >= now.getTime() - FEEDBACK_WINDOW_DAYS * 86_400_000;
}

/** Si la campaña se consiguió (la pregunta lo dice así: «tu campaña conseguida» o «tu campaña»). */
export const feedbackAchieved = (status: string): boolean => status === 'GOAL_REACHED' || status === 'CLOSED';

export const campaignFeedbackSchema = z.object({
  initiativeId: z.number().int().min(1).max(2_147_483_647),
  /** `SKIP` es «Ahora no»: se guarda sin valoración para no volver a preguntar. */
  rating: z.enum([...CAMPAIGN_RATINGS, 'SKIP'])
});
export type CampaignFeedbackInput = z.infer<typeof campaignFeedbackSchema>;
