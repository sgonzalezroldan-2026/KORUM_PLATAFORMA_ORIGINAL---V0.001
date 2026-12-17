import { z } from 'zod';
import { explanationSchema } from '@/core/finance/chargeback-review-rules';
import { exemptionExpiresAt } from '@/core/finance/exemption-rules';
import { ACADEMIC_YEAR_START, academicYearFor } from '@/core/finance/academic-year';
import { startOfDayInMadrid } from '@/core/studio/madrid-dates';

/**
 * Exención por recomendación (Sprint 5.25e, decisión 84; decisiones del promotor del 2026-12-17). Reglas puras: si una recomendación se premia y hasta cuándo vale lo
 * concedido. La base de datos y el servicio (`referral-exemption.service.ts`) las aplican con la fila de la entidad que recomendó bloqueada.
 *
 * - **Cuándo:** al publicar la entidad recomendada su primera iniciativa (campaña, evento o venta de vales); para publicar ya necesita sus documentos verificados.
 * - **Cuánto:** el importe del motor de reglas (100 € por defecto), como importe exento para una campaña con presupuesto. Nunca es dinero.
 * - **Sin premio** (se anota el motivo y no se vuelve a decidir): programa apagado; la que recomendó cerrada, yéndose o suspendida (con una deuda vencida, sí);
 *   colegio con ánimo de lucro (no publica campañas con presupuesto); alguna persona firma en las dos entidades (su cuenta o su email); el mismo NIF; la
 *   recomendada ya había recomendado antes a la que la recomienda (solo premia la primera); o ya tiene las recomendaciones premiadas de su curso.
 * - **Plazo:** el de las demás partes (`exemptionValidityMonths`) desde el día en que se concede, y nunca más allá del final del curso: al empezar el curso nuevo se
 *   cierra con el resto (decisión del promotor del 2026-12-17).
 */

export type ReferralRewardReason =
  | 'PROGRAM_OFF'
  | 'YEAR_CAP'
  | 'REFERRER_SUSPENDED'
  | 'REFERRER_LEAVING'
  | 'REFERRER_CLOSED'
  | 'FOR_PROFIT_SCHOOL'
  | 'SAME_PEOPLE'
  | 'SAME_NIF'
  | 'RECIPROCAL';

/** Límites que admite la consola para el programa (los mismos que vigila la base). */
export const REFERRAL_EXEMPT_MIN_CENTS = 100;
export const REFERRAL_EXEMPT_MAX_CENTS = 1_000_000;
export const REFERRAL_REWARDS_PER_YEAR_MIN = 1;
export const REFERRAL_REWARDS_PER_YEAR_MAX = 100;
/** Valores de lanzamiento (decisiones del promotor del 2026-12-17). */
export const REFERRAL_EXEMPT_DEFAULT_CENTS = 10_000;
export const REFERRAL_REWARDS_PER_YEAR_DEFAULT = 3;

export interface ReferralRewardFacts {
  programActive: boolean;
  /** Recomendaciones ya premiadas (sin las anuladas) de la entidad que recomendó en su curso. */
  rewardedThisCourse: number;
  rewardsPerYear: number;
  referrerClosed: boolean;
  referrerLeaving: boolean;
  referrerSuspended: boolean;
  referrerForProfitSchool: boolean;
  /** Alguna persona firma (Dirección o segunda firma) en las dos entidades: la misma cuenta o el mismo email. */
  sharedSigner: boolean;
  sameNif: boolean;
  /** La recomendada recomendó antes a la que ahora la recomienda. */
  reciprocalEarlier: boolean;
}

export type ReferralRewardDecision = { grant: true } | { grant: false; reason: ReferralRewardReason };

/** Si se premia la recomendación y, si no, el motivo (el primero que aplica, en el orden en que se lee mejor en la consola). */
export function referralRewardDecision(facts: ReferralRewardFacts): ReferralRewardDecision {
  const checks: Array<[boolean, ReferralRewardReason]> = [
    [!facts.programActive, 'PROGRAM_OFF'],
    [facts.referrerClosed, 'REFERRER_CLOSED'],
    [facts.referrerLeaving, 'REFERRER_LEAVING'],
    [facts.referrerSuspended, 'REFERRER_SUSPENDED'],
    [facts.referrerForProfitSchool, 'FOR_PROFIT_SCHOOL'],
    [facts.sharedSigner, 'SAME_PEOPLE'],
    [facts.sameNif, 'SAME_NIF'],
    [facts.reciprocalEarlier, 'RECIPROCAL'],
    [facts.rewardedThisCourse >= facts.rewardsPerYear, 'YEAR_CAP']
  ];
  const failed = checks.find(([applies]) => applies);
  return failed ? { grant: false, reason: failed[1] } : { grant: true };
}

/** El NIF para compararlo: en mayúsculas y sin espacios, guiones ni puntos. Vacío si no hay. */
export function normalizeNif(nif: string | null | undefined): string {
  return (nif ?? '').toUpperCase().replace(/[^0-9A-Z]/g, '');
}

/** `true` si dos entidades tienen el mismo NIF (las dos con uno). */
export function sameNif(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = normalizeNif(a);
  return left !== '' && left === normalizeNif(b);
}

/** `true` si alguna persona firma en las dos entidades: la misma cuenta o el mismo email (ya canónico). */
export function sharesSigner(a: ReadonlyArray<{ userId: string; canonicalEmail: string | null }>, b: ReadonlyArray<{ userId: string; canonicalEmail: string | null }>): boolean {
  const ids = new Set(a.map((signer) => signer.userId));
  const emails = new Set(a.map((signer) => signer.canonicalEmail).filter((email): email is string => Boolean(email)));
  return b.some((signer) => ids.has(signer.userId) || (signer.canonicalEmail !== null && emails.has(signer.canonicalEmail)));
}

/**
 * Primer instante del curso siguiente a `period` (`AAAA-AAAA`) en que la exención ya no vale: las 00:00 de España del 22 de agosto, un poco antes del corte de cupos
 * (00:00 UTC). Así su último día es el 21 de agosto, entero, y la renovación del curso nunca cierra una parte que aún diría que vale.
 */
export function courseEndsAt(period: string): Date {
  const match = /^(\d{4})-(\d{4})$/.exec(period);
  if (!match) throw new RangeError(`Curso no válido: ${period}`);
  const day = `${match[2]}-${String(ACADEMIC_YEAR_START.month).padStart(2, '0')}-${String(ACADEMIC_YEAR_START.day).padStart(2, '0')}`;
  const end = startOfDayInMadrid(day);
  if (!end) throw new RangeError(`Curso no válido: ${period}`);
  return end;
}

/**
 * Las dos horas del cambio de curso: el curso termina a las 00:00 de España del 22 de agosto (`courseEndsAt`), pero `academicYearFor` cambia a las 00:00 UTC. En ese
 * hueco una publicación ya es del curso nuevo y no se decide todavía (ni para conceder ni con el tope del curso que acaba): la tarea diaria la decide en el curso
 * nuevo (auditoría financiera del 5.25e, pasada final N.º 1).
 */
export function inCourseChangeGap(now: Date): boolean {
  return courseEndsAt(academicYearFor(now)).getTime() <= now.getTime();
}

/** Hasta cuándo vale una exención por recomendación concedida en `grantedAt` dentro del curso `period`: su plazo, o el final del curso si llega antes. */
export function referralExemptionExpiresAt(grantedAt: Date, period: string, months: number): Date {
  const byMonths = exemptionExpiresAt(grantedAt, months);
  const byCourse = courseEndsAt(period);
  return byMonths.getTime() <= byCourse.getTime() ? byMonths : byCourse;
}

/**
 * Lo que manda la consola sobre una exención concedida y sin usar: cambiar su importe (dentro de los límites del programa y distinto del que tiene) o anularla, siempre
 * con una explicación que recibe la entidad (sin datos personales ni enlaces, como las demás de la consola).
 */
export const referralExemptionDecisionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('CHANGE'), cents: z.number().int().min(REFERRAL_EXEMPT_MIN_CENTS).max(REFERRAL_EXEMPT_MAX_CENTS), explanation: explanationSchema }).strict(),
  z.object({ action: z.literal('CANCEL'), explanation: explanationSchema }).strict()
]);
export type ReferralExemptionDecision = z.infer<typeof referralExemptionDecisionSchema>;

/** Una exención concedida sigue sin usar: no ha caducado ni se ha cerrado y no la tiene reservada ninguna campaña. Solo entonces la consola la cambia o la anula. */
export function referralLotUnused(lot: { grantedCents: number; remainingCents: number; expiredAt: Date | null; expiresAt: Date }, now: Date): boolean {
  return lot.expiredAt === null && lot.remainingCents === lot.grantedCents && now.getTime() < lot.expiresAt.getTime();
}

export type ReferralRewardUsage = 'AVAILABLE' | 'PARTIAL' | 'USED' | 'EXPIRED';

/**
 * En qué quedó una exención por recomendación concedida, para el panel de la entidad (como `rewardOf` de la consola): entera, con una parte usada, ya usada o
 * caducada. Una parte que pasó su fecha sin cerrarse con algo por usar cuenta ya como caducada; la que se usó entera sigue siendo «usada».
 */
export function referralRewardUsage(
  lot: { grantedCents: number; remainingCents: number; expiredCents: number; expiredAt: Date | null; expiresAt: Date },
  now: Date
): { leftCents: number; usage: ReferralRewardUsage } {
  const lapsed = lot.expiredAt === null && lot.remainingCents > 0 && now.getTime() >= lot.expiresAt.getTime();
  const leftCents = lapsed ? 0 : lot.remainingCents;
  if (leftCents === lot.grantedCents) return { leftCents, usage: 'AVAILABLE' };
  if (leftCents > 0) return { leftCents, usage: 'PARTIAL' };
  return { leftCents: 0, usage: lapsed || lot.expiredCents > 0 ? 'EXPIRED' : 'USED' };
}
