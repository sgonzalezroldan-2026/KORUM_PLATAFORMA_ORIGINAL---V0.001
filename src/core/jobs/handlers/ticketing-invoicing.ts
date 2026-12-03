import { releaseExpiredTicketHolds } from '@/core/ticketing/ticket-reservation.service';
import { submitPendingInvoices } from '@/services/invoicing/invoice.service';
import { retryPendingInvoices } from '@/services/invoicing/invoice-retry';
import type { JobHandler } from '../job-types';
import { raiseAlert, resolveAlertsNotIn } from '../ops-alerts';

/** Una factura en `SENT` más tiempo que esto tiene un envío de resultado desconocido, y detiene el envío de todas las siguientes. */
export const STUCK_INVOICE_AFTER_MS = 3_600_000;

/** `TICKET_HOLD_RELEASE`: las plazas reservadas cuyo pago no llegó vuelven al aforo visible aunque nadie más compre. */
export const ticketHoldReleaseHandler: JobHandler = async ({ db, now }) => {
  const released = await releaseExpiredTicketHolds(db, now);
  return { processed: released, hasMore: false };
};

/**
 * `INVOICE_SUBMIT`: primero emite las facturas que no pudieron salir con su asiento (Sprint 5.20b, `INVOICE_PENDING`); después envía en orden las `PENDING` a
 * Veri*factu. Una que lleve tiempo en `SENT` abre una alerta crítica: hasta que una persona la resuelva (`resolveUnknownInvoice`), las siguientes esperan.
 */
export const invoiceSubmitHandler: JobHandler = async ({ db, now, batchSize, deps, deadline }) => {
  const retried = await retryPendingInvoices(db, now, batchSize);
  // Si el reintento llenó su lote, puede que queden más esperando: la misma ejecución sigue mientras emita alguna.
  const moreToRetry = retried.issued + retried.stillPending >= batchSize;
  const stuck = await db.invoice.findMany({ where: { verifactuStatus: 'SENT', sentAt: { lt: new Date(now.getTime() - STUCK_INVOICE_AFTER_MS) } }, select: { id: true, organizationId: true, invoiceNumber: true, sentAt: true } });
  for (const invoice of stuck) {
    await raiseAlert(db, { type: 'INVOICE_STUCK', severity: 'CRITICAL', dedupeKey: `INVOICE_STUCK:${invoice.id}`, organizationId: invoice.organizationId, targetType: 'Invoice', targetId: String(invoice.id), detail: { invoiceNumber: invoice.invoiceNumber, sentAt: invoice.sentAt?.toISOString() ?? null } }, now);
  }
  await resolveAlertsNotIn(db, 'INVOICE_STUCK', stuck.map((invoice) => `INVOICE_STUCK:${invoice.id}`), now);
  const pending = await db.invoice.count({ where: { verifactuStatus: 'PENDING' } });
  if (pending === 0) return { processed: retried.issued, hasMore: moreToRetry, detail: { stuck: stuck.length, stopped: 0, ...retried } };
  const { submitted, stoppedAt } = await submitPendingInvoices(db, deps.invoicingProvider(), { limit: batchSize, now, deadline });
  return { processed: submitted + retried.issued, hasMore: (stoppedAt === null && pending > batchSize) || moreToRetry, detail: { stuck: stuck.length, stopped: stoppedAt === null ? 0 : 1, ...retried } };
};
