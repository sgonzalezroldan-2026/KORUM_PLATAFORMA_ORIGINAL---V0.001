import { chargebackFeeLines } from '@/core/finance/chargeback-review-rules';
import { allocateKorumPayment, korumPaymentChargebackLines, korumPaymentLines, type ServiceAmounts } from '@/core/finance/korum-payment-rules';
import { postJournal } from '@/core/finance/ledger.service';
import { bpsOf } from '@/core/finance/money';
import { gatewayFeeLines } from '@/core/finance/payment-journals';
import { raiseAlert } from '@/core/jobs/ops-alerts';
import type { EntityDebtPayment } from '@/generated/prisma/client';
import type { Db } from '@/lib/db';
import { loadGatewayRates } from '@/repositories/gateway-rates.repository';
import { loadChargebackFee } from '@/services/admin/chargeback-delivery';
import { assertSameCharge, chargebackAlertOf, chargebackSplit, panelPaymentAction } from '@/services/debts/panel-payment-shared';
import { syncServiceInvoiceInTx } from '@/services/invoicing/korum-service-invoice';
import type { PaymentNotification } from '@/services/payments/payment-provider';
import { PaymentReconciliationError } from '@/services/payments/payment-reversals';
import type { InvoicingContext } from '@/services/payments/sponsor-fee-invoice';
import { queueKorumPaymentChargebackNotice, queueKorumPaymentNotice } from './korum-payment-notices';

/**
 * Lo que PAYCOMET avisa de una aportación voluntaria de la entidad a KORUM o del pago de un servicio pedido (Sprint 5.20c4, decisiones 232 a 234), dentro de la
 * transacción del webhook. Mismo pedido `KE` que un pago de deuda: `applyDebtPaymentNotification` lo trae aquí con el pago ya bloqueado. La devolución de lo que
 * sobra (y su contracargo posterior) sigue el camino de siempre (`settleDebtPaymentRefundInTx`, `MASS_REFUND`).
 *
 * - **Cobro:** se aplica entero si aún se puede (la entidad no está cerrada y, en un servicio, sigue pendiente y por su total); si no, todo se devuelve. La
 *   aportación va a `KORUM_REVENUE_ENTITY_SUPPORT` sin IVA; el servicio, su base a `KORUM_REVENUE_SERVICES` y su cuota a `TAX_PAYABLE_VAT`, con su factura
 *   completa. La comisión de PAYCOMET la asume KORUM. Justificante a quienes firman y al email general.
 * - **Contracargo:** KORUM deshace su ingreso (y, en un servicio, su cuota con la rectificativa `R1`); el servicio vuelve a quedar pendiente de pago (no es una
 *   deuda: no se descuenta ni bloquea nada); lo que sobraba sigue la regla de los pagos de deuda; la tasa la asume KORUM y la consola lo ve
 *   (`KORUM_PAYMENT_CHARGEBACK`).
 */

type KorumPurpose = 'VOLUNTARY' | 'SERVICE';

function purposeOf(payment: Pick<EntityDebtPayment, 'purpose' | 'paycometOrder'>): KorumPurpose {
  if (payment.purpose === 'DEBT') throw new PaymentReconciliationError(`El pago ${payment.paycometOrder} es de una deuda, no un pago a KORUM.`);
  return payment.purpose;
}

/** El servicio del pago, con su fila bloqueada (un cobro, una retirada y otro pago del mismo servicio van uno detrás de otro). Siempre después de la entidad. */
async function lockedService(tx: Db, payment: Pick<EntityDebtPayment, 'serviceRequestId' | 'organizationId' | 'paycometOrder'>, now: Date) {
  if (payment.serviceRequestId === null) throw new PaymentReconciliationError(`El pago de servicio ${payment.paycometOrder} no cita su servicio.`);
  await tx.korumServiceRequest.updateMany({ where: { id: payment.serviceRequestId }, data: { updatedAt: now } });
  return tx.korumServiceRequest.findUniqueOrThrow({ where: { id: payment.serviceRequestId }, select: { id: true, organizationId: true, concept: true, status: true, baseCents: true, vatCents: true, totalCents: true } });
}

export async function completeKorumPaymentInTx(tx: Db, payment: EntityDebtPayment, notification: PaymentNotification, occurredAt: Date, processedAt: Date, invoicing: InvoicingContext | undefined): Promise<void> {
  const purpose = purposeOf(payment);
  if (!notification.authCode) throw new PaymentReconciliationError(`Pago a KORUM ${payment.paycometOrder} confirmado sin código de autorización: no se podría devolver.`);
  assertSameCharge(payment, notification, 'Cobro');
  // La entidad antes que el servicio: el mismo orden que su cierre, que retira los servicios pendientes con la entidad ya bloqueada.
  await tx.organization.updateMany({ where: { id: payment.organizationId }, data: { updatedAt: processedAt } });
  const service = purpose === 'SERVICE' ? await lockedService(tx, payment, processedAt) : null;
  const organization = await tx.organization.findUniqueOrThrow({ where: { id: payment.organizationId }, select: { archivedAt: true } });
  const amounts: ServiceAmounts | undefined = service ? { baseCents: service.baseCents, vatCents: service.vatCents, totalCents: service.totalCents } : undefined;
  const payable = organization.archivedAt === null && (service === null || (service.status === 'OPEN' && service.organizationId === payment.organizationId));
  const allocation = allocateKorumPayment(purpose, payment.amountCents, payable, amounts);
  await tx.entityDebtPayment.update({
    where: { id: payment.id },
    data: { status: 'COMPLETED', paycometAuthCode: notification.authCode, appliedCents: allocation.appliedCents, excessCents: allocation.excessCents, completedAt: occurredAt, failedAt: null }
  });
  const scope = { organizationId: payment.organizationId, paycometReference: payment.paycometOrder, occurredAt, createdById: 'webhook' };
  await postJournal(tx, {
    ...scope,
    idempotencyKey: `korum-payment:payin:${payment.paycometOrder}`,
    kind: 'ENTITY_KORUM_PAYMENT',
    description: purpose === 'VOLUNTARY' ? `Aportación voluntaria de la entidad a KORUM ${payment.paycometOrder}` : `Pago del servicio de KORUM ${payment.paycometOrder}`,
    lines: korumPaymentLines(purpose, payment.organizationId, payment.amountCents, allocation)
  });
  // La base de datos solo deja marcarlo pagado con este pago ya cobrado por su total.
  if (service && allocation.appliedCents > 0) await tx.korumServiceRequest.update({ where: { id: service.id }, data: { status: 'PAID', paidAt: occurredAt } });
  // La comisión de PAYCOMET de este cobro la asume KORUM, como en los pagos de deuda (decisión 188).
  const gateway = await loadGatewayRates(tx, payment.organizationId);
  const gatewayFeeCents = bpsOf(payment.amountCents, gateway.pctBps) + gateway.fixedCents;
  if (gatewayFeeCents > 0) {
    await postJournal(tx, { ...scope, idempotencyKey: `payment:gateway:${payment.paycometOrder}`, kind: 'GATEWAY_FEE', description: `Comisión de Paycomet del pago a KORUM ${payment.paycometOrder}`, lines: gatewayFeeLines(payment.organizationId, gatewayFeeCents) });
  }
  const invoice = service && allocation.appliedCents > 0 ? await syncServiceInvoiceInTx(tx, payment.id, invoicing, processedAt) : 'NONE';
  if (organization.archivedAt === null) {
    await queueKorumPaymentNotice(tx, {
      id: payment.id,
      organizationId: payment.organizationId,
      paycometOrder: payment.paycometOrder,
      purpose,
      method: payment.paymentMethod === 'BIZUM' ? 'BIZUM' : 'CARD',
      amountCents: payment.amountCents,
      appliedCents: allocation.appliedCents,
      excessCents: allocation.excessCents,
      service: service ? { id: service.id, concept: service.concept, baseCents: service.baseCents, vatCents: service.vatCents } : null,
      invoiceIssued: invoice === 'ISSUED'
    });
  }
  await tx.auditLog.create({
    data: {
      actorType: 'WEBHOOK',
      organizationId: payment.organizationId,
      action: panelPaymentAction(purpose, 'completed'),
      targetType: 'EntityDebtPayment',
      targetId: String(payment.id),
      metadataJson: {
        purpose,
        amountCents: payment.amountCents,
        appliedCents: allocation.appliedCents,
        excessCents: allocation.excessCents,
        vatCents: allocation.vatCents,
        gatewayFeeCents,
        ...(service ? { serviceId: service.id, serviceStatus: service.status } : {}),
        entityClosed: organization.archivedAt !== null,
        invoice
      }
    }
  });
}

/** Quien llama ya comprobó que el pago estaba cobrado y lo tiene bloqueado. */
export async function chargebackKorumPaymentInTx(tx: Db, payment: EntityDebtPayment, notification: PaymentNotification, occurredAt: Date, processedAt: Date, invoicing: InvoicingContext | undefined): Promise<void> {
  const purpose = purposeOf(payment);
  const { chargedBackCents, excessRefundedCents, lostRefundCents, excessPendingCents } = chargebackSplit(payment, notification.amountCents);
  assertSameCharge(payment, notification, 'Contracargo', chargedBackCents);
  // La entidad antes que el servicio, como al cobrarlo.
  await tx.organization.updateMany({ where: { id: payment.organizationId }, data: { updatedAt: processedAt } });
  const service = purpose === 'SERVICE' ? await lockedService(tx, payment, processedAt) : null;
  const entityClosed = (await tx.organization.findUniqueOrThrow({ where: { id: payment.organizationId }, select: { archivedAt: true } })).archivedAt !== null;
  const applied = payment.appliedCents === 0 ? { baseCents: 0, vatCents: 0 } : service ? { baseCents: service.baseCents, vatCents: service.vatCents } : { baseCents: payment.appliedCents, vatCents: 0 };
  if (applied.baseCents + applied.vatCents !== payment.appliedCents) throw new PaymentReconciliationError(`Contracargo del pago ${payment.paycometOrder}: lo aplicado no cuadra con su servicio.`);
  const refundInFlight = excessPendingCents > 0 && payment.refundSendingAt !== null;
  await tx.entityDebtPayment.update({ where: { id: payment.id }, data: { status: 'CHARGEBACK', chargebackAt: occurredAt, ...(excessPendingCents > 0 ? { excessCancelledAt: occurredAt } : {}) } });
  const scope = { organizationId: payment.organizationId, paycometReference: payment.paycometOrder, occurredAt, createdById: 'webhook' };
  await postJournal(tx, {
    ...scope,
    idempotencyKey: `korum-payment:chargeback:${payment.paycometOrder}`,
    kind: 'ENTITY_KORUM_PAYMENT_CHARGEBACK',
    description: `Contracargo del pago a KORUM ${payment.paycometOrder}: KORUM deshace su ingreso`,
    lines: korumPaymentChargebackLines(purpose, payment.organizationId, { chargedBackCents, applied, excessPendingCents, lostRefundCents })
  });
  // El servicio vuelve a quedar pendiente de pago (la base solo lo deja sin otro pago cobrado). Con la entidad cerrada, no: ya no puede pagarlo.
  const serviceReopened = service !== null && service.status === 'PAID' && payment.appliedCents > 0 && !entityClosed;
  if (serviceReopened && service) await tx.korumServiceRequest.update({ where: { id: service.id }, data: { status: 'OPEN', paidAt: null } });
  const invoice = service && payment.appliedCents > 0 ? await syncServiceInvoiceInTx(tx, payment.id, invoicing, processedAt) : 'NONE';
  const feeCents = await loadChargebackFee(tx);
  if (feeCents > 0) {
    await postJournal(tx, { ...scope, idempotencyKey: `payment:chargeback-fee:korum:${payment.id}`, kind: 'CHARGEBACK_FEE', description: `Tasa de PAYCOMET por el contracargo de ${payment.paycometOrder}`, lines: chargebackFeeLines(payment.organizationId, feeCents) });
  }
  const alert = chargebackAlertOf(purpose, payment.id);
  const detail = { order: payment.paycometOrder, purpose, amountCents: payment.amountCents, chargedBackCents, appliedCents: payment.appliedCents, vatCents: applied.vatCents, excessRefundedCents, lostRefundCents, refundInFlight, feeCents, serviceId: service?.id ?? null, serviceReopened, invoice, entityClosed };
  await raiseAlert(tx, { type: alert.type, severity: refundInFlight || lostRefundCents > 0 ? 'CRITICAL' : 'WARNING', dedupeKey: alert.key, organizationId: payment.organizationId, targetType: 'EntityDebtPayment', targetId: String(payment.id), detail }, processedAt);
  if (!entityClosed) {
    await queueKorumPaymentChargebackNotice(tx, {
      id: payment.id,
      organizationId: payment.organizationId,
      paycometOrder: payment.paycometOrder,
      purpose,
      amountCents: payment.amountCents,
      paidAt: payment.completedAt ?? payment.createdAt,
      service: service ? { id: service.id, concept: service.concept, totalCents: service.totalCents } : null,
      serviceReopened,
      applied: payment.appliedCents > 0,
      invoice
    });
  }
  await tx.auditLog.create({ data: { actorType: 'WEBHOOK', organizationId: payment.organizationId, action: panelPaymentAction(purpose, 'charged_back'), targetType: 'EntityDebtPayment', targetId: String(payment.id), metadataJson: { ...detail, excessPendingCents } } });
}
