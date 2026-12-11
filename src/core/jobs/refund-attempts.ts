import { retryDelayMs } from './job-schedule';

/**
 * Reintentos de las devoluciones rechazadas por PAYCOMET (`MASS_REFUND`): cuántas veces se piden antes de dejarlas en la consola sin volver a intentarlo y la clave
 * de la alerta de una devolución parcial rechazada. Viven aparte para que los lea también la liquidación (Sprint 5.19c: una devolución de vales rechazada hasta
 * agotar los reintentos deja de hacerla esperar) sin cargar la tarea entera.
 */
export const MAX_REFUND_ATTEMPTS = 5;

/** La espera entre intentos de una devolución parte del intervalo de la tarea (10 min): una menor se cumpliría siempre y no esperaría nada. */
export const REFUND_RETRY_BASE_MS = 10 * 60_000;

/** ¿Ya se pidió `MAX_REFUND_ATTEMPTS` veces? Entonces se deja en la consola sin volver a intentarlo hasta que una persona cierre su alerta. */
export const refundRetryExhausted = (alert: { occurrences: number }): boolean => alert.occurrences >= MAX_REFUND_ATTEMPTS;

/** ¿Aún no ha pasado la espera desde el último rechazo? Crece con cada intento (`retryDelayMs`). */
export const refundRetryWaiting = (alert: { occurrences: number; lastSeenAt: Date }, now: Date): boolean =>
  alert.lastSeenAt.getTime() + retryDelayMs(Math.max(1, alert.occurrences), REFUND_RETRY_BASE_MS) > now.getTime();

/** Alerta `REFUND_REJECTED` de una devolución parcial (lo no gastado de unos vales o la gestión de Mi Hucha) que PAYCOMET rechazó. */
export const partialRejectedAlertKey = (contributionId: number) => `REFUND_REJECTED:partial:${contributionId}`;
