import { madridDayStart } from '@/core/audit/audit-query';
import { FOURTEEN_DAY_RULE_DAYS, fourteenDayReminderDue, type FourteenDayReminder } from '@/core/finance/fourteen-day-rule';
import { madridDay } from '@/core/pledges/pledge-rules';
import { RESIZE_MIN_WINDOW_DAYS } from './resize-limits';

/**
 * Plazo de una campaña vencida sin llegar a la meta (Sprint 5.17, decisión 29, Regla 02 §4 y §12). Funciones puras: la tarea y el panel leen la hora y la base.
 *
 * - **14 días naturales** desde el día del vencimiento (`expiryDay`), en la hora de España, sin contar ese día: el último cuenta entero. Al empezar el día siguiente, si la
 *   entidad no ha decidido (votar un proyecto más pequeño o devolver), **la plataforma devuelve el 100 % sola** a cada persona.
 * - **Antes, si deja de dar tiempo a votar:** la votación necesita `RESIZE_MIN_WINDOW_DAYS` de la ventana de 90 días de PAYCOMET desde el primer cobro. El día en que
 *   eso deja de cumplirse ya no se puede votar, así que la devolución empieza al comienzo de ese día y el último para decidir es el anterior.
 * - **Sin votación posible desde el vencimiento** (sin donaciones de familias, sin margen en la ventana o con una votación ya hecha): la devolución empieza al
 *   vencer (decisión 125).
 * - **Una suspensión no lo para** (decisión 126): la fecha que se da a las familias el día del vencimiento se cumple siempre.
 *
 * Avisos a quienes firman 7, 3 y 1 días antes. El plazo es el valor único de la regla de los 14 días (`FOURTEEN_DAY_RULE_DAYS`): si PAYCOMET obliga a acortarlo, se
 * cambia allí y vale también aquí.
 */

const DAY_MS = 86_400_000;

/** Comienzo, en España, del día en que ya no se puede lanzar la votación: el de los 90 − 18 = 72 días desde el primer cobro. */
export function voteCutoffDayStart(firstPayinAt: Date): Date {
  return madridDayStart(madridDay(new Date(firstPayinAt.getTime() + (90 - RESIZE_MIN_WINDOW_DAYS) * DAY_MS)));
}

export interface ExpiredRefundInput {
  /** Fecha límite de la campaña (cuando venció). */
  closesAt: Date;
  firstPayinAt: Date | null;
  /** ¿Se puede lanzar la votación ahora? (campaña de presupuesto con donaciones, sin votación previa y con margen en la ventana). */
  canVote: boolean;
  now: Date;
}

/**
 * Cuándo empieza la devolución automática. Con votación posible, lo que llegue antes: el día siguiente a los 14 o el día en que deja de dar tiempo a votar. Sin
 * votación posible, ahora mismo.
 */
export function expiredRefundAt(input: ExpiredRefundInput): Date {
  if (!input.canVote) return input.now;
  const afterFourteen = madridDayStart(expiryDay(input.closesAt, input.now), FOURTEEN_DAY_RULE_DAYS + 1);
  const cutoff = input.firstPayinAt ? voteCutoffDayStart(input.firstPayinAt) : afterFourteen;
  const refundAt = cutoff.getTime() < afterFourteen.getTime() ? cutoff : afterFourteen;
  // Nunca antes del propio vencimiento: con la ventana justa, la devolución empieza al vencer.
  return refundAt.getTime() < input.now.getTime() ? input.now : refundAt;
}

/**
 * Día del vencimiento (`AAAA-MM-DD`, en España): el de su fecha límite. Si vence más de un día después (una campaña conseguida que un contracargo devolvió a
 * recaudar con la fecha ya pasada), el día en que vence de verdad: así la entidad tiene también sus 14 días (auditoría financiera del 5.17, H1).
 */
export function expiryDay(closesAt: Date, now: Date): string {
  return now.getTime() - closesAt.getTime() >= DAY_MS ? madridDay(now) : madridDay(closesAt);
}

/** Último día (`AAAA-MM-DD`, en España) en que la entidad puede decidir: el anterior al de la devolución. */
export const lastDecisionDay = (refundAt: Date): string => madridDay(new Date(refundAt.getTime() - 1));

/** ¿Toca devolver ya? Ha llegado la fecha o ya no se puede votar (p. ej. un contracargo se llevó la última donación). */
export const isAutoRefundDue = (refundAt: Date, now: Date, canVote: boolean): boolean => !canVote || refundAt.getTime() <= now.getTime();

/** El aviso de 7, 3 o 1 días que toca hoy a quienes firman, o `null`. */
export const expiredReminderDue = (refundAt: Date, now: Date): FourteenDayReminder | null => fourteenDayReminderDue(refundAt, now);
