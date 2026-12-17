import { DOCUMENTS_LATE_HOURS } from '@/core/entity/reminder-rules';
import { madridIsoDate } from '@/core/studio/madrid-dates';
import { notifySuperadmins } from '@/core/jobs/notify';
import { inTransaction } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { countSupportWaiting } from '@/repositories/console.repository';
import { loadBiSnapshot } from './bi-snapshot';
import { loadSplitsToResolve } from './payout-review.service';
import { countPendingExemptReviews } from './exempt-review-tray';
import { loadPricingHealth } from './pricing-health-data';

/**
 * Resumen diario al Super-Admin (Sprint 5.25d, R-31; tarea `ADMIN_DAILY_SUMMARY`): «Todo en orden» o la lista de lo que pide acción, para abrir la consola
 * solo cuando hace falta. Solo recuentos: ningún nombre, email ni texto de nadie. Usa las mismas lecturas que la portada de la consola; de los avisos 💎 y 🚨
 * cuenta solo los de campañas en las que aún se puede actuar. Uno por persona y día.
 */

export interface DailySummary {
  criticalAlerts: number;
  pricingCritical: number;
  splitsToResolve: number;
  documentsLate: number;
  supportWaiting: number;
  exemptReviews: number;
  exemptReviewsDueSoon: number;
  boost: number;
  negative: number;
}

export const summaryIsClear = (summary: DailySummary): boolean =>
  summary.criticalAlerts + summary.pricingCritical + summary.splitsToResolve + summary.documentsLate + summary.supportWaiting + summary.exemptReviews + summary.boost + summary.negative === 0;

export async function loadDailySummary(db: KorumPrismaClient, now: Date): Promise<DailySummary> {
  const [criticalAlerts, splits, documentsLate, supportWaiting, exemptReviews, business, pricing] = await Promise.all([
    db.opsAlert.count({ where: { status: 'OPEN', severity: 'CRITICAL' } }),
    loadSplitsToResolve(db),
    db.organization.count({ where: { archivedAt: null, kybStatus: 'SUBMITTED', kybSubmittedAt: { lt: new Date(now.getTime() - DOCUMENTS_LATE_HOURS * 3_600_000) } } }),
    countSupportWaiting(db),
    countPendingExemptReviews(db, now),
    loadBiSnapshot(db, {}),
    loadPricingHealth(db)
  ]);
  return {
    criticalAlerts,
    pricingCritical: pricing.openCritical,
    splitsToResolve: splits.length,
    documentsLate,
    supportWaiting,
    exemptReviews: exemptReviews.pending,
    exemptReviewsDueSoon: exemptReviews.dueSoon,
    // Solo lo que todavía se puede hacer: un Auto-Impulso ya armado está hecho, y el 🚨 de una campaña cerrada no se corrige ya (no puede salir cada mañana).
    boost: business.initiatives.filter((row) => row.isProfitableSelfBoost && !row.selfBoostArmed).length,
    negative: business.initiatives.filter((row) => row.isNegativeReturnAlert && row.status === 'FUNDRAISING').length
  };
}

/** Deja el resumen de hoy en la bandeja, uno por Super-Admin, y devuelve los mensajes para enviarlos al momento. */
export async function queueDailySummary(db: KorumPrismaClient, now: Date): Promise<{ summary: DailySummary; messageIds: number[] }> {
  const summary = await loadDailySummary(db, now);
  const day = madridIsoDate(now);
  const messageIds = await inTransaction(db, (tx) => notifySuperadmins(tx, 'admin.dailySummary', day, { ...summary, day }));
  return { summary, messageIds };
}
