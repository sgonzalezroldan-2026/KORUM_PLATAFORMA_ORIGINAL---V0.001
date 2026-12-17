import { queueDailySummary, summaryIsClear } from '@/services/admin/daily-summary';
import { dispatchOutbox } from '@/services/email/outbox-processor';
import { runEntityReminders } from '@/services/notifications/entity-reminders';
import type { KorumPrismaClient } from '@/lib/prisma';
import type { JobContext, JobHandler } from '../job-types';

/** Lo que se escribe aquí no puede esperar a la bandeja del día siguiente: sale al momento (y la tarea de la bandeja recoge lo que falle). */
async function sendNow(context: JobContext, ids: number[]): Promise<void> {
  if (ids.length === 0) return;
  await dispatchOutbox(context.db, context.deps.outbox, { ids, limit: ids.length, ...(context.deadline === undefined ? {} : { deadline: context.deadline }) });
}

/** `ENTITY_REMINDERS` (Sprint 5.25d, R-26): recordatorios a las entidades, como mucho uno por semana cada una. */
export const entityRemindersHandler: JobHandler = async (context) => {
  const { db, now, deadline } = context;
  const result = await runEntityReminders(db, now, deadline);
  await sendNow(context, result.messageIds);
  return { processed: result.processed, hasMore: result.hasMore, detail: { notified: result.notified, messages: result.messageIds.length } };
};

/** `ADMIN_DAILY_SUMMARY` (Sprint 5.25d, R-31): el resumen de la mañana al Super-Admin, después de las demás tareas. */
export const adminDailySummaryHandler: JobHandler = async (context) => {
  const { summary, messageIds } = await queueDailySummary(context.db as KorumPrismaClient, context.now);
  await sendNow(context, messageIds);
  return { processed: messageIds.length, hasMore: false, detail: { clear: summaryIsClear(summary) ? 1 : 0, critical: summary.criticalAlerts } };
};
