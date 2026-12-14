import { IMAGE_ALERT_HOURS, imageRemovalSince, korumImageRemovalDeadline } from '@/core/support/support-text';
import { imageRemovalAskedBefore } from '@/core/support/support-thread-rules';
import type { Db } from '@/lib/db';
import { raiseAlert, resolveAlertsNotIn } from '../ops-alerts';

/** Cuántas peticiones se miran de una vez: con más, no se cierran las alertas de las que quedan fuera. */
const SCAN_LIMIT = 500;
/** La tarea es diaria (±59 min): si a la pasada siguiente KORUM ya llegaría tarde, esta es la última y la alerta es crítica. */
const NEXT_RUN_MS = 25 * 3_600_000;

/**
 * `L-008` (Sprint 5.24a): respaldo del email que KORUM recibe al momento. Una petición de retirar una imagen que sigue sin resolver a las `IMAGE_ALERT_HOURS` horas abre
 * una alerta en la consola, que es crítica en la última pasada antes de que KORUM tenga que haberla retirado. Se cierra sola cuando la consulta se resuelve. El detalle no lleva el texto ni el email
 * de la familia.
 */
export async function checkPendingImageRemovals(db: Db, now: Date): Promise<number> {
  const pending = await db.supportTicket.findMany({
    where: imageRemovalAskedBefore(IMAGE_ALERT_HOURS, now),
    orderBy: { createdAt: 'asc' },
    take: SCAN_LIMIT,
    select: { id: true, ticketCode: true, organizationId: true, createdAt: true, reopenedAt: true }
  });
  const keys = pending.map((ticket) => `image-removal:${ticket.id}`);
  for (const [index, ticket] of pending.entries()) {
    const since = imageRemovalSince(ticket);
    await raiseAlert(
      db,
      {
        type: 'IMAGE_REMOVAL_OVERDUE',
        severity: now.getTime() + NEXT_RUN_MS >= korumImageRemovalDeadline(since).getTime() ? 'CRITICAL' : 'WARNING',
        dedupeKey: keys[index]!,
        organizationId: ticket.organizationId,
        targetType: 'SupportTicket',
        targetId: String(ticket.id),
        detail: { ticketCode: ticket.ticketCode, requestedAt: since.toISOString() }
      },
      now
    );
  }
  if (pending.length < SCAN_LIMIT) await resolveAlertsNotIn(db, 'IMAGE_REMOVAL_OVERDUE', keys, now);
  return pending.length;
}
