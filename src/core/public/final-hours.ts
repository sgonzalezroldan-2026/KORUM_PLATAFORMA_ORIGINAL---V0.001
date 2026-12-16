import { paymentsOpen } from '@/core/checkout/payment-cutoff';

/**
 * Aviso de las últimas 72 horas a quien ya aportó (Sprint 5.25a, R-07, decisión 82 del promotor). Es un **aviso del servicio**, no publicidad: le dice qué va a
 * pasar con su aportación si no se llega a la meta. Sale una sola vez por persona y campaña, **solo** si la campaña:
 *
 * - es una campaña con presupuesto (`BUDGET`, sin entradas ni vales), sigue recaudando (`FUNDRAISING`) y aún admite pagos (los 20 minutos de la decisión 79);
 * - cierra dentro de las próximas 72 horas;
 * - va **entre el 50 % y el 99 %**: lo recaudado es al menos la mitad de la meta y no la alcanza (en céntimos, nunca con el porcentaje redondeado).
 *
 * Nunca a quien no aportó (lo garantiza quién recibe el reparto: solo donaciones completadas). La tarea diaria deja la difusión pendiente y, al repartirla, se
 * vuelve a comprobar todo: si mientras tanto la campaña llega a la meta, baja del 50 % o se suspende, no sale.
 */

export const FINAL_HOURS_WINDOW_HOURS = 72;
const HOUR_MS = 3_600_000;

export interface FinalHoursCampaign {
  status: string;
  format: string;
  ticketSubtype: string | null;
  goalCents: number;
  raisedCents: number;
  closesAt: Date;
}

/** ¿Va la campaña entre el 50 % y el 99 % de su meta? En céntimos: `2 × recaudado ≥ meta` y `recaudado < meta`. */
export function inFinalHoursRange(raisedCents: number, goalCents: number): boolean {
  return goalCents > 0 && raisedCents * 2 >= goalCents && raisedCents < goalCents;
}

/** ¿Faltan 72 horas o menos para el cierre, con los pagos aún abiertos? */
export function inFinalHoursWindow(closesAt: Date, now: Date): boolean {
  return paymentsOpen(closesAt, now) && closesAt.getTime() - now.getTime() <= FINAL_HOURS_WINDOW_HOURS * HOUR_MS;
}

/** Límite superior del cierre para buscar en la base las campañas que ya están en sus últimas 72 horas. */
export function finalHoursHorizon(now: Date): Date {
  return new Date(now.getTime() + FINAL_HOURS_WINDOW_HOURS * HOUR_MS);
}

/** ¿Toca el aviso ahora? Sin contar la suspensión, que se comprueba aparte en la base. */
export function finalHoursNoticeDue(campaign: FinalHoursCampaign, now: Date): boolean {
  return (
    campaign.status === 'FUNDRAISING' &&
    campaign.format === 'BUDGET' &&
    campaign.ticketSubtype === null &&
    inFinalHoursRange(campaign.raisedCents, campaign.goalCents) &&
    inFinalHoursWindow(campaign.closesAt, now)
  );
}
