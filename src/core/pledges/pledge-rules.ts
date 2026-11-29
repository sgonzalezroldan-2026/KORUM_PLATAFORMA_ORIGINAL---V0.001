import { randomBytes } from 'node:crypto';
import { paymentsOpen } from '@/core/checkout/payment-cutoff';
import { z } from 'zod';
import { FOURTEEN_DAY_RULE_DAYS } from '@/core/finance/fourteen-day-rule';
import { endOfDayInMadrid } from '@/core/studio/studio-draft';
import { acceptedTermsSchema } from '@/core/legal/payment-terms';
import { PLEDGE_LAST_CHARGE_DAY, PLEDGE_MAX_CENTS, PLEDGE_MIN_CENTS, PLEDGE_MONTH_OPTIONS } from './pledge-limits';

export { chargeDayOf, pledgeCommitmentCents, pledgeFeeCents } from './pledge-limits';

/**
 * Reglas de la aportación mensual de Mi Hucha (`PLEDGE`, skill de pagos §7). Funciones puras y deterministas: cuánto se cobra, qué día, a qué
 * campaña va cada mes y qué envía el navegador. Nunca hay saldo: cada mes es una donación a una campaña que está recaudando.
 */

const fiscalSchema = z.object({
  taxId: z.string().trim().min(5).max(20),
  /** Apellidos y nombre, en el orden del Modelo 182. */
  fullName: z.string().trim().min(3).max(120),
  provinceCode: z.string().regex(/^\d{2}$/)
});

export const pledgeInputSchema = z.object({
  orgSlug: z.string().min(1).max(80),
  /** `null`: cada mes, la campaña que antes cierre. */
  initiativeId: z.number().int().positive().nullable(),
  amountCents: z.number().int().min(PLEDGE_MIN_CENTS).max(PLEDGE_MAX_CENTS),
  months: z.number().int().refine((value) => (PLEDGE_MONTH_OPTIONS as readonly number[]).includes(value)),
  fiscal: fiscalSchema.nullable(),
  locale: z.enum(['es', 'ca', 'en']),
  /** La casilla de las condiciones de la aportación mensual y la versión aceptada (Sprint 5.15, decisión 38). */
  terms: acceptedTermsSchema
});

export type PledgeInput = z.infer<typeof pledgeInputSchema>;

const MADRID_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit' });

/** Fecha del calendario de España (año, mes 0-11 y día) de un instante. */
function madridDate(date: Date): { year: number; month: number; day: number } {
  const parts = Object.fromEntries(MADRID_DATE.formatToParts(date).map((part) => [part.type, part.value]));
  return { year: Number(parts.year), month: Number(parts.month) - 1, day: Number(parts.day) };
}

/**
 * Siguiente cobro: el día `chargeDay` del primer mes **de España** en que ese día aún no ha llegado, a las 00:00 UTC (la tarea corre a las 07:00
 * UTC, ya ese mismo día en España). Todo se cuenta en el calendario de España, igual que `chargeDayOf`: un primer pago a las 00:30 del día 5
 * en Madrid (23:30 UTC del 4) deja el siguiente para el 5 del mes que viene, nunca para unas horas después (auditoría del Sprint 3.8, B1).
 * Siempre se calcula desde **ahora**: tras una pausa o un parón de la tarea no se cobran meses atrasados de golpe.
 */
export function nextChargeAt(after: Date, chargeDay: number): Date {
  if (!Number.isInteger(chargeDay) || chargeDay < 1 || chargeDay > PLEDGE_LAST_CHARGE_DAY) throw new RangeError(`Día de cobro fuera de rango: ${chargeDay}`);
  const today = madridDate(after);
  return new Date(Date.UTC(today.year, today.day < chargeDay ? today.month : today.month + 1, chargeDay));
}

export interface PledgeCampaign {
  id: number;
  closesAt: Date;
}

/**
 * Campaña de este mes: la preferida si sigue recaudando y, si no, la que antes cierre (a igualdad, la más antigua). `null` si la entidad no
 * tiene ninguna: ese mes no se cobra y se avisa a la familia.
 */
export function pickPledgeCampaign<T extends PledgeCampaign>(open: readonly T[], preferredId: number | null, now: Date): T | null {
  // Los pagos se cierran 20 minutos antes del cierre (Sprint 5.17b, decisión 79).
  const live = open.filter((campaign) => paymentsOpen(campaign.closesAt, now));
  const preferred = preferredId === null ? undefined : live.find((campaign) => campaign.id === preferredId);
  if (preferred) return preferred;
  return [...live].sort((a, b) => a.closesAt.getTime() - b.closesAt.getTime() || a.id - b.id)[0] ?? null;
}

/** Día del calendario de España (`AAAA-MM-DD`) de un instante. */
export const madridDay = (date: Date): string => MADRID_DATE.format(date);

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Un día `AAAA-MM-DD` que existe en el calendario (el 30 de febrero, no). */
export function isIsoDay(day: string): boolean {
  const match = ISO_DAY.exec(day);
  if (!match) return false;
  const [year, month, date] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const value = new Date(Date.UTC(year, month - 1, date));
  return value.getUTCFullYear() === year && value.getUTCMonth() === month - 1 && value.getUTCDate() === date;
}

/** El día `AAAA-MM-DD` que cae `days` días de calendario después (sin horas: el cambio de hora no lo mueve). */
function addCalendarDays(day: string, days: number): string {
  const match = ISO_DAY.exec(day);
  if (!match) throw new RangeError(`Día no válido: ${day}`);
  return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + days)).toISOString().slice(0, 10);
}

/**
 * Desistimiento de Mi Hucha (decisión 38; condiciones de la aportación mensual §6; TRLGDCU, art. 71): **14 días naturales** desde el día en que se confirma el
 * primer pago, en la hora de España, sin contar ese día; el último cuenta entero. Cancelar dentro devuelve la gestión cobrada (nunca la donación, que sigue en su
 * campaña). El número de días es el valor único de la regla de los 14 días.
 */
export const pledgeWithdrawalLastDay = (activatedAt: Date): string => addCalendarDays(madridDay(activatedAt), FOURTEEN_DAY_RULE_DAYS);

/** Primer instante en que ya no cabe: el comienzo, en España, del día siguiente al último. Es la fecha de «si la cancelas antes del…» (primeras capas §7). */
export function pledgeWithdrawalDeadline(activatedAt: Date): Date {
  const lastMinute = endOfDayInMadrid(pledgeWithdrawalLastDay(activatedAt));
  if (!lastMinute) throw new RangeError('Último día del desistimiento no válido');
  return new Date(lastMinute.getTime() + 60_000);
}

/**
 * Para un desistimiento pedido por email (decisión 107): el Super-Admin indica **el día** en que llegó el email, y vale si ese día está entre el del primer pago y
 * el último de los 14 (en la hora de España).
 */
export function withinPledgeWithdrawalOnDay(activatedAt: Date | null, day: string): boolean {
  if (activatedAt === null || !isIsoDay(day)) return false;
  return day >= madridDay(activatedAt) && day <= pledgeWithdrawalLastDay(activatedAt);
}

/** La petición de cancelar (el clic de la persona) llega dentro de los 14 días: el mismo cómputo por días que la del email. Sin primer pago no hay nada que devolver. */
export const withinPledgeWithdrawal = (activatedAt: Date | null, requestedAt: Date): boolean => withinPledgeWithdrawalOnDay(activatedAt, madridDay(requestedAt));

/** Pedido de un cobro de Mi Hucha: aleatorio y sin datos de la persona. `KD` donación, `KT` entrada, `KS` patrocinio, `KH` Mi Hucha. */
export const newPledgeOrder = (): string => `KH${randomBytes(8).toString('hex').toUpperCase()}`;
