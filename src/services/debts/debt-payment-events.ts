import { chargebackFeeLines } from '@/core/finance/chargeback-review-rules';
import {
  allocateDebtPayment,
  debtPaymentChargebackLines,
  debtPaymentLines,
  debtPaymentRefundAfterChargebackLines,
  debtPaymentRefundLines,
  type DebtPaymentAllocation
} from '@/core/finance/entity-debt-payment-rules';
import { postJournal } from '@/core/finance/ledger.service';
import { bpsOf } from '@/core/finance/money';
import { gatewayFeeLines } from '@/core/finance/payment-journals';
import { refundFeeLines } from '@/core/finance/refund-costs';
import { raiseAlert } from '@/core/jobs/ops-alerts';
import type { Db } from '@/lib/db';
import { loadGatewayRates } from '@/repositories/gateway-rates.repository';
import { loadChargebackFee } from '@/services/admin/chargeback-delivery';
import type { PaymentNotification } from '@/services/payments/payment-provider';
import { PaymentReconciliationError } from '@/services/payments/payment-reversals';
import { loadRefundFee } from '@/services/payments/refund-fee';
import { queueDebtPaymentChargebackNotice, queueDebtPaymentNotice } from './debt-notices';
import { afterDebtsPaidInTx } from './debt-standing';
import { lockOutstandingDebts, outstandingDebtsOf } from './entity-debts';

/**
 * Lo que PAYCOMET avisa de un pago de deuda desde el panel (pedido `KE`, Sprint 5.20c2), dentro de la transacción del webhook: el asiento, los movimientos de las
 * deudas y los avisos se confirman juntos o no se confirma nada. Toda cifra que no cuadre con el pago registrado lanza: no se acredita dinero que no se esperaba.
 *
 * - **Cobro:** con las deudas de la entidad bloqueadas (el mismo orden que una liquidación), baja lo que se debe **en ese momento** y lo que sobra queda para
 *   devolverlo entero (`REFUNDS_PAYABLE`; lo envía la tarea `MASS_REFUND`). La comisión de PAYCOMET la asume KORUM (decisión 188), sin campaña.
 * - **Devolución de lo que sobra:** la confirma la respuesta de PAYCOMET o su aviso, una sola vez, con el coste por devolución de KORUM.
 * - **Contracargo (decisión 203):** la deuda vuelve a como estaba, con su plazo; lo que sobraba sin devolver ya no se devuelve y, si ya se devolvió, lo pierde
 *   KORUM; la tasa del contracargo la asume KORUM y la consola lo ve (`ENTITY_DEBT_PAYMENT_CHARGEBACK`). Si la devolución de lo que sobraba ya se había pedido
 *   y no se sabe si PAYCOMET la hizo, su reserva se queda (la consola la sigue viendo como devolución atascada) y la alerta sale en rojo: si al final se hizo,
 *   también lo pierde KORUM. **Con la entidad ya cerrada** (Sprint 5.20c3b, decisión 217) la deuda no vuelve: una entidad cerrada no recibe deudas desde la
 *   plataforma, así que lo que bajó lo pierde KORUM (`CHARGEBACK_LOSSES`), sin aviso a la entidad, que ya no tiene panel; la alerta de la consola lo dice y, si hubo
 *   engaño, KORUM lo reclama fuera de la plataforma.
 */

/** Bloquea el pago (dos avisos del mismo pedido van uno detrás de otro) y lo devuelve; sin pago, el aviso no es de KORUM. */
async function lockedPayment(tx: Db, order: string, now: Date, what: string) {
  const { count } = await tx.entityDebtPayment.updateMany({ where: { paycometOrder: order }, data: { updatedAt: now } });
  if (count === 0) throw new PaymentReconciliationError(`${what} de un pago de deuda desconocido: ${order}`);
  return tx.entityDebtPayment.findUniqueOrThrow({ where: { paycometOrder: order } });
}

function assertSameCharge(payment: { paycometOrder: string; amountCents: number }, notification: PaymentNotification, what: string, expectedCents = payment.amountCents): void {
  if (notification.currency !== 'EUR') throw new PaymentReconciliationError(`${what} de ${payment.paycometOrder} en ${notification.currency}: KORUM solo opera en euros.`);
  if (notification.amountCents !== expectedCents) throw new PaymentReconciliationError(`${what} de ${payment.paycometOrder} por ${notification.amountCents} y se esperaban ${expectedCents}.`);
}

async function completeDebtPaymentInTx(tx: Db, notification: PaymentNotification, occurredAt: Date, processedAt: Date): Promise<void> {
  const payment = await lockedPayment(tx, notification.order, processedAt, 'Cobro');
  if (payment.status === 'COMPLETED' || payment.status === 'CHARGEBACK') return;
  if (!notification.authCode) throw new PaymentReconciliationError(`Pago de deuda ${payment.paycometOrder} confirmado sin código de autorización: no se podría devolver lo que sobre.`);
  assertSameCharge(payment, notification, 'Cobro');
  // Lo que se debe ahora, con las deudas bloqueadas: una liquidación o una rebaja que se cruzaron ya están dentro, y lo que sobre se devuelve.
  await lockOutstandingDebts(tx, payment.organizationId, processedAt);
  const allocation = allocateDebtPayment(payment.amountCents, await outstandingDebtsOf(tx, payment.organizationId), payment.debtId);
  await tx.entityDebtPayment.update({
    where: { id: payment.id },
    data: { status: 'COMPLETED', paycometAuthCode: notification.authCode, appliedCents: allocation.appliedCents, excessCents: allocation.excessCents, completedAt: occurredAt, failedAt: null }
  });
  const scope = { organizationId: payment.organizationId, paycometReference: payment.paycometOrder, occurredAt, createdById: 'webhook' };
  const { journal } = await postJournal(tx, {
    ...scope,
    idempotencyKey: `debt-payment:payin:${payment.paycometOrder}`,
    kind: 'ENTITY_DEBT_PAYMENT',
    description: `Pago de deuda desde el panel ${payment.paycometOrder}`,
    lines: debtPaymentLines(payment.organizationId, payment.amountCents, allocation)
  });
  if (allocation.allocations.length > 0) {
    await tx.entityDebtMovement.createMany({
      data: allocation.allocations.map((part) => ({ debtId: part.debtId, organizationId: payment.organizationId, kind: 'PANEL_PAYMENT' as const, amountCents: part.cents, journalId: journal.id, debtPaymentId: payment.id }))
    });
  }
  // La comisión de PAYCOMET de este cobro la asume KORUM (decisión 188): la entidad paga lo que debe. Con el coste propio de la entidad, si lo tiene.
  const gateway = await loadGatewayRates(tx, payment.organizationId);
  const gatewayFeeCents = bpsOf(payment.amountCents, gateway.pctBps) + gateway.fixedCents;
  if (gatewayFeeCents > 0) {
    await postJournal(tx, { ...scope, idempotencyKey: `payment:gateway:${payment.paycometOrder}`, kind: 'GATEWAY_FEE', description: `Comisión de Paycomet del pago de deuda ${payment.paycometOrder}`, lines: gatewayFeeLines(payment.organizationId, gatewayFeeCents) });
  }
  const effects = allocation.appliedCents > 0 ? await afterDebtsPaidInTx(tx, payment.organizationId, processedAt, allocation.allocations.map((part) => part.debtId)) : null;
  await queueDebtPaymentNotice(tx, { ...payment, method: payment.paymentMethod === 'BIZUM' ? 'BIZUM' : 'CARD', appliedCents: allocation.appliedCents, excessCents: allocation.excessCents, allocations: allocation.allocations });
  await tx.auditLog.create({
    data: {
      actorType: 'WEBHOOK',
      organizationId: payment.organizationId,
      action: 'entity_debt.payment_completed',
      targetType: 'EntityDebtPayment',
      targetId: String(payment.id),
      metadataJson: {
        amountCents: payment.amountCents,
        appliedCents: allocation.appliedCents,
        excessCents: allocation.excessCents,
        debts: allocation.allocations.map((part) => part.debtId),
        gatewayFeeCents,
        fullDeductionCleared: effects?.fullDeductionCleared ?? false,
        liftedSuspensions: effects?.liftedSuspensionIds ?? [],
        suspensionKept: effects?.suspensionKept ?? false
      }
    }
  });
}

async function failDebtPaymentInTx(tx: Db, notification: PaymentNotification, processedAt: Date): Promise<void> {
  const { count } = await tx.entityDebtPayment.updateMany({ where: { paycometOrder: notification.order, status: 'PENDING' }, data: { status: 'FAILED', failedAt: processedAt } });
  if (count === 0) return;
  const payment = await tx.entityDebtPayment.findUniqueOrThrow({ where: { paycometOrder: notification.order }, select: { id: true, organizationId: true } });
  await tx.auditLog.create({ data: { actorType: 'WEBHOOK', organizationId: payment.organizationId, action: 'entity_debt.payment_failed', targetType: 'EntityDebtPayment', targetId: String(payment.id), metadataJson: {} } });
}

const chargebackAlertKey = (paymentId: number): string => `ENTITY_DEBT_PAYMENT_CHARGEBACK:${paymentId}`;

/** Lo que ya dice la alerta del contracargo de un pago, para añadirle lo nuevo sin perderlo. */
async function chargebackAlertDetail(tx: Db, paymentId: number): Promise<Record<string, unknown>> {
  const alert = await tx.opsAlert.findUnique({ where: { dedupeKey: chargebackAlertKey(paymentId) }, select: { detailJson: true } });
  const detail = alert?.detailJson;
  return detail !== null && typeof detail === 'object' && !Array.isArray(detail) ? { ...(detail as Record<string, unknown>) } : {};
}

/**
 * La devolución de lo que sobró de un pago, ya hecha en PAYCOMET: su asiento y el coste por devolución, una sola vez. Devuelve `false` si ya estaba asentada.
 *
 * **Después de un contracargo:** si la devolución se había pedido antes de que llegara, PAYCOMET pudo hacerla igual (también si el Super-Admin la dio por no
 * hecha y su aviso llega después: manda lo que dice PAYCOMET). El contracargo ya dio lo que sobraba por retirado por el banco (`REFUNDS_PAYABLE` a cero), así
 * que ese dinero salió dos veces y lo pierde KORUM: `CHARGEBACK_LOSSES` contra `PSP_CLEARING`, con su coste por devolución, y la alerta del contracargo vuelve
 * a la consola en rojo.
 */
export async function settleDebtPaymentRefundInTx(tx: Db, paymentId: number, occurredAt: Date, processedAt: Date = occurredAt): Promise<boolean> {
  const payment = await tx.entityDebtPayment.findUniqueOrThrow({ where: { id: paymentId } });
  if (payment.excessRefundedAt !== null) return false;
  const afterChargeback = payment.status === 'CHARGEBACK' && payment.excessCancelledAt !== null;
  if (payment.excessCents <= 0 || (!afterChargeback && (payment.excessCancelledAt !== null || payment.status !== 'COMPLETED'))) {
    throw new PaymentReconciliationError(`Devolución del pago de deuda ${payment.paycometOrder} sin nada que devolver: se revisa con PAYCOMET.`);
  }
  await tx.entityDebtPayment.update({ where: { id: payment.id }, data: { excessRefundedAt: occurredAt, refundSendingAt: null } });
  const scope = { organizationId: payment.organizationId, paycometReference: payment.paycometOrder, occurredAt, createdById: 'system' };
  await postJournal(tx, {
    ...scope,
    ...(afterChargeback
      ? {
          idempotencyKey: `debt-payment:refund-after-chargeback:${payment.paycometOrder}`,
          kind: 'ENTITY_DEBT_PAYMENT_CHARGEBACK' as const,
          description: `Devolución de lo que sobraba del pago de deuda ${payment.paycometOrder}, hecha después de su contracargo: la pierde KORUM`,
          lines: debtPaymentRefundAfterChargebackLines(payment.organizationId, payment.excessCents)
        }
      : {
          idempotencyKey: `debt-payment:refund:${payment.paycometOrder}`,
          kind: 'ENTITY_DEBT_PAYMENT_REFUND' as const,
          description: `Devolución de lo que sobró del pago de deuda ${payment.paycometOrder}`,
          lines: debtPaymentRefundLines(payment.organizationId, payment.excessCents)
        })
  });
  // También esta devolución la cobra PAYCOMET (decisión 175): coste de KORUM.
  const feeCents = await loadRefundFee(tx, payment.organizationId);
  if (feeCents > 0) {
    await postJournal(tx, { ...scope, idempotencyKey: `payment:refund-fee:debt:${payment.id}`, kind: 'REFUND_FEE', description: `Coste de PAYCOMET por la devolución de ${payment.paycometOrder}`, lines: refundFeeLines(payment.organizationId, feeCents) });
  }
  if (afterChargeback) {
    const detail = await chargebackAlertDetail(tx, payment.id);
    await raiseAlert(
      tx,
      {
        type: 'ENTITY_DEBT_PAYMENT_CHARGEBACK',
        severity: 'CRITICAL',
        dedupeKey: chargebackAlertKey(payment.id),
        organizationId: payment.organizationId,
        targetType: 'EntityDebtPayment',
        targetId: String(payment.id),
        detail: { ...detail, order: payment.paycometOrder, refundInFlight: false, excessRefundedAfterChargebackCents: payment.excessCents }
      },
      processedAt
    );
  }
  await tx.auditLog.create({
    data: {
      actorType: 'SYSTEM',
      organizationId: payment.organizationId,
      action: afterChargeback ? 'entity_debt.payment_excess_refunded_after_chargeback' : 'entity_debt.payment_excess_refunded',
      targetType: 'EntityDebtPayment',
      targetId: String(payment.id),
      metadataJson: { excessCents: payment.excessCents, refundFeeCents: feeCents }
    }
  });
  return true;
}

async function confirmDebtPaymentRefundInTx(tx: Db, notification: PaymentNotification, occurredAt: Date, processedAt: Date): Promise<void> {
  const payment = await lockedPayment(tx, notification.order, processedAt, 'Devolución');
  assertSameCharge(payment, notification, 'Devolución', payment.excessCents);
  await settleDebtPaymentRefundInTx(tx, payment.id, occurredAt, processedAt);
}

/**
 * La devolución que seguía pedida al llegar el contracargo no se hizo (PAYCOMET la rechazó o el Super-Admin lo comprobó): lo que sobraba se queda como lo dejó
 * el contracargo y su alerta deja de estar en rojo por ella.
 */
export async function chargebackRefundNotMadeInTx(tx: Db, paymentId: number): Promise<void> {
  const detail = await chargebackAlertDetail(tx, paymentId);
  if (detail.refundInFlight !== true) return;
  await tx.opsAlert.updateMany({ where: { dedupeKey: chargebackAlertKey(paymentId) }, data: { severity: 'WARNING', detailJson: { ...detail, refundInFlight: false } } });
}

/**
 * PAYCOMET no pudo hacer la devolución de lo que sobraba: se puede volver a pedir (si el pago sigue cobrado; tras un contracargo, ya no). Como en los cobros
 * (`clearRefundClaimInTx`), solo libera una reserva hecha antes del rechazo: un aviso atrasado de un intento anterior no suelta la petición que está en curso.
 */
async function clearDebtPaymentRefundClaimInTx(tx: Db, order: string, occurredAt: Date | null): Promise<void> {
  if (!occurredAt) return;
  const { count } = await tx.entityDebtPayment.updateMany({ where: { paycometOrder: order, excessRefundedAt: null, refundSendingAt: { lte: occurredAt } }, data: { refundSendingAt: null } });
  if (count === 0) return;
  const payment = await tx.entityDebtPayment.findUniqueOrThrow({ where: { paycometOrder: order }, select: { id: true, status: true } });
  if (payment.status === 'CHARGEBACK') await chargebackRefundNotMadeInTx(tx, payment.id);
}

async function chargebackDebtPaymentInTx(tx: Db, notification: PaymentNotification, occurredAt: Date, processedAt: Date): Promise<void> {
  const payment = await lockedPayment(tx, notification.order, processedAt, 'Contracargo');
  if (payment.status === 'CHARGEBACK') return;
  if (payment.status !== 'COMPLETED') throw new PaymentReconciliationError(`Contracargo del pago de deuda ${payment.paycometOrder}, que no está cobrado.`);
  const excessRefundedCents = payment.excessRefundedAt !== null ? payment.excessCents : 0;
  // Con lo que sobraba ya devuelto, el banco puede retirar el pago entero (entonces esa devolución la pierde KORUM) o solo lo que quedaba tras ella (no se pierde
  // nada). Cualquier otro importe se revisa a mano, como en los cobros (pregunta 25 a PAYCOMET).
  const netOfRefund = excessRefundedCents > 0 && notification.amountCents === payment.amountCents - excessRefundedCents;
  const chargedBackCents = netOfRefund ? payment.amountCents - excessRefundedCents : payment.amountCents;
  assertSameCharge(payment, notification, 'Contracargo', chargedBackCents);
  const lostRefundCents = netOfRefund ? 0 : excessRefundedCents;
  await lockOutstandingDebts(tx, payment.organizationId, processedAt);
  // Con la fila de la entidad bloqueada (después de las deudas, el mismo orden que el cobro): el cierre de la tarea diaria la bloquea antes de comprobar que no
  // queda nada pendiente, así que o este contracargo ve la entidad ya cerrada o el cierre ve la deuda que vuelve y espera.
  await tx.organization.updateMany({ where: { id: payment.organizationId }, data: { updatedAt: processedAt } });
  const entityClosed = (await tx.organization.findUniqueOrThrow({ where: { id: payment.organizationId }, select: { archivedAt: true } })).archivedAt !== null;
  const paid = await tx.entityDebtMovement.findMany({ where: { debtPaymentId: payment.id, kind: 'PANEL_PAYMENT' }, orderBy: { id: 'asc' }, select: { debtId: true, amountCents: true, debt: { select: { origin: true } } } });
  const reversed: DebtPaymentAllocation['allocations'] = paid.map((movement) => ({ debtId: movement.debtId, origin: movement.debt.origin, cents: movement.amountCents }));
  const excessPendingCents = payment.excessCents - excessRefundedCents;
  // Lo que sobraba y no se había devuelto ya no se devuelve: el banco lo retiró entero. Si su devolución ya se había pedido, la reserva se queda: PAYCOMET
  // pudo hacerla, y su respuesta (o el Super-Admin, tras mirarlo) dirá si también lo pierde KORUM (`settleDebtPaymentRefundInTx`).
  const refundInFlight = excessPendingCents > 0 && payment.refundSendingAt !== null;
  await tx.entityDebtPayment.update({
    where: { id: payment.id },
    data: { status: 'CHARGEBACK', chargebackAt: occurredAt, ...(excessPendingCents > 0 ? { excessCancelledAt: occurredAt } : {}) }
  });
  const scope = { organizationId: payment.organizationId, paycometReference: payment.paycometOrder, occurredAt, createdById: 'webhook' };
  const { journal } = await postJournal(tx, {
    ...scope,
    idempotencyKey: `debt-payment:chargeback:${payment.paycometOrder}`,
    kind: 'ENTITY_DEBT_PAYMENT_CHARGEBACK',
    description: entityClosed
      ? `Contracargo del pago de deuda ${payment.paycometOrder} con la entidad ya cerrada: lo pierde KORUM`
      : `Contracargo del pago de deuda ${payment.paycometOrder}: la deuda vuelve a como estaba`,
    lines: debtPaymentChargebackLines(payment.organizationId, { amountCents: chargedBackCents, reversed, excessPendingCents, excessRefundedCents: lostRefundCents, entityClosed })
  });
  if (reversed.length > 0 && !entityClosed) {
    await tx.entityDebtMovement.createMany({
      data: reversed.map((part) => ({ debtId: part.debtId, organizationId: payment.organizationId, kind: 'PANEL_PAYMENT_REVERSED' as const, amountCents: part.cents, journalId: journal.id, debtPaymentId: payment.id }))
    });
  }
  const feeCents = await loadChargebackFee(tx);
  if (feeCents > 0) {
    await postJournal(tx, { ...scope, idempotencyKey: `payment:chargeback-fee:debt:${payment.id}`, kind: 'CHARGEBACK_FEE', description: `Tasa de PAYCOMET por el contracargo de ${payment.paycometOrder}`, lines: chargebackFeeLines(payment.organizationId, feeCents) });
  }
  const reversedCents = reversed.reduce((sum, part) => sum + part.cents, 0);
  // Lo que cambió este pago al cobrarse, tal como quedó en su auditoría (no lo que cambiaron después otro pago o una liquidación). Si levantó sola una suspensión
  // por deuda vencida, no vuelve sola: lo decide el Super-Admin, que lo ve en la alerta. Si quitó «Descontad toda la deuda» al saldarla, tampoco vuelve sola:
  // es una petición de quien firma, con su segundo factor; la alerta y el email lo dicen para que la puedan volver a pedir.
  const completion = await completionEffectsInTx(tx, payment.id);
  const lifted = completion.liftedSuspensions;
  const fullDeductionOff = completion.fullDeductionCleared && (await tx.organization.findUniqueOrThrow({ where: { id: payment.organizationId }, select: { debtFullDeductionAt: true } })).debtFullDeductionAt === null;
  await raiseAlert(
    tx,
    {
      type: 'ENTITY_DEBT_PAYMENT_CHARGEBACK',
      severity: refundInFlight ? 'CRITICAL' : 'WARNING',
      dedupeKey: chargebackAlertKey(payment.id),
      organizationId: payment.organizationId,
      targetType: 'EntityDebtPayment',
      targetId: String(payment.id),
      detail: { order: payment.paycometOrder, amountCents: payment.amountCents, chargedBackCents, reversedCents, excessRefundedCents, lostRefundCents, refundInFlight, feeCents, liftedSuspensions: lifted, fullDeductionOff, entityClosed }
    },
    processedAt
  );
  if (!entityClosed) await queueDebtPaymentChargebackNotice(tx, { id: payment.id, organizationId: payment.organizationId, paycometOrder: payment.paycometOrder, amountCents: payment.amountCents, reversedCents, paidAt: payment.completedAt ?? payment.createdAt, fullDeductionOff }, processedAt);
  await tx.auditLog.create({
    data: {
      actorType: 'WEBHOOK',
      organizationId: payment.organizationId,
      action: 'entity_debt.payment_charged_back',
      targetType: 'EntityDebtPayment',
      targetId: String(payment.id),
      metadataJson: { amountCents: payment.amountCents, chargedBackCents, reversedCents, excessPendingCents, excessRefundedCents, lostRefundCents, refundInFlight, feeCents, liftedSuspensions: lifted, fullDeductionOff, entityClosed }
    }
  });
}

/** Lo que cambió un pago al cobrarse, según la auditoría de su cobro (`entity_debt.payment_completed`): las suspensiones que levantó y si quitó la marca. */
async function completionEffectsInTx(tx: Db, paymentId: number): Promise<{ liftedSuspensions: number[]; fullDeductionCleared: boolean }> {
  const completed = await tx.auditLog.findFirst({ where: { action: 'entity_debt.payment_completed', targetType: 'EntityDebtPayment', targetId: String(paymentId) }, select: { metadataJson: true } });
  const metadata = completed?.metadataJson;
  const source = metadata !== null && typeof metadata === 'object' && !Array.isArray(metadata) ? (metadata as Record<string, unknown>) : {};
  const ids = source.liftedSuspensions;
  return {
    liftedSuspensions: Array.isArray(ids) ? ids.filter((id): id is number => typeof id === 'number' && Number.isSafeInteger(id)) : [],
    fullDeductionCleared: source.fullDeductionCleared === true
  };
}

/** Punto de entrada desde `applyPaymentNotification` para un pedido `KE`. */
export async function applyDebtPaymentNotification(tx: Db, notification: PaymentNotification, receivedAt: Date): Promise<void> {
  const occurredAt = notification.occurredAt ?? receivedAt;
  const processedAt = new Date(Math.max(occurredAt.getTime(), receivedAt.getTime()));
  switch (notification.kind) {
    case 'PAYMENT_COMPLETED':
      return completeDebtPaymentInTx(tx, notification, occurredAt, processedAt);
    case 'PAYMENT_FAILED':
      return failDebtPaymentInTx(tx, notification, processedAt);
    case 'REFUND_COMPLETED':
      return confirmDebtPaymentRefundInTx(tx, notification, occurredAt, processedAt);
    case 'REFUND_FAILED':
      return clearDebtPaymentRefundClaimInTx(tx, notification.order, notification.occurredAt);
    case 'CHARGEBACK':
      return chargebackDebtPaymentInTx(tx, notification, occurredAt, processedAt);
    case 'IGNORED':
      return;
  }
}
