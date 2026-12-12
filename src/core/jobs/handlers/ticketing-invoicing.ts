import { releaseExpiredTicketHolds } from '@/core/ticketing/ticket-reservation.service';
import { retryPendingInvoices } from '@/services/invoicing/invoice-retry';
import { flushVerifactuQueue } from '@/services/invoicing/verifactu/verifactu-queue';
import type { JobHandler } from '../job-types';
import { raiseAlert, resolveAlertsNotIn } from '../ops-alerts';

/** Una factura en `SENT` más tiempo que esto tiene un envío de resultado desconocido que ni la consulta a la AEAT ha aclarado: la resuelve una persona. */
export const STUCK_INVOICE_AFTER_MS = 3_600_000;
/** Como mucho tantas alertas de factura atascada a la vez (las más antiguas): las demás esperan a que se resuelvan estas. */
export const STUCK_ALERTS_MAX = 20;

/** `TICKET_HOLD_RELEASE`: las plazas reservadas cuyo pago no llegó vuelven al aforo visible aunque nadie más compre. */
export const ticketHoldReleaseHandler: JobHandler = async ({ db, now }) => {
  const released = await releaseExpiredTicketHolds(db, now);
  return { processed: released, hasMore: false };
};

/**
 * `INVOICE_SUBMIT`: primero emite las facturas que no pudieron salir con su asiento (Sprint 5.20b, `INVOICE_PENDING`); después vacía la cola de envío a la
 * AEAT (Sprint 5.23), que respeta el tiempo de espera de la AEAT y consulta lo que no se sabe si llegó. Es el respaldo: cada factura ya intenta salir al
 * emitirse. Una que lleve tiempo en `SENT` sin que la consulta lo aclare abre una alerta crítica para que una persona la resuelva (`resolveUnknownInvoice`).
 */
export const invoiceSubmitHandler: JobHandler = async ({ db, now, batchSize, deps, deadline }) => {
  const retried = await retryPendingInvoices(db, now, batchSize);
  // Si el reintento llenó su lote, puede que queden más esperando: la misma ejecución sigue mientras emita alguna.
  const moreToRetry = retried.issued + retried.stillPending >= batchSize;
  const waitingAnywhere = await db.invoice.count({ where: { verifactuStatus: { in: ['PENDING', 'SENT'] } } });
  const sender = waitingAnywhere === 0 ? null : await deps.invoicingProvider();
  // La cola es la del entorno de quien envía (el de `PAYCOMET_MODE`): lo que quedó en otro entorno no lo envía nadie (N134, paso de pruebas a real en el 6.1b).
  const waiting = sender ? await db.invoice.count({ where: { verifactuStatus: { in: ['PENDING', 'SENT'] }, verifactuEnvironment: sender.environment } }) : 0;
  // El reloj de la cola es el de la tarea (que fija su hora), y avanza con lo que tarde el envío.
  const startedAt = Date.now();
  const clock = () => new Date(now.getTime() + (Date.now() - startedAt));
  const flushed = !sender || waiting === 0 ? null : await flushVerifactuQueue(db, sender, { deadline, now: clock });
  // Después del envío y de sus consultas, que pueden aclarar alguna. Con la AEAT caída tras un envío sin respuesta pueden ser mil: alerta solo para las más antiguas,
  // y solo se cierran las de las facturas que ya no están atascadas (una lista recortada cerraría alertas vigentes).
  const sentBefore = new Date(now.getTime() - STUCK_INVOICE_AFTER_MS);
  const stuckIds = (await db.invoice.findMany({ where: { verifactuStatus: 'SENT', sentAt: { lt: sentBefore } }, orderBy: { id: 'asc' }, select: { id: true } })).map((row) => row.id);
  const stuck = await db.invoice.findMany({ where: { id: { in: stuckIds.slice(0, STUCK_ALERTS_MAX) } }, orderBy: { id: 'asc' }, select: { id: true, organizationId: true, invoiceNumber: true, sentAt: true } });
  const stuckTotal = stuckIds.length;
  for (const invoice of stuck) {
    await raiseAlert(db, { type: 'INVOICE_STUCK', severity: 'CRITICAL', dedupeKey: `INVOICE_STUCK:${invoice.id}`, organizationId: invoice.organizationId, targetType: 'Invoice', targetId: String(invoice.id), detail: { invoiceNumber: invoice.invoiceNumber, sentAt: invoice.sentAt?.toISOString() ?? null } }, now);
  }
  await resolveAlertsNotIn(db, 'INVOICE_STUCK', stuckIds.map((id) => `INVOICE_STUCK:${id}`), now);
  if (!flushed) return { processed: retried.issued, hasMore: moreToRetry, detail: { stuck: stuckTotal, sent: 0, ...retried } };
  return {
    processed: flushed.registered + flushed.rejected + retried.issued,
    hasMore: moreToRetry,
    detail: { stuck: stuckTotal, sent: flushed.registered + flushed.rejected, consulted: flushed.consulted, batches: flushed.batches, blocked: flushed.blocked === null ? 0 : 1, ...retried }
  };
};

