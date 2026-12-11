import { chargebackFeeLines } from '@/core/finance/chargeback-review-rules';
import type { PostJournalInput } from '@/core/finance/ledger-accounts';
import { postJournal } from '@/core/finance/ledger.service';
import { bpsOf } from '@/core/finance/money';
import { gatewayFeeLines } from '@/core/finance/payment-journals';
import type { EntityPaymentPurpose } from '@/generated/prisma/enums';
import type { Db } from '@/lib/db';
import { loadGatewayRates } from '@/repositories/gateway-rates.repository';
import { loadChargebackFee } from '@/services/admin/chargeback-delivery';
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

/** Lo común de los asientos de un pago: de qué entidad, su pedido, cuándo y quién lo provoca. */
type PanelJournalScope = Pick<PostJournalInput, 'organizationId' | 'paycometReference' | 'occurredAt' | 'createdById'>;

/**
 * La comisión de PAYCOMET del cobro, que asume KORUM (decisión 188), con el coste propio de la entidad si lo tiene. Se asienta si no es 0 y se devuelve, para
 * la auditoría del cobro.
 */
export async function postPanelGatewayFeeInTx(tx: Db, payment: { organizationId: string; paycometOrder: string; amountCents: number }, scope: PanelJournalScope, description: string): Promise<number> {
  const gateway = await loadGatewayRates(tx, payment.organizationId);
  const gatewayFeeCents = bpsOf(payment.amountCents, gateway.pctBps) + gateway.fixedCents;
  if (gatewayFeeCents > 0) {
    await postJournal(tx, { ...scope, idempotencyKey: `payment:gateway:${payment.paycometOrder}`, kind: 'GATEWAY_FEE', description, lines: gatewayFeeLines(payment.organizationId, gatewayFeeCents) });
  }
  return gatewayFeeCents;
}

/** La tasa de PAYCOMET por el contracargo del pago, que asume KORUM: se asienta si no es 0 y se devuelve, para la alerta y la auditoría. */
export async function postPanelChargebackFeeInTx(tx: Db, payment: { id: number; organizationId: string; paycometOrder: string }, scope: PanelJournalScope, keyTag: 'debt' | 'korum'): Promise<number> {
  const feeCents = await loadChargebackFee(tx);
  if (feeCents > 0) {
    await postJournal(tx, { ...scope, idempotencyKey: `payment:chargeback-fee:${keyTag}:${payment.id}`, kind: 'CHARGEBACK_FEE', description: `Tasa de PAYCOMET por el contracargo de ${payment.paycometOrder}`, lines: chargebackFeeLines(payment.organizationId, feeCents) });
  }
  return feeCents;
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
