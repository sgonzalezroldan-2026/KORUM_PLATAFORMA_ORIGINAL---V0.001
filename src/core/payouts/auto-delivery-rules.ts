import { SPLIT_WINDOW_DAYS } from '@/core/finance/campaign-window';

/**
 * Entrega automática (Sprint 5.19a2, decisiones 36 y 148; Regla 02 §4). Reglas puras, sin base de datos.
 *
 * PAYCOMET solo reparte un cobro durante 90 días. Si a cinco días del final nadie ha liquidado una campaña conseguida, la plataforma entrega **todo** su
 * dinero, de una vez, a la cuenta verificada de la entidad; lo mismo con todo lo disponible del Fondo de actividades. El día se cuenta desde el cobro más
 * antiguo del que aún queda algo por repartir: en una campaña puede ser el de un comercio llevado a ella, anterior a su primer cobro propio.
 */

const DAY_MS = 86_400_000;
/** Días antes del final de la ventana de PAYCOMET en que la plataforma entrega sola lo que nadie ha liquidado. */
export const AUTO_DELIVERY_DAYS_BEFORE = 5;
/** Día, contado desde el cobro, en que toca la entrega automática (85). La base de datos usa el mismo número en sus guardas (`20261218090000_auto_delivery`). */
export const AUTO_DELIVERY_DAY = SPLIT_WINDOW_DAYS - AUTO_DELIVERY_DAYS_BEFORE;

/** Momento en que a un cobro le toca la entrega automática. */
export const autoDeliveryAt = (chargedAt: Date): Date => new Date(chargedAt.getTime() + AUTO_DELIVERY_DAY * DAY_MS);

/** Cobros anteriores a esta fecha ya han llegado a su día 85. */
export const autoDeliveryThreshold = (now: Date): Date => new Date(now.getTime() - AUTO_DELIVERY_DAY * DAY_MS);

/** La franja de cobros que aún se pueden repartir y ya están en su día 85: del día 85 al 90. Fuera de ella, un cobro no hace que hoy toque nada. */
export const autoDeliveryChargeRange = (now: Date): { gte: Date; lte: Date } => ({ gte: new Date(now.getTime() - SPLIT_WINDOW_DAYS * DAY_MS), lte: autoDeliveryThreshold(now) });

export interface AutoDeliveryCharge {
  chargedAt: Date;
  /** Lo que aún se puede repartir de ese cobro, en céntimos. */
  availableCents: number;
}

/**
 * Cuándo toca la entrega automática: el día 85 del cobro más antiguo del que queda algo por repartir, **haya vencido o no su ventana**. Si un bloqueo la
 * retrasa más allá del día 90 de ese cobro, sigue tocando (y la alerta sigue abierta): no se «reinicia» con el cobro siguiente. `null` si no queda nada.
 */
export function autoDeliveryDueAt(charges: readonly AutoDeliveryCharge[]): Date | null {
  let oldest: number | null = null;
  for (const charge of charges) {
    if (charge.availableCents <= 0) continue;
    const time = charge.chargedAt.getTime();
    if (oldest === null || time < oldest) oldest = time;
  }
  return oldest === null ? null : autoDeliveryAt(new Date(oldest));
}

/** Los cobros desde los que puede repartir una campaña (`payoutCandidates`), como los mira la regla del día 85: lo que queda de cada uno. */
export const candidateCharges = (candidates: ReadonlyArray<{ chargedAt: Date; totalChargedCents: number }>): AutoDeliveryCharge[] => candidates.map((candidate) => ({ chargedAt: candidate.chargedAt, availableCents: candidate.totalChargedCents }));

export const autoDeliveryIsDue = (dueAt: Date | null, now: Date): dueAt is Date => dueAt !== null && dueAt.getTime() <= now.getTime();

/** Tiempo que la pasada diaria dedica como mucho a las entregas automáticas, y lo que deja libre antes del límite de la función para lo que viene después. */
export const AUTO_DELIVERY_TIME_BUDGET_MS = 180_000;
export const AUTO_DELIVERY_RESERVED_MS = 60_000;

/** Tiempo que la tarea diaria dedica como mucho a reanudar los envíos sin terminar, antes de las entregas automáticas: nunca las deja sin turno. */
export const PAYOUT_RESUME_TIME_BUDGET_MS = 90_000;

/** Instante a partir del cual la reanudación de cada día ya no empieza otra liquidación ni otro reparto: lo que falte sigue en la pasada siguiente. */
export const payoutResumeStopAt = (startedAtMs: number, deadlineMs?: number): number => Math.min(startedAtMs + PAYOUT_RESUME_TIME_BUDGET_MS, (deadlineMs ?? Number.POSITIVE_INFINITY) - AUTO_DELIVERY_RESERVED_MS);

/** Instante a partir del cual la pasada diaria ya no empieza otra entrega ni otro reparto: lo que quede sigue en la siguiente, y antes lo que antes vence. */
export const autoDeliveryStopAt = (startedAtMs: number, deadlineMs?: number): number => Math.min(startedAtMs + AUTO_DELIVERY_TIME_BUDGET_MS, (deadlineMs ?? Number.POSITIVE_INFINITY) - AUTO_DELIVERY_RESERVED_MS);

/** Días desde que le tocaba (día 85) a partir de los cuales una entrega bloqueada pasa delante: día 88, le quedan dos días o menos de plazo. */
export const AUTO_DELIVERY_URGENT_AFTER_DAYS = 3;

export interface AutoDeliveryOpenAlert {
  dedupeKey: string;
  lastSeenAt: Date;
  /** Desde cuándo le toca, como lo guardó su alerta (la fecha exacta); `null` si no se llegó a calcular. */
  dueAt: Date | null;
}

/**
 * Orden de una pasada diaria, para que con el tiempo tasado se quede fuera lo que menos prisa tiene:
 *
 * 1. Lo **bloqueado que está en sus últimos días** (del día 88 al 90 de su cobro más antiguo): si hoy se resolvió lo que lo impedía, no puede esperar otra
 *    pasada. Intentarlo cuesta poco si sigue bloqueado, y pasado el día 90 deja de ir delante.
 * 2. Lo que **no tiene alerta abierta**, antes lo que antes vence: lo que ayer no dio tiempo a empezar va por delante de lo que llega hoy.
 * 3. El **resto de lo bloqueado**, de la alerta que lleva más tiempo sin mirarse a la que menos: una campaña o un Fondo bloqueados para siempre nunca
 *    taponan a los que sí pueden salir, y entre ellos se va rotando.
 */
export function autoDeliveryOrder<T>(items: readonly T[], keyOf: (item: T) => string, dueOf: (item: T) => Date | null, openAlerts: readonly AutoDeliveryOpenAlert[], now: Date): T[] {
  const alerts = new Map(openAlerts.map((alert) => [alert.dedupeKey, alert]));
  const due = (item: T) => (alerts.get(keyOf(item))?.dueAt ?? dueOf(item))?.getTime() ?? Number.POSITIVE_INFINITY;
  const byDue = (a: T, b: T) => due(a) - due(b);
  const lastDays = (item: T) => due(item) <= now.getTime() - AUTO_DELIVERY_URGENT_AFTER_DAYS * DAY_MS && due(item) >= now.getTime() - AUTO_DELIVERY_DAYS_BEFORE * DAY_MS;
  const fresh = items.filter((item) => !alerts.has(keyOf(item))).sort(byDue);
  const blocked = items.filter((item) => alerts.has(keyOf(item)));
  const urgent = blocked.filter(lastDays).sort(byDue);
  const rest = blocked.filter((item) => !lastDays(item)).sort((a, b) => (alerts.get(keyOf(a))?.lastSeenAt.getTime() ?? 0) - (alerts.get(keyOf(b))?.lastSeenAt.getTime() ?? 0));
  return [...urgent, ...fresh, ...rest];
}
