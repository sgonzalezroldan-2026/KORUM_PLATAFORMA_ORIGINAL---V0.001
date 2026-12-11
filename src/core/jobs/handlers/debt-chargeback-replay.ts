import { inTransaction, QUEUED_TRANSACTION, type Db } from '@/lib/db';
import { NOTICE_PROVIDER } from '@/services/payments/held-refund-state';
import { notificationFromStoredPayload, TRANSACTION_CHARGEBACK } from '@/services/payments/paycomet-notification';
import { applyPaymentNotification } from '@/services/payments/payment-events.service';
import { safeErrorMessage } from '@/services/payments/payment-reversals';

/**
 * El contracargo de un pago de deuda que esperaba la devolución de lo que sobró (Sprint 5.20c3c, N67). Si el banco retira solo lo que quedaba del pago (lo pagado
 * menos lo que sobró) mientras esa devolución está pedida y aún sin asentar, el aviso no se puede asentar todavía y queda fallido. En cuanto la devolución se
 * asienta, esta pasada lo vuelve a procesar sola, como una nueva entrega de PAYCOMET: cada aviso en su transacción, reservándolo antes de bloquear el pago (el
 * mismo orden que la entrega del aviso, así que no se cruzan). Corre tras las devoluciones de `MASS_REFUND` y en la conciliación diaria, antes de buscar los avisos
 * atascados. Si vuelve a fallar, sigue fallido con su motivo y, pasado un día, abre su alerta como cualquier otro.
 */

const REPLAY_BATCH = 100;

const objectOf = (value: unknown): Record<string, unknown> => (value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

export async function replayWaitingDebtChargebacks(db: Db, now: Date): Promise<{ replayed: number; failed: number }> {
  let replayed = 0;
  let failed = 0;
  // Página a página por número de aviso, hasta el final: los avisos fallidos de otro tipo (o los contracargos que fallan siempre) no dejan fuera a uno nuevo.
  let afterId = 0;
  for (;;) {
    const events = await db.webhookEvent.findMany({
      where: { provider: NOTICE_PROVIDER, status: 'FAILED', signatureValid: true, paycometOrder: { startsWith: 'KE' }, id: { gt: afterId } },
      orderBy: { id: 'asc' },
      take: REPLAY_BATCH,
      select: { id: true, externalEventId: true, paycometOrder: true, payloadJson: true }
    });
    const last = events.at(-1);
    if (!last) break;
    afterId = last.id;
    const page = await replayPage(db, events, now);
    replayed += page.replayed;
    failed += page.failed;
    if (events.length < REPLAY_BATCH) break;
  }
  return { replayed, failed };
}

async function replayPage(
  db: Db,
  events: ReadonlyArray<{ id: number; externalEventId: string; paycometOrder: string | null; payloadJson: unknown }>,
  now: Date
): Promise<{ replayed: number; failed: number }> {
  const chargebacks = events.filter((event) => {
    const payload = objectOf(event.payloadJson);
    return payload.TransactionType === TRANSACTION_CHARGEBACK && payload.Response === 'OK';
  });
  if (chargebacks.length === 0) return { replayed: 0, failed: 0 };
  const payments = await db.entityDebtPayment.findMany({
    where: { paycometOrder: { in: chargebacks.flatMap((event) => event.paycometOrder ?? []) }, status: 'COMPLETED', excessRefundedAt: { not: null } },
    select: { paycometOrder: true, amountCents: true, excessCents: true }
  });
  const paymentOf = new Map(payments.map((payment) => [payment.paycometOrder, payment]));
  let replayed = 0;
  let failed = 0;
  for (const event of chargebacks) {
    const payment = event.paycometOrder ? paymentOf.get(event.paycometOrder) : undefined;
    const notification = notificationFromStoredPayload(event.externalEventId, event.payloadJson);
    // Solo el que esperaba esa devolución: lo que quedaba del pago tras devolver lo que sobró. Cualquier otro sigue su camino (y su alerta).
    if (!payment || !notification || notification.kind !== 'CHARGEBACK' || notification.amountCents !== payment.amountCents - payment.excessCents) continue;
    try {
      const done = await inTransaction(
        db,
        async (tx) => {
          const claim = await tx.webhookEvent.updateMany({ where: { id: event.id, status: 'FAILED' }, data: { status: 'PROCESSED', processedAt: now, errorMessage: null, attempts: { increment: 1 } } });
          if (claim.count === 0) return false;
          // Sin `invoicing`: solo llega aquí lo que quedaba de un pago tras devolver lo que sobró, y eso nunca factura (un pago de un servicio, que sí factura, o se
          // aplica entero o se devuelve entero). Si esto se reutiliza para otros avisos, hay que pasárselo (N110).
          await applyPaymentNotification(tx, notification, now);
          return true;
        },
        QUEUED_TRANSACTION
      );
      if (done) replayed += 1;
    } catch (error) {
      failed += 1;
      await db.webhookEvent.updateMany({ where: { id: event.id, status: 'FAILED' }, data: { errorMessage: safeErrorMessage(error), attempts: { increment: 1 } } });
    }
  }
  return { replayed, failed };
}
