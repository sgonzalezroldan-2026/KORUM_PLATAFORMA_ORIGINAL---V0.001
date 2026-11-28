/**
 * La regla de los 14 días (Regla 02 §12): cuando alguien que debe decidir calla, o cuando una persona se arrepiente de un pago que no es una donación, el
 * plazo es siempre el mismo y la devolución es automática, sin el Super-Admin. Es **un valor único** para toda la plataforma: si Paycomet responde que un
 * cobro solo se puede devolver durante menos tiempo, se acorta aquí y vale para todos los casos (cambio de fecha de un evento desde el Sprint 5.13; vales,
 * aportación voluntaria, Mi Hucha, comercios y, desde el Sprint 5.17, campañas vencidas).
 */
export const FOURTEEN_DAY_RULE_DAYS = 14;

const DAY_MS = 86_400_000;

/** Final del plazo que empieza en `from`. */
export function fourteenDayDeadline(from: Date): Date {
  return new Date(from.getTime() + FOURTEEN_DAY_RULE_DAYS * DAY_MS);
}

/** Los avisos a quien debe decidir antes de que se cumpla el plazo: días que faltan (comercios, decisión 78; campañas vencidas, decisión 29). */
export const FOURTEEN_DAY_REMINDER_DAYS = [7, 3, 1] as const;
export type FourteenDayReminder = (typeof FOURTEEN_DAY_REMINDER_DAYS)[number];

/** Días que faltan, redondeados hacia arriba: con 6 días y 2 horas, faltan 7. `0` o menos: el plazo ha vencido. */
export const daysUntil = (deadline: Date, now: Date): number => Math.ceil((deadline.getTime() - now.getTime()) / DAY_MS);

/**
 * El aviso que toca hoy, o `null`. Es el más cercano que aún no ha pasado: con 7 días, el de 7; con 6, 5 o 4, el de 7 (ya enviado, no se repite); con 3 o 2,
 * el de 3; con 1, el de 1. Si la tarea no corrió un día, el aviso sale al siguiente, nunca dos a la vez.
 */
export function fourteenDayReminderDue(deadline: Date, now: Date): FourteenDayReminder | null {
  const left = daysUntil(deadline, now);
  if (left < 1) return null;
  return [...FOURTEEN_DAY_REMINDER_DAYS].sort((a, b) => a - b).find((days) => left <= days) ?? null;
}
