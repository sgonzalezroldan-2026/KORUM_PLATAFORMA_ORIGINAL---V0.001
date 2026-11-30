import { z } from 'zod';
import { EXEMPT_PAYEE_MAX, endOfDayInMadrid, madridIsoDate, plainText, type ExemptPurposeDraft, type ExemptPurposeType, type StudioDraft } from './studio-draft';

export { EXEMPT_PURPOSE_TYPES, exemptPurposeSchema, type ExemptPurposeDraft, type ExemptPurposeType } from './studio-draft';

/**
 * Revisión de las campañas de categoría al 0 % por el Super-Admin (Sprint 5.18a3, decisiones 138 a 143). Funciones puras, que usan igual el Estudio (para
 * avisar en vivo) y el servidor (que nunca se fía del navegador).
 *
 * - **Qué se revisa (decisión 138):** una campaña con presupuesto que se calcula al 0 % por su categoría (el candado de palabras no saltó). Al publicarla
 *   queda en revisión, sin cobrar y fuera del portal, hasta `EXEMPT_REVIEW_DAYS`; sin respuesta, se publica sola. Entradas y vales no: su exención es por diseño.
 * - **Qué se declara (decisión 140):** el destino del dinero de una lista cerrada, a quién se pagará y, en las actividades con fecha, cuándo es; quien firma se
 *   compromete a destinarlo solo a eso. Un justificante (presupuesto, reserva o carta de la ONG) es opcional: las que lo traen se revisan primero.
 * - **Plazo para recaudar:** como la revisión puede tardar los 5 días, la campaña debe cerrar al menos `EXEMPT_MIN_OPEN_DAYS` después de ese plazo.
 * - **Rechazo (decisión 139):** con un motivo de la lista cerrada y un texto que lo explica, que llega a quienes firman.
 */

/** Días que espera una campaña al 0 % la decisión del Super-Admin (decisión 138). */
export const EXEMPT_REVIEW_DAYS = 5;
/** Días que, como mínimo, le quedan para recaudar tras el plazo de la revisión. */
export const EXEMPT_MIN_OPEN_DAYS = 7;

const DAY_MS = 86_400_000;

/** Destinos que son una actividad con fecha: la fecha es obligatoria. En becas, donaciones y otras causas es opcional. */
export const DATED_PURPOSES: ReadonlySet<ExemptPurposeType> = new Set(['TRIP_OR_CAMP', 'STUDY_TRIP', 'COMMUNITY_EVENT']);

export const EXEMPT_REJECT_REASONS = ['NOT_IN_CATEGORY', 'UNCLEAR_PURPOSE', 'AMOUNT_MISMATCH', 'IDENTIFIES_PERSON', 'CONTENT_NOT_ALLOWED', 'OTHER'] as const;
export type ExemptRejectReason = (typeof EXEMPT_REJECT_REASONS)[number];

export const EXEMPT_LIMITS = { payeeMin: 2, payeeMax: EXEMPT_PAYEE_MAX, noteMin: 10, noteMax: 1000, activityMaxDays: 730 } as const;

export const EMPTY_EXEMPT_PURPOSE: ExemptPurposeDraft = { type: null, payeeName: '', activityOn: null };

/** Decisión del Super-Admin: aprobar (con una nota opcional) o rechazar con un motivo de la lista y su explicación. */
export const exemptDecisionSchema = z.discriminatedUnion('decision', [
  z.object({ decision: z.literal('APPROVE'), note: plainText(EXEMPT_LIMITS.noteMax).optional() }).strict(),
  z
    .object({
      decision: z.literal('REJECT'),
      reason: z.enum(EXEMPT_REJECT_REASONS),
      note: plainText(EXEMPT_LIMITS.noteMax).refine((note) => note.length >= EXEMPT_LIMITS.noteMin, { message: 'NOTE_TOO_SHORT' })
    })
    .strict()
]);
export type ExemptDecision = z.infer<typeof exemptDecisionSchema>;

/** Lo que el Estudio sabe de la campaña para decidir si su publicación pasa por la revisión. */
export interface ExemptBoardFacts {
  kind: 'BUDGET' | 'TICKETING' | 'VOUCHER';
  categoryExempt?: boolean;
  goalCents: number;
}

/** ¿Pasa por la revisión? Solo una campaña con presupuesto que se calcula al 0 % por su categoría (el candado no saltó) y con meta. */
export function needsExemptReview(draft: Pick<StudioDraft, 'format'>, board: ExemptBoardFacts): boolean {
  return draft.format === 'BUDGET' && board.kind === 'BUDGET' && board.categoryExempt === true && board.goalCents > 0;
}

/**
 * Hora (UTC) de la pasada diaria de `CAMPAIGN_EXPIRY` (`JOB_SPECS.CAMPAIGN_EXPIRY.cron`, `0 5 * * *`; una prueba unitaria vigila que coincidan), que publica sola
 * cada revisión vencida.
 */
export const EXEMPT_REVIEW_PUBLISH_HOUR_UTC = 5;

/**
 * Fin del plazo de la revisión: la última pasada de la tarea diaria que cae dentro de los 5 días desde el envío (auditoría antifraude del 5.18a3, H3). Así se
 * cumple «en un máximo de 5 días»: la campaña se publica sola el día que se anuncia, y el Super-Admin decide hasta ese momento, nunca después. Entre 4 y 5 días.
 */
export function reviewDeadlineFrom(submittedAt: Date): Date {
  const limit = submittedAt.getTime() + EXEMPT_REVIEW_DAYS * DAY_MS;
  const day = new Date(limit);
  const slot = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), EXEMPT_REVIEW_PUBLISH_HOUR_UTC);
  return new Date(slot <= limit ? slot : slot - DAY_MS);
}

/** Primer día de cierre que admite una campaña al 0 % enviada hoy: el plazo de la revisión más los días mínimos para recaudar (`AAAA-MM-DD`, hora de España). */
export const earliestCloseOnForReview = (now: Date): string => madridIsoDate(new Date(now.getTime() + (EXEMPT_REVIEW_DAYS + EXEMPT_MIN_OPEN_DAYS) * DAY_MS));

export type ExemptPurposeBlocker = 'EXEMPT_PURPOSE_MISSING' | 'EXEMPT_PAYEE_MISSING' | 'EXEMPT_ACTIVITY_DATE_MISSING' | 'EXEMPT_ACTIVITY_DATE_INVALID' | 'CLOSING_TOO_SOON_FOR_REVIEW';

/**
 * Lo que falta para enviar una campaña al 0 % a revisión. La fecha de la actividad no puede ser anterior a hoy ni pasar de dos años; la campaña debe cerrar al
 * menos 12 días después de hoy (5 de revisión y 7 para recaudar).
 */
export function exemptPurposeBlockers(draft: Pick<StudioDraft, 'closesOn'>, purpose: ExemptPurposeDraft | null | undefined, now: Date): ExemptPurposeBlocker[] {
  const blockers: ExemptPurposeBlocker[] = [];
  const declared = purpose ?? EMPTY_EXEMPT_PURPOSE;
  if (declared.type === null) blockers.push('EXEMPT_PURPOSE_MISSING');
  if (declared.payeeName.trim().length < EXEMPT_LIMITS.payeeMin) blockers.push('EXEMPT_PAYEE_MISSING');
  if (declared.activityOn === null) {
    if (declared.type !== null && DATED_PURPOSES.has(declared.type)) blockers.push('EXEMPT_ACTIVITY_DATE_MISSING');
  } else if (!activityDateValid(declared.activityOn, now)) {
    blockers.push('EXEMPT_ACTIVITY_DATE_INVALID');
  }
  const closesAt = endOfDayInMadrid(draft.closesOn);
  if (closesAt && draft.closesOn < earliestCloseOnForReview(now)) blockers.push('CLOSING_TOO_SOON_FOR_REVIEW');
  return blockers;
}

/** La fecha de la actividad: un día real, desde hoy y como mucho dentro de dos años. */
export function activityDateValid(activityOn: string, now: Date): boolean {
  const day = endOfDayInMadrid(activityOn);
  if (!day || madridIsoDate(day) !== activityOn) return false;
  const today = madridIsoDate(now);
  const latest = madridIsoDate(new Date(now.getTime() + EXEMPT_LIMITS.activityMaxDays * DAY_MS));
  return activityOn >= today && activityOn <= latest;
}

/** El destino que se guarda: vacío fuera de una categoría al 0 %; dentro, lo escrito, sin espacios de más. */
export function storedExemptPurpose(purpose: ExemptPurposeDraft | null | undefined, reviewed: boolean): { exemptPurposeType: ExemptPurposeType | null; exemptPayeeName: string | null; exemptActivityOn: string | null } {
  if (!reviewed || !purpose) return { exemptPurposeType: null, exemptPayeeName: null, exemptActivityOn: null };
  const payee = purpose.payeeName.trim();
  return { exemptPurposeType: purpose.type, exemptPayeeName: payee === '' ? null : payee, exemptActivityOn: purpose.activityOn };
}

/** ¿Ha cambiado el texto público desde que se envió a revisión? Lo que la consola marca como «texto cambiado desde la revisión» (decisión 141). */
export function textChangedSinceReview(reviewed: { title: string; description: string; rewardText?: string | null }, current: { title: string; description: string; rewardText?: string | null }): boolean {
  const reward = (value: string | null | undefined) => (value ?? '').trim();
  return reviewed.title.trim() !== current.title.trim() || reviewed.description.trim() !== current.description.trim() || reward(reviewed.rewardText) !== reward(current.rewardText);
}

/** Días que le quedan a una revisión, redondeados hacia arriba (con 4 días y 2 horas, 5). `0`: vence hoy o ya venció. */
export const reviewDaysLeft = (deadlineAt: Date, now: Date): number => Math.max(0, Math.ceil((deadlineAt.getTime() - now.getTime()) / DAY_MS));

/** El destino declarado de una campaña al 0 % tal como se enseña a quien pide su liquidación y a quien la firma (Sprint 5.19): qué es y a quién se pagará. */
export interface DeclaredPurpose {
  purposeType: ExemptPurposeType;
  payeeName: string;
}

export function declaredPurposeOf(initiative: { exemptPurposeType: ExemptPurposeType | null; exemptPayeeName: string | null }): DeclaredPurpose | null {
  return initiative.exemptPurposeType && initiative.exemptPayeeName ? { purposeType: initiative.exemptPurposeType, payeeName: initiative.exemptPayeeName } : null;
}
