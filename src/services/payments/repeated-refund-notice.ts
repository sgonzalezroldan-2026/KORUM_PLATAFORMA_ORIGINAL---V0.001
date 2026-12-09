import { raiseAlert } from '@/core/jobs/ops-alerts';
import type { Db } from '@/lib/db';
import { NOTICE_PROVIDER } from './held-refund-state';
import { TRANSACTION_REFUND } from './paycomet-notification';
import type { PaymentNotification } from './payment-provider';

/**
 * Avisos de devolución repetidos (Sprint 5.20c3c, N67). PAYCOMET repite un aviso con los mismos campos firmados (el mismo identificador: `WebhookEvent` lo da por
 * repetido y no hace nada). Un **segundo** aviso de devolución con otro identificador (otra fecha del banco) y por el mismo importe de un pedido cuya devolución
 * ya se asentó por otro aviso no se da por bueno en silencio: puede ser una segunda devolución real, y el dinero habría salido dos veces sin verse en la consola.
 * No se asienta nada: se abre la alerta crítica `REFUND_NOTICE_REPEATED` para que el Super-Admin lo compruebe en PAYCOMET y la cierre con una nota.
 *
 * El primer aviso de una devolución que ya asentó la respuesta de PAYCOMET a la petición sigue siendo el de siempre (no hay otro aviso antes) y no avisa. Quien
 * llama ya tiene bloqueada la fila del cobro o del pago de deuda: dos avisos del mismo pedido que llegan a la vez se ven uno al otro.
 *
 * **Suposición** (consultas a PAYCOMET): un aviso que PAYCOMET vuelve a enviar lleva los mismos campos firmados, y dos devoluciones distintas, una fecha distinta.
 * Bloquea el paso a cobros reales hasta que PAYCOMET lo confirme.
 */

const EARLIER_NOTICES_MAX = 50;

/** La alerta de un aviso marcado como repetido. */
export const repeatedRefundNoticeKey = (eventId: number): string => `REFUND_NOTICE_REPEATED:${eventId}`;

const objectOf = (value: unknown): Record<string, unknown> => (value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

/**
 * Si otro aviso de devolución confirmada del mismo pedido y por el mismo importe ya se procesó (o se revisó a mano). No cuenta el que solo se marcó como
 * repetido (`repeatedRefundAt`): no asentó nada, así que deshacer la revisión del primero (decisión 228) lo vuelve a asentar.
 */
export async function isRepeatedRefundNoticeInTx(tx: Db, notification: PaymentNotification): Promise<boolean> {
  if (notification.kind !== 'REFUND_COMPLETED') return false;
  const earlier = await tx.webhookEvent.findMany({
    where: { provider: NOTICE_PROVIDER, paycometOrder: notification.order, signatureValid: true, status: { in: ['PROCESSED', 'REVIEWED'] }, repeatedRefundAt: null, externalEventId: { not: notification.externalEventId } },
    orderBy: { id: 'asc' },
    take: EARLIER_NOTICES_MAX,
    select: { payloadJson: true }
  });
  return earlier.some((row) => {
    const payload = objectOf(row.payloadJson);
    return payload.TransactionType === TRANSACTION_REFUND && payload.Response === 'OK' && payload.Amount === notification.payload.Amount;
  });
}

/** Abre (o vuelve a abrir) la alerta del aviso repetido y lo deja en la auditoría. No mueve dinero. */
export async function flagRepeatedRefundNoticeInTx(tx: Db, notification: PaymentNotification, organizationId: string, now: Date = new Date()): Promise<void> {
  const event = await tx.webhookEvent.findUnique({ where: { provider_externalEventId: { provider: NOTICE_PROVIDER, externalEventId: notification.externalEventId } }, select: { id: true } });
  const target = event ? { targetType: 'WebhookEvent', targetId: String(event.id) } : {};
  if (event) await tx.webhookEvent.update({ where: { id: event.id }, data: { repeatedRefundAt: now } });
  await raiseAlert(
    tx,
    {
      type: 'REFUND_NOTICE_REPEATED',
      severity: 'CRITICAL',
      dedupeKey: event ? repeatedRefundNoticeKey(event.id) : `REFUND_NOTICE_REPEATED:${notification.externalEventId}`,
      organizationId,
      ...target,
      detail: { order: notification.order, amountCents: notification.amountCents, bankDate: notification.occurredAt?.toISOString() ?? null }
    },
    now
  );
  await tx.auditLog.create({
    data: { actorType: 'WEBHOOK', organizationId, action: 'payment.refund_notice_repeated', targetType: 'WebhookEvent', targetId: event ? String(event.id) : notification.externalEventId.slice(0, 80), metadataJson: { order: notification.order, amountCents: notification.amountCents } }
  });
}
