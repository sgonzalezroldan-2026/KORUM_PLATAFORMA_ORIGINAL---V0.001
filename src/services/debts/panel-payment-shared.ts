import type { EntityPaymentPurpose } from '@/generated/prisma/enums';
import type { Db } from '@/lib/db';
import type { PaymentNotification } from '@/services/payments/payment-provider';
import { PaymentReconciliationError } from '@/services/payments/payment-reversals';

/**
 * Lo común a todo pago desde el panel a KORUM (pedido `KE`): el de una deuda (Sprint 5.20c2) y el de una aportación voluntaria o un servicio pedido
 * (Sprint 5.20c4). Comparten tabla (`EntityDebtPayment`, con su `purpose`), la devolución de lo que sobra y el camino del contracargo; cambian el asiento, la
 * auditoría y la alerta, que la consola enseña por separado.
 */

/** Bloquea el pago (dos avisos del mismo pedido van uno detrás de otro) y lo devuelve; sin pago, el aviso no es de KORUM. */
export async function lockedPanelPayment(tx: Db, order: string, now: Date, what: string) {
  const { count } = await tx.entityDebtPayment.updateMany({ where: { paycometOrder: order }, data: { updatedAt: now } });
  if (count === 0) throw new PaymentReconciliationError(`${what} de un pago desde el panel desconocido: ${order}`);
  return tx.entityDebtPayment.findUniqueOrThrow({ where: { paycometOrder: order } });
}

export function assertSameCharge(payment: { paycometOrder: string; amountCents: number }, notification: PaymentNotification, what: string, expectedCents = payment.amountCents): void {
  if (notification.currency !== 'EUR') throw new PaymentReconciliationError(`${what} de ${payment.paycometOrder} en ${notification.currency}: KORUM solo opera en euros.`);
  if (notification.amountCents !== expectedCents) throw new PaymentReconciliationError(`${what} de ${payment.paycometOrder} por ${notification.amountCents} y se esperaban ${expectedCents}.`);
}

export type PanelPaymentEvent = 'completed' | 'failed' | 'excess_refunded' | 'excess_refunded_after_chargeback' | 'refund_rejected' | 'refund_unknown' | 'charged_back';

/** La acción de auditoría de un pago: la de una deuda (`entity_debt.payment_*`, como desde el Sprint 5.20c2) o la de un pago a KORUM (`korum_payment.*`). */
export const panelPaymentAction = (purpose: EntityPaymentPurpose, event: PanelPaymentEvent): string => (purpose === 'DEBT' ? `entity_debt.payment_${event}` : `korum_payment.${event}`);

/** La alerta del contracargo de un pago: la de un pago de deuda o la de un pago a KORUM, que la consola enseña con lo suyo. */
export function chargebackAlertOf(purpose: EntityPaymentPurpose, paymentId: number): { type: 'ENTITY_DEBT_PAYMENT_CHARGEBACK' | 'KORUM_PAYMENT_CHARGEBACK'; key: string } {
  const type = purpose === 'DEBT' ? 'ENTITY_DEBT_PAYMENT_CHARGEBACK' : 'KORUM_PAYMENT_CHARGEBACK';
  return { type, key: `${type}:${paymentId}` };
}

/** Lo que ya dice la alerta del contracargo de un pago, para añadirle lo nuevo sin perderlo. */
export async function chargebackAlertDetail(tx: Db, key: string): Promise<Record<string, unknown>> {
  const alert = await tx.opsAlert.findUnique({ where: { dedupeKey: key }, select: { detailJson: true } });
  const detail = alert?.detailJson;
  return detail !== null && typeof detail === 'object' && !Array.isArray(detail) ? { ...(detail as Record<string, unknown>) } : {};
}

/** Con lo que sobraba ya devuelto, ¿cuánto retira el banco y cuánto de esa devolución pierde KORUM? Mismo criterio en los dos caminos (pregunta 25 a PAYCOMET). */
export function chargebackSplit(payment: { amountCents: number; excessCents: number; excessRefundedAt: Date | null }, notifiedCents: number): { chargedBackCents: number; excessRefundedCents: number; lostRefundCents: number; excessPendingCents: number } {
  const excessRefundedCents = payment.excessRefundedAt !== null ? payment.excessCents : 0;
  // El banco puede retirar el pago entero (esa devolución la pierde KORUM) o solo lo que quedaba tras ella (no se pierde nada). Otro importe se revisa a mano.
  const netOfRefund = excessRefundedCents > 0 && notifiedCents === payment.amountCents - excessRefundedCents;
  return {
    chargedBackCents: netOfRefund ? payment.amountCents - excessRefundedCents : payment.amountCents,
    excessRefundedCents,
    lostRefundCents: netOfRefund ? 0 : excessRefundedCents,
    excessPendingCents: payment.excessCents - excessRefundedCents
  };
}
