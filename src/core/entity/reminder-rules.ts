import { paymentsOpen } from '@/core/checkout/payment-cutoff';
import { calendarDaysBetween } from '@/core/finance/entity-debt-rules';
import { TODAY_SOON_DAYS } from '@/core/panel/today-tasks';
import type { EntityReminderKind } from '@/generated/prisma/enums';

/**
 * Cuándo toca escribir a una entidad sin que ella haga nada (Sprint 5.25d, R-26; decisiones del promotor del 2026-12-16). Funciones puras: el servicio lee
 * las campañas y aquí se decide. Como mucho **un recordatorio por semana y entidad**, contada en días de calendario de España.
 */

export const REMINDER_GAP_DAYS = 7;
/** A mitad de plazo se avisa si la campaña lleva menos de este porcentaje de su meta (4000 = 40 %). */
export const MIDPOINT_MIN_BPS = 4000;
/** Ventana antes del cierre, la misma que «Hoy toca», para que el email y el panel no digan cosas distintas. */
export const CLOSING_REMINDER_DAYS = TODAY_SOON_DAYS;

/** Alta sin ninguna publicación: el primer aviso a los 7 días y el segundo a los 21. La ventana evita escribir a quien se dio de alta hace meses. */
export const NO_CAMPAIGN_WINDOWS = [
  { kind: 'NO_CAMPAIGN_FIRST', fromDay: 7, toDay: 13 },
  { kind: 'NO_CAMPAIGN_SECOND', fromDay: 21, toDay: 27 }
] as const;

export type CampaignReminderKind = Extract<EntityReminderKind, 'CAMPAIGN_CLOSING' | 'CAMPAIGN_MIDPOINT'>;
export type NoCampaignReminderKind = Extract<EntityReminderKind, 'NO_CAMPAIGN_FIRST' | 'NO_CAMPAIGN_SECOND'>;

export interface CampaignPace {
  publishedAt: Date;
  closesAt: Date;
  raisedCents: number;
  goalCents: number;
}

/** El recordatorio que le toca hoy a una campaña que recauda, o `null`. */
export function campaignReminderStage(campaign: CampaignPace, now: Date): CampaignReminderKind | null {
  const { publishedAt, closesAt, raisedCents, goalCents } = campaign;
  if (goalCents <= 0 || raisedCents >= goalCents || !paymentsOpen(closesAt, now)) return null;
  const daysLeft = calendarDaysBetween(now, closesAt);
  // El último día ya no da tiempo a nada: el aviso llegaría tarde.
  if (daysLeft <= CLOSING_REMINDER_DAYS) return daysLeft >= 1 ? 'CAMPAIGN_CLOSING' : null;
  const halfway = publishedAt.getTime() + (closesAt.getTime() - publishedAt.getTime()) / 2;
  return now.getTime() >= halfway && raisedCents * 10_000 < goalCents * MIDPOINT_MIN_BPS ? 'CAMPAIGN_MIDPOINT' : null;
}

/** El aviso de «sin primera campaña» que corresponde hoy según los días desde el alta, o `null`. */
export function noCampaignStage(createdAt: Date, now: Date): NoCampaignReminderKind | null {
  const days = calendarDaysBetween(createdAt, now);
  return NO_CAMPAIGN_WINDOWS.find((window) => days >= window.fromDay && days <= window.toDay)?.kind ?? null;
}

/** ¿Ha pasado ya una semana desde el último recordatorio de la entidad? */
export function weeklyGapPassed(lastSentAt: Date | null, now: Date): boolean {
  return lastSentAt === null || calendarDaysBetween(lastSentAt, now) >= REMINDER_GAP_DAYS;
}

const URGENCY: Record<CampaignReminderKind, number> = { CAMPAIGN_CLOSING: 0, CAMPAIGN_MIDPOINT: 1 };

/** Varias campañas flojas van en un solo email: primero la que antes se cierra. */
export function sortByUrgency<T extends { kind: CampaignReminderKind; closesAt: Date; initiativeId: number }>(campaigns: readonly T[]): T[] {
  return [...campaigns].sort((a, b) => URGENCY[a.kind] - URGENCY[b.kind] || a.closesAt.getTime() - b.closesAt.getTime() || a.initiativeId - b.initiativeId);
}

/** Una campaña recibe cada recordatorio una sola vez. */
export const campaignDedupeKey = (initiativeId: number, kind: CampaignReminderKind): string => `campaign:${initiativeId}:${kind}`;
export const organizationDedupeKey = (organizationId: string, kind: NoCampaignReminderKind): string => `org:${organizationId}:${kind}`;
export const courseStartDedupeKey = (organizationId: string, period: string): string => `course:${organizationId}:${period}`;

/** A partir de cuántas horas esperando son «tarde» los documentos por revisar, en la consola y en el resumen diario (R-31). */
export const DOCUMENTS_LATE_HOURS = 48;
/** Los documentos enviados antes de este momento llevan esperando más de `DOCUMENTS_LATE_HOURS`. */
export const documentsLateBefore = (now: Date): Date => new Date(now.getTime() - DOCUMENTS_LATE_HOURS * 3_600_000);
