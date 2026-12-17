import { madridIsoDate, startOfDayInMadrid } from '@/core/studio/madrid-dates';

/**
 * Exenciones sin comisión con plazo y tope por campaña (Sprint 5.18a2, decisiones 135 a 137). Funciones puras: las usan la reserva de cupos, la renovación del curso,
 * la subida de medalla, el Estudio, el panel y la salud de precios.
 *
 * - **Plazo (decisiones 135 y 137):** cada parte (el exento por defecto y la beca de medalla) vale `exemptionValidityMonths` meses de fecha a fecha desde que se
 *   consigue, hasta las 23:59 de España del último día: el exento del curso y la beca repuesta cuentan desde el **1 de septiembre** del curso, el del alta desde el
 *   alta y la diferencia de una subida de nivel desde la subida. Basta con publicar la campaña antes de la fecha.
 * - **Orden:** una campaña gasta primero lo que antes caduca; a igual fecha, el exento por defecto, después la beca y después la exención por recomendación.
 * - **Tope (decisión 136):** lo exento que usa una campaña (exento por defecto + beca + exención por recomendación, Sprint 5.25e) no pasa del menor entre un importe y
 *   un porcentaje de lo que recibe la entidad; lo que sobra queda para la siguiente campaña, con su plazo. La categoría exenta no cuenta: sigue al 0 %.
 * - **Exención por recomendación (Sprint 5.25e, decisión 84):** una parte más (`REFERRAL`), con el plazo de las demás desde el día en que se concede, que se cierra al
 *   empezar el curso nuevo como el resto.
 */

/** Meses de validez de lanzamiento y los límites que admite la consola. */
export const EXEMPTION_VALIDITY_MONTHS_DEFAULT = 3;
export const EXEMPTION_VALIDITY_MONTHS_MIN = 1;
export const EXEMPTION_VALIDITY_MONTHS_MAX = 12;
/** Días antes de caducar en que se recuerda a quienes firman que una parte sigue sin usar. */
export const EXEMPTION_REMINDER_DAYS = 15;
/** Mes y día (1 de septiembre) desde los que cuenta el plazo del exento y de la beca de cada curso. */
export const EXEMPTION_COURSE_CLOCK_START = { month: 9, day: 1 } as const;
/** Tope de descuento por campaña de lanzamiento (decisión 136): 1.500 € y el 50 %. */
export const EXEMPT_CAP_DEFAULT = { cents: 150_000, bps: 5_000 } as const;
export const BPS_FULL = 10_000;

export type ExemptionKind = 'DEFAULT' | 'MEDAL' | 'REFERRAL';

/** Los tipos de parte, en el orden en que se gastan a igual fecha. */
export const EXEMPTION_KINDS: readonly ExemptionKind[] = ['DEFAULT', 'MEDAL', 'REFERRAL'];

/** Un importe por tipo de parte, a 0. */
export const zeroByKind = (): Record<ExemptionKind, number> => ({ DEFAULT: 0, MEDAL: 0, REFERRAL: 0 });

export interface ExemptionLotView {
  id: number;
  kind: ExemptionKind;
  remainingCents: number;
  expiresAt: Date;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function isoDay(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function parseIsoDay(value: string): { year: number; month: number; day: number } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) throw new RangeError(`Fecha no válida: ${value}`);
  return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
}

/** `AAAA-MM-DD` más `months` meses de fecha a fecha: el 30 de noviembre más 3 meses es el 28 (o 29) de febrero. */
export function addMonthsToIsoDay(value: string, months: number): string {
  const { year, month, day } = parseIsoDay(value);
  const total = year * 12 + (month - 1) + months;
  const [targetYear, targetMonth] = [Math.floor(total / 12), (total % 12) + 1];
  const lastDay = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
  return isoDay(targetYear, targetMonth, Math.min(day, lastDay));
}

function nextIsoDay(value: string): string {
  const { year, month, day } = parseIsoDay(value);
  const next = new Date(Date.UTC(year, month - 1, day) + DAY_MS);
  return isoDay(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate());
}

export function assertValidityMonths(months: number): number {
  if (!Number.isSafeInteger(months) || months < EXEMPTION_VALIDITY_MONTHS_MIN || months > EXEMPTION_VALIDITY_MONTHS_MAX) {
    throw new RangeError(`Meses de validez de la exención fuera de rango: ${String(months)}`);
  }
  return months;
}

/** Último día (en España) en que vale una parte que empieza a contar en `startsAt`. */
export function exemptionLastValidDay(startsAt: Date, months: number): string {
  return addMonthsToIsoDay(madridIsoDate(startsAt), assertValidityMonths(months));
}

/** Primer instante en que una parte ya no vale: las 00:00 de España del día siguiente a su último día. */
export function exemptionExpiresAt(startsAt: Date, months: number): Date {
  const expires = startOfDayInMadrid(nextIsoDay(exemptionLastValidDay(startsAt, months)));
  if (!expires) throw new RangeError('No se pudo calcular la caducidad de la exención.');
  return expires;
}

/** Último día en que vale una parte, a partir de su `expiresAt` (lo que enseñan el panel, el Estudio y los emails: «hasta el 1 de diciembre»). */
export function lastValidDayOf(expiresAt: Date): string {
  return madridIsoDate(new Date(expiresAt.getTime() - 1));
}

/** Medianoche de España del 1 de septiembre del curso `AAAA-AAAA` (desde ahí cuentan el exento y la beca del curso). */
export function courseExemptionClockStart(period: string): Date {
  const match = /^(\d{4})-\d{4}$/.exec(period);
  if (!match) throw new RangeError(`Curso no válido: ${period}`);
  const start = startOfDayInMadrid(isoDay(Number(match[1]), EXEMPTION_COURSE_CLOCK_START.month, EXEMPTION_COURSE_CLOCK_START.day));
  if (!start) throw new RangeError(`Curso no válido: ${period}`);
  return start;
}

/**
 * Desde cuándo cuenta el exento del curso de una entidad: el 1 de septiembre o, si se dio de alta después, su alta. Sin curso, el alta (o el momento de concederlo).
 * Si el curso se renueva antes del 1 de septiembre (el corte de cupos es el 22 de agosto), la parte ya vale, pero su plazo empieza el 1 de septiembre.
 */
export function courseExemptionStart(period: string | null, organizationCreatedAt: Date | null, now: Date): Date {
  const signup = organizationCreatedAt ?? now;
  if (period === null) return signup;
  const clock = courseExemptionClockStart(period);
  return signup.getTime() > clock.getTime() ? signup : clock;
}

/** `true` si la parte ya no vale en `now`. */
export function isLotExpired(lot: { expiresAt: Date }, now: Date): boolean {
  return now.getTime() >= lot.expiresAt.getTime();
}

/** `true` si toca el recordatorio de los 15 días: queda algo, aún vale y faltan 15 días o menos. */
export function isLotReminderDue(lot: { expiresAt: Date; remainingCents: number; reminderSentAt: Date | null }, now: Date): boolean {
  if (lot.reminderSentAt || lot.remainingCents <= 0 || isLotExpired(lot, now)) return false;
  return lot.expiresAt.getTime() - now.getTime() <= EXEMPTION_REMINDER_DAYS * DAY_MS;
}

/** Orden en que se gastan las partes: primero la que antes caduca; a igual fecha, el exento por defecto, la beca y la recomendación; después, la más antigua. */
export function compareLotsForUse(a: ExemptionLotView, b: ExemptionLotView): number {
  const byDate = a.expiresAt.getTime() - b.expiresAt.getTime();
  if (byDate !== 0) return byDate;
  if (a.kind !== b.kind) return EXEMPTION_KINDS.indexOf(a.kind) - EXEMPTION_KINDS.indexOf(b.kind);
  return a.id - b.id;
}

/** Las partes vigentes con algo por gastar, en el orden en que se gastan. */
export function usableLots<T extends ExemptionLotView>(lots: readonly T[], now: Date): T[] {
  return lots.filter((lot) => lot.remainingCents > 0 && !isLotExpired(lot, now)).sort(compareLotsForUse);
}

/**
 * Reparte `amountCents` entre las partes de un tipo en su orden: devuelve cuánto se toma de cada una. Lanza si no alcanza (quien llama ya comprobó la suma).
 */
export function allocateFromLots<T extends ExemptionLotView>(lots: readonly T[], kind: ExemptionKind, amountCents: number, now: Date): Array<{ lot: T; amountCents: number }> {
  if (!Number.isSafeInteger(amountCents) || amountCents < 0) throw new RangeError(`Importe no válido: ${String(amountCents)}`);
  const picks: Array<{ lot: T; amountCents: number }> = [];
  let pending = amountCents;
  for (const lot of usableLots(lots, now)) {
    if (pending === 0) break;
    if (lot.kind !== kind) continue;
    const take = Math.min(pending, lot.remainingCents);
    picks.push({ lot, amountCents: take });
    pending -= take;
  }
  if (pending > 0) throw new RangeError(`Las partes de tipo ${kind} no alcanzan para ${amountCents} céntimos.`);
  return picks;
}

export interface ExemptCap {
  /** Máximo en euros (céntimos); `null`: sin máximo en euros. */
  maxCents: number | null;
  /** Máximo en porcentaje de lo que recibe la entidad (puntos básicos); 10000: sin máximo en porcentaje. */
  maxBps: number;
}

/** El tope de una campaña con lo que recibe la entidad (`netCents`): el menor entre el importe y el porcentaje (redondeado hacia abajo); `null` si no limita. */
export function exemptCapCents(netCents: number, cap: ExemptCap): number | null {
  if (!Number.isSafeInteger(netCents) || netCents < 0) throw new RangeError(`Neto no válido: ${String(netCents)}`);
  if (!Number.isSafeInteger(cap.maxBps) || cap.maxBps < 0 || cap.maxBps > BPS_FULL) throw new RangeError(`Porcentaje del tope no válido: ${String(cap.maxBps)}`);
  if (cap.maxCents !== null && (!Number.isSafeInteger(cap.maxCents) || cap.maxCents < 0)) throw new RangeError(`Importe del tope no válido: ${String(cap.maxCents)}`);
  const byPct = cap.maxBps >= BPS_FULL ? null : Number((BigInt(netCents) * BigInt(cap.maxBps)) / BigInt(BPS_FULL));
  if (byPct === null) return cap.maxCents;
  return cap.maxCents === null ? byPct : Math.min(byPct, cap.maxCents);
}

/** `true` si el tope no limita nunca (100 % y sin importe). */
export function isCapUnlimited(cap: ExemptCap): boolean {
  return cap.maxCents === null && cap.maxBps >= BPS_FULL;
}

/** `true` si la beca se gasta antes que el exento por defecto: alguna parte de beca caduca antes que todas las del exento. */
export function medalExpiresFirst(lots: readonly ExemptionLotView[], now: Date): boolean {
  const first = usableLots(lots, now)[0];
  return first?.kind === 'MEDAL';
}

/** Suma de lo que queda por tipo en las partes vigentes. */
export function remainingByKind(lots: readonly ExemptionLotView[], now: Date): Record<ExemptionKind, number> {
  const totals = zeroByKind();
  for (const lot of usableLots(lots, now)) totals[lot.kind] += lot.remainingCents;
  return totals;
}
