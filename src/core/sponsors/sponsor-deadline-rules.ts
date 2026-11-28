import { fourteenDayDeadline, FOURTEEN_DAY_RULE_DAYS } from '@/core/finance/fourteen-day-rule';

/**
 * Plazos de los comercios en modo publicidad (Sprint 5.16c, Regla 02 §12). Funciones puras: las tareas y los servicios leen la hora, bloquean y avisan.
 *
 * - **Admisión (decisión 78, que cambia la 24):** la entidad tiene `SPONSOR_DECISION_DAYS` desde el cobro para admitir o no a un comercio en publicidad. Si
 *   calla, **queda admitido** y su dinero sigue como el de cualquier comercio admitido. Avisos a quienes firman a 7, 3 y 1 días del final, que dicen qué pasará.
 * - **Suspensión (decisión 119):** mientras la entidad o la campaña estén suspendidas, el plazo se para: nadie queda admitido solo. Al levantarse, si quedan
 *   menos de `SUSPENSION_RESUME_DAYS`, el plazo se alarga hasta esos días desde el levantamiento, con sus avisos.
 * - **Factura de la entidad (decisión 120):** tras admitirlo, la entidad sube la factura que emite al comercio; recordatorios a los 3, 7 y 14 días.
 * - **Renovación pagada dos veces (decisión 25):** el segundo pago espera `SPONSOR_DECISION_DAYS` sin repartirse, para que el comercio pueda recuperarlo
 *   entero con un botón; si no lo pide, vale como la renovación del año siguiente.
 *
 * El plazo es el valor único de la Regla 02 §12 (`FOURTEEN_DAY_RULE_DAYS`): si PAYCOMET obliga a acortarlo, se cambia allí y vale también aquí.
 */


const DAY_MS = 86_400_000;

/** Los 14 días de la Regla 02 §12: para decidir sobre un comercio en publicidad y para recuperar una renovación pagada dos veces. */
export const SPONSOR_DECISION_DAYS = FOURTEEN_DAY_RULE_DAYS;
/** Avisos a quienes firman antes de que el comercio quede admitido: días que faltan (decisión 78). */
export const DECISION_REMINDER_DAYS = [7, 3, 1] as const;
/** Al levantarse una suspensión, el plazo para decidir nunca queda por debajo de estos días (decisión 119): así llegan los tres avisos. */
export const SUSPENSION_RESUME_DAYS = 7;
/** Recordatorios de subir la factura de la entidad: días desde la admisión (decisión 120). */
export const INVOICE_REMINDER_DAYS = [3, 7, 14] as const;
/** Pasado esto desde la admisión, un recordatorio de factura que no salió (la tarea no corrió) ya no se envía: el panel sigue diciendo «pendiente». */
export const INVOICE_REMINDER_WINDOW_DAYS = 7;

/** Fin del plazo de la entidad para decidir: 14 días desde el cobro. */
export const decisionDeadlineFrom = (paidAt: Date): Date => fourteenDayDeadline(paidAt);

/** Hasta cuándo puede el comercio recuperar el segundo pago de una renovación: 14 días desde ese cobro. */
export const duplicateRefundUntil = (paidAt: Date): Date => fourteenDayDeadline(paidAt);

/** El plazo tras levantarse una suspensión: el que tenía o, si quedan menos de 7 días, 7 días desde el levantamiento. */
export function resumedDeadline(deadline: Date, liftedAt: Date): Date {
  return new Date(Math.max(deadline.getTime(), liftedAt.getTime() + SUSPENSION_RESUME_DAYS * DAY_MS));
}

/** Días que faltan, redondeados hacia arriba: con 6 días y 2 horas, faltan 7. `0` o menos: el plazo ha vencido. */
export const daysLeft = (deadline: Date, now: Date): number => Math.ceil((deadline.getTime() - now.getTime()) / DAY_MS);

/**
 * El aviso que toca hoy, o `null`. Es el más cercano que aún no ha pasado: con 7 días, el de 7; con 6, 5 o 4, el de 7 (ya enviado, no se repite); con 3 o 2,
 * el de 3; con 1, el de 1. Si la tarea no corrió un día, el aviso sale al siguiente, nunca dos a la vez.
 */
export function decisionReminderDue(deadline: Date, now: Date): (typeof DECISION_REMINDER_DAYS)[number] | null {
  const left = daysLeft(deadline, now);
  if (left < 1) return null;
  const due = [...DECISION_REMINDER_DAYS].sort((a, b) => a - b).find((days) => left <= days);
  return due ?? null;
}

/** El recordatorio de factura que toca hoy, o `null`: el último cuyo día ya ha llegado, mientras no pase una semana de él. */
export function invoiceReminderDue(admittedAt: Date, now: Date): (typeof INVOICE_REMINDER_DAYS)[number] | null {
  const elapsed = Math.floor((now.getTime() - admittedAt.getTime()) / DAY_MS);
  const due = [...INVOICE_REMINDER_DAYS].sort((a, b) => b - a).find((days) => elapsed >= days);
  if (due === undefined || elapsed >= due + INVOICE_REMINDER_WINDOW_DAYS) return null;
  return due;
}

/**
 * `true` si la entidad aún puede decidir **no** admitirlo: dentro del plazo o con el plazo parado por una suspensión que empezó cuando aún estaba abierto (uno ya vencido
 * al suspenderse ya estaba admitido, decisión 78). Admitirlo vale siempre.
 */
export function canStillReject(deadline: Date | null, now: Date, suspendedSince: Date | null): boolean {
  if (deadline === null) return true;
  if (suspendedSince !== null && deadline.getTime() > suspendedSince.getTime()) return true;
  return deadline.getTime() > now.getTime();
}
