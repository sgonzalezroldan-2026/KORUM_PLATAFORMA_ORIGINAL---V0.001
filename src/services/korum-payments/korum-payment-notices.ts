import type { EntityPaymentPurpose } from '@/generated/prisma/enums';
import type { Db } from '@/lib/db';
import { notifyEntity } from '@/services/debts/debt-notices';

/**
 * Avisos de los pagos a KORUM que no son una deuda (Sprint 5.20c4). Como los de las deudas, a **quienes firman** (la otra persona firmante se entera así) y al
 * **email general** de la entidad, una sola vez cada uno y en la transacción de quien lo pide. Sin datos de la tarjeta ni de quien pagó.
 */

export interface KorumPaymentNoticeInput {
  id: number;
  organizationId: string;
  paycometOrder: string;
  purpose: Exclude<EntityPaymentPurpose, 'DEBT'>;
  method: 'CARD' | 'BIZUM';
  amountCents: number;
  appliedCents: number;
  excessCents: number;
  service: { id: number; concept: string; baseCents: number; vatCents: number } | null;
  /** Si la factura salió ya: si no, el justificante lo dice y la factura llega después. */
  invoiceIssued: boolean;
}

/** Justificante del pago: una aportación voluntaria (sin IVA ni factura, decisión 232) o un servicio (con su factura, decisión 233). Si no se pudo aplicar, se devuelve. */
export async function queueKorumPaymentNotice(tx: Db, payment: KorumPaymentNoticeInput): Promise<void> {
  await notifyEntity(tx, payment.organizationId, 'korum.paymentReceived', `korum-payment:${payment.id}`, {
    paymentId: payment.id,
    order: payment.paycometOrder,
    purpose: payment.purpose,
    method: payment.method,
    amountCents: payment.amountCents,
    appliedCents: payment.appliedCents,
    excessCents: payment.excessCents,
    ...(payment.service ? { serviceId: payment.service.id, concept: payment.service.concept, baseCents: payment.service.baseCents, vatCents: payment.service.vatCents } : {}),
    ...(payment.purpose === 'SERVICE' && payment.appliedCents > 0 ? { invoiceIssued: payment.invoiceIssued } : {})
  });
}

/** El banco de la entidad devolvió el pago: una aportación ya no cuenta; un servicio vuelve a quedar pendiente de pago y su factura se anula. */
export async function queueKorumPaymentChargebackNotice(
  tx: Db,
  payment: { id: number; organizationId: string; paycometOrder: string; purpose: Exclude<EntityPaymentPurpose, 'DEBT'>; amountCents: number; paidAt: Date; service: { id: number; concept: string; totalCents: number } | null; serviceReopened: boolean; applied: boolean; invoice: 'NONE' | 'ISSUED' | 'RECTIFIED' | 'PENDING' | 'OUTSIDE' }
): Promise<void> {
  await notifyEntity(tx, payment.organizationId, 'korum.paymentChargedBack', `korum-payment:${payment.id}:chargeback`, {
    paymentId: payment.id,
    order: payment.paycometOrder,
    purpose: payment.purpose,
    amountCents: payment.amountCents,
    paidAt: payment.paidAt.toISOString(),
    applied: payment.applied,
    ...(payment.service ? { serviceId: payment.service.id, concept: payment.service.concept, totalCents: payment.service.totalCents, serviceReopened: payment.serviceReopened, invoice: payment.invoice === 'RECTIFIED' || payment.invoice === 'PENDING' || payment.invoice === 'OUTSIDE' ? payment.invoice : 'NONE' } : {})
  });
}

/** KORUM pide un servicio a la entidad (decisión 233): concepto, base, IVA encima y total, y que se paga desde Liquidaciones cuando quiera. No es una deuda. */
export async function queueServiceRequestedNotice(tx: Db, request: { id: number; organizationId: string; concept: string; baseCents: number; vatCents: number; totalCents: number }): Promise<void> {
  await notifyEntity(tx, request.organizationId, 'korum.serviceRequested', `korum-service:${request.id}`, {
    serviceId: request.id,
    concept: request.concept,
    baseCents: request.baseCents,
    vatCents: request.vatCents,
    totalCents: request.totalCents
  });
}

/** KORUM retira un servicio que estaba pendiente de pago, con su explicación: ya no se puede pagar. */
export async function queueServiceWithdrawnNotice(tx: Db, request: { id: number; organizationId: string; concept: string; totalCents: number }, explanation: string): Promise<void> {
  await notifyEntity(tx, request.organizationId, 'korum.serviceWithdrawn', `korum-service:${request.id}:withdrawn`, {
    serviceId: request.id,
    concept: request.concept,
    totalCents: request.totalCents,
    explanation
  });
}
