import { loadGatewayRates } from '@/repositories/gateway-rates.repository';
import { syncHeldEvent } from '@/core/ticketing/held-event';
import { chargedDonationFiscalYear } from '@/core/tax/donation-consolidation';
import { postJournal } from '@/core/finance/ledger.service';
import { syncPurchaseInvoiceInTx } from '@/services/invoicing/purchase-invoices';
import { bpsOf } from '@/core/finance/money';
import { matchingBonusCents, overGoalGatewayCents, overGoalPortionCents } from '@/core/finance/over-goal';
import { confirmedAfterClose, paymentsCloseAt } from '@/core/checkout/payment-cutoff';
import { donationOrTicketPayinLines, gatewayFeeLines, matchingReleaseLines } from '@/core/finance/payment-journals';
import type { Keyring } from '@/core/security/crypto';
import { settleTicketSeatInTx } from '@/core/ticketing/ticket-issuance';
import { releaseTicketHoldInTx } from '@/core/ticketing/ticket-reservation.service';
import type { Db } from '@/lib/db';
import { queueContributionReceipt } from '@/services/email/outbox-writers';
import { pledgeChargedBackInTx, pledgeChargeFailedInTx, refundFeeOfStoppedPledgeInTx, settlePledgePaymentInTx } from '@/services/pledges/pledge-events';
import { applyChargebackInTx, applyConfirmedRefundInTx } from './payment-provider-reversals';
import { approveRefundInTx, clearRefundClaimInTx, isSettled, loadLockedContribution, PaymentReconciliationError } from './payment-reversals';
import { clearPartialRefundClaimInTx } from './partial-refunds';
import type { PaymentNotification } from './payment-provider';
import { markGoalReached } from './goal-reached';
import { completeSponsorshipInTx, type InvoicingContext } from './sponsorship-events';
import { isDebtPaymentOrder } from '@/core/finance/entity-debt-payment-rules';
import { applyDebtPaymentNotification } from '@/services/debts/debt-payment-events';

/**
 * Efecto de cada notificación de la entidad de pago, dentro de la transacción del webhook: el asiento y los contadores se confirman
 * juntos o no se confirma nada. Toda cifra que no cuadre con el cobro registrado lanza: no se acredita dinero que no se esperaba.
 */

async function releaseMatching(
  tx: Db,
  contribution: { id: number; organizationId: string; initiativeId: number; amountCents: number; locale: 'es' | 'ca' | 'en'; fiscalYear: number },
  order: string,
  occurredAt: Date
): Promise<number> {
  // La fila de la iniciativa ya está bloqueada por el `update` de los contadores: dos donaciones nunca gastan la misma bolsa.
  const initiative = await tx.initiative.findUniqueOrThrow({ where: { id: contribution.initiativeId }, select: { matchingPoolRemainingCents: true, raisedCents: true, goalCents: true } });
  // La bolsa deja de duplicar al llegar a la meta (Sprint 5.17b, decisión 68): solo completa lo que falta, y lo que sobre se reasigna con la regla de la entidad.
  const bonusCents = matchingBonusCents({ amountCents: contribution.amountCents, poolRemainingCents: initiative.matchingPoolRemainingCents, raisedAfterCents: initiative.raisedCents, goalCents: initiative.goalCents });
  if (bonusCents === 0) return 0;
  // Solo libera la bolsa de un comercio aprobado: si se le devolvió el patrocinio, la bolsa ya no existe y la donación cuenta sola (auditoría del 3.5).
  // Fallar aquí haría que Paycomet reintentara cada donación posterior para siempre.
  // Una sola bolsa activa por campaña (la moderación, el cobro de quien dona y la admisión sin decisión lo garantizan, Sprints 5.16a y 5.16c). Por si acaso, se busca
  // la que de verdad está en la campaña: una bolsa que ya salió a la del comercio no se libera aquí. El orden la hace determinista.
  const pool = await tx.sponsor.findFirst({
    where: { initiativeId: contribution.initiativeId, isMatchingPool: true, status: 'APPROVED', reassignedCents: { lt: tx.sponsor.fields.amountCents } },
    orderBy: { id: 'asc' },
    select: { id: true }
  });
  if (!pool) return 0;

  const release = await tx.contribution.create({
    data: {
      organizationId: contribution.organizationId,
      initiativeId: contribution.initiativeId,
      locale: contribution.locale,
      fiscalYear: contribution.fiscalYear,
      type: 'MATCHING_FUND',
      amountCents: bonusCents,
      totalChargedCents: 0,
      paymentMethod: 'PLATFORM',
      paycometOrder: `${order}-match`,
      status: 'COMPLETED',
      createdAt: occurredAt
    }
  });
  const scope = { organizationId: contribution.organizationId, initiativeId: contribution.initiativeId };
  await postJournal(tx, {
    ...scope,
    idempotencyKey: `payment:matching:${order}`,
    kind: 'MATCHING_RELEASE',
    description: `Liberación de la bolsa Matching 2x por ${order}`,
    contributionId: release.id,
    occurredAt,
    createdById: 'webhook',
    lines: matchingReleaseLines(scope, pool.id, bonusCents)
  });
  await tx.contribution.update({ where: { id: contribution.id }, data: { matchedBonusCents: bonusCents } });
  await tx.initiative.update({ where: { id: contribution.initiativeId }, data: { matchingPoolRemainingCents: { decrement: bonusCents }, raisedCents: { increment: bonusCents } } });
  return bonusCents;
}

/** Lo que necesita el webhook además de la notificación. El secreto del QR va aparte: sin él, una entrada falla y se reintenta. */
export interface PaymentEventOptions {
  qrSecret?: string;
  /** NIF emisor y claves para facturar el fee de un patrocinio dentro del cobro. Se resuelve **antes** de abrir la transacción (necesita otra conexión); sin él, un patrocinio falla y se reintenta. */
  invoicing?: InvoicingContext;
  /**
   * Llavero para cifrar la tarjeta que guarda el primer pago de Mi Hucha. Se pide solo entonces (una función: el resto de cobros no lo necesita).
   * Sin él, ese cobro falla y se reintenta (no se pierde la tarjeta).
   */
  keyring?: () => Keyring;
  /** Proveedor que guarda la tarjeta (`PaymentMethodToken.provider`). Lo pone el webhook. */
  cardProvider?: string;
  /** `DATA_HMAC_SECRET`: firma el enlace a los documentos en el email de una renovación pagada (Sprint 4.2d). Sin él, el email lleva al directorio. */
  documentsSecret?: string;
}

async function completePayment(tx: Db, notification: PaymentNotification, occurredAt: Date, options: PaymentEventOptions, processedAt: Date): Promise<void> {
  const { order } = notification;
  // Bloquea la iniciativa: dos notificaciones del mismo pedido, o un cobro y una aprobación simultáneos, van uno detrás de otro.
  const contribution = await loadLockedContribution(tx, { paycometOrder: order });
  if (!contribution) throw new PaymentReconciliationError(`Cobro confirmado de un pedido desconocido: ${order}`);
  if (!notification.authCode) throw new PaymentReconciliationError(`Cobro ${order} confirmado sin código de autorización: no se podría devolver ni repartir.`);
  if (notification.currency !== 'EUR') throw new PaymentReconciliationError(`Cobro ${order} en ${notification.currency}: KORUM solo opera en euros.`);
  if (notification.amountCents !== contribution.totalChargedCents) {
    throw new PaymentReconciliationError(`Cobro ${order} confirmado por ${notification.amountCents} y se esperaban ${contribution.totalChargedCents}.`);
  }
  if (contribution.type === 'SPONSORSHIP') {
    await completeSponsorshipInTx(tx, contribution, { order, authCode: notification.authCode }, occurredAt, options.invoicing, options.documentsSecret);
    return;
  }
  if (contribution.type !== 'DONATION' && contribution.type !== 'TICKET') {
    throw new PaymentReconciliationError(`Cobro ${order} de tipo ${contribution.type}: este tipo no se confirma por este flujo.`);
  }
  // Encima de una donación solo se cobra la gestión de Mi Hucha, y solo en sus cobros mensuales (que no llevan aportación voluntaria).
  const pledge = contribution.walletSubscriptionId !== null;
  const serviceFeeCents = contribution.totalChargedCents - contribution.amountCents - contribution.guaranteeContributionCents;
  if (serviceFeeCents < 0 || (contribution.type === 'DONATION' && !pledge && serviceFeeCents !== 0) || (pledge && contribution.guaranteeContributionCents !== 0)) {
    throw new PaymentReconciliationError(`Cobro ${order}: el total no cuadra con el importe y la aportación voluntaria.`);
  }

  // Una donación cuenta en el ejercicio en que se **cobra** (hora de España), no en el que se empezó a pagar: la iniciada el 31-12 a las 23:58 y
  // confirmada pasada la medianoche es del año nuevo. Si su campaña ya se consiguió (el aviso llega después del cierre), cuenta en el de la consolidación,
  // como el resto de la campaña (Sprint 5.22a, decisión 28); al conseguirse la campaña, `consolidateCampaignDonations` lo reescribe en todas.
  const fiscalYear = contribution.type === 'DONATION' ? chargedDonationFiscalYear(contribution.initiative, occurredAt) : contribution.fiscalYear;
  // El coste de PAYCOMET de la entidad del cobro: el suyo propio, si lo tiene, o el global (Sprint 5.20a2, decisión 172). Su parte fija se guarda con el cobro
  // (Sprint 5.20b2, decisión 185): si la entidad provoca la devolución de solo una parte, paga ese fijo entero y el porcentaje en proporción.
  const gateway = await loadGatewayRates(tx, contribution.organizationId);
  // Dos notificaciones distintas del mismo pedido no pueden acreditarlo dos veces.
  const { count } = await tx.contribution.updateMany({
    where: { id: contribution.id, status: { in: ['PENDING', 'FAILED'] } },
    data: { status: 'COMPLETED', paycometAuthCode: notification.authCode, fiscalYear, gatewayFixedCents: gateway.fixedCents }
  });
  if (count === 0) return;
  // El primer cobro de Mi Hucha guarda la tarjeta y activa la aportación mensual, vaya donde vaya el dinero de ese mes.
  if (pledge) await settlePledgePaymentInTx(tx, contribution, notification, occurredAt, options);

  const scope = { organizationId: contribution.organizationId, initiativeId: contribution.initiativeId };
  const common = { ...scope, contributionId: contribution.id, paycometReference: order, occurredAt, createdById: 'webhook' };
  await postJournal(tx, {
    ...common,
    idempotencyKey: `payment:payin:${order}`,
    kind: contribution.type === 'DONATION' ? 'PAYIN_DONATION' : 'PAYIN_TICKET',
    description: `Cobro ${order}`,
    lines: donationOrTicketPayinLines(scope, {
      type: contribution.type,
      amountCents: contribution.amountCents,
      guaranteeCents: contribution.guaranteeContributionCents,
      serviceFeeCents,
      totalChargedCents: contribution.totalChargedCents
    })
  });

  const gatewayFeeCents = bpsOf(contribution.totalChargedCents, gateway.pctBps) + gateway.fixedCents;
  if (gatewayFeeCents > 0) {
    await postJournal(tx, { ...common, idempotencyKey: `payment:gateway:${order}`, kind: 'GATEWAY_FEE', description: `Comisión de Paycomet de ${order}`, lines: gatewayFeeLines(contribution.organizationId, gatewayFeeCents) });
  }

  // Mi Hucha apagada mientras se pagaba el primer mes (decisión 106): con el asiento ya escrito, su gestión se aprueba para devolver.
  if (pledge) await refundFeeOfStoppedPledgeInTx(tx, contribution, occurredAt);

  const initiative = await tx.initiative.update({
    where: { id: contribution.initiativeId },
    data: { raisedCents: { increment: contribution.amountCents }, totalContributions: { increment: 1 } },
    select: { status: true, goalCents: true, firstPayinAt: true, raisedCents: true, absorbsGatewayCostByKorum: true }
  });
  if (!initiative.firstPayinAt) await tx.initiative.update({ where: { id: contribution.initiativeId }, data: { firstPayinAt: occurredAt } });
  if (contribution.groupName) {
    // El primer pago de un curso crea su fila del reto (el checkout solo admite grupos de la entidad): sin ella, ese curso nunca sumaría.
    await tx.initiativeCourseProgress.upsert({
      where: { initiativeId_groupName: { initiativeId: contribution.initiativeId, groupName: contribution.groupName } },
      create: { initiativeId: contribution.initiativeId, groupName: contribution.groupName, familiesCount: 1 },
      update: { familiesCount: { increment: 1 } }
    });
  }

  // Suma a la campaña mientras recauda o, cerrada con la meta lograda y confirmado por el banco antes del cierre, hasta aprobar la liquidación (Regla 02 §1).
  // Después ya no cabe en ninguna liquidación: el dinero entró, así que se devuelve entero. Un pago **iniciado** después de la fecha límite
  // tampoco cuenta aunque la tarea de vencimiento aún no haya pasado (corre una vez al día): el checkout ya lo rechaza, y esto cubre la carrera.
  // Desde el Sprint 5.17b (decisión 79) los pagos se cierran 20 minutos antes: uno empezado después no cuenta. Y el que el banco confirma con la iniciativa ya
  // cerrada (por su fecha o por la entidad, decisión 68) se devuelve entero: se mide con la hora del banco, así que un aviso que llega tarde no castiga a quien pagó a tiempo.
  const startedAfterDeadline = initiative.status === 'FUNDRAISING' && contribution.createdAt >= paymentsCloseAt(contribution.initiative.closesAt);
  const afterClose = confirmedAfterClose(contribution.initiative, occurredAt);
  // Una campaña redimensionada por votación ya está decidida: un cobro que llega después no la engorda (no votó el proyecto), se devuelve (4.4b, H2).
  const resized = contribution.initiative.resizePoll?.status === 'CLOSED_APPROVED';
  // Unos vales que ya no se pueden gastar no se emiten: si el cobro se confirma pasada su validez (la entidad la fija sin mínimo y puede acabar antes que la
  // venta), se devuelve entero como cualquier cobro tardío (auditoría de seguridad del 5.14a). Una aportación «sin producto» no tiene vales que caduquen.
  const voucherValidity = contribution.initiative.ticketSubtype === 'VOUCHER' && !contribution.voucherNoProduct ? contribution.initiative.voucherValidUntil : null;
  const vouchersExpired = voucherValidity !== null && voucherValidity.getTime() <= processedAt.getTime();
  // Una venta de vales que la entidad canceló (Sprint 5.14c, decisiones 49 y 69) ya no emite vales ni acepta aportaciones «sin producto»: el pago en curso se devuelve entero.
  const voucherSaleCancelled = contribution.initiative.ticketSubtype === 'VOUCHER' && contribution.initiative.voucherCancelledAt !== null;
  // Una campaña cerrada con la bonificación del Auto-Impulso (Sprint 5.21, decisión 239) ya no recibe dinero: un cobro que el banco confirmó antes del cierre pero
  // cuyo aviso llega después se devuelve entero, como en una campaña que venció.
  const boosted = contribution.initiative.selfBoostCents > 0;
  const accepting = !startedAfterDeadline && !afterClose && !resized && !vouchersExpired && !voucherSaleCancelled && (initiative.status === 'FUNDRAISING' || (initiative.status === 'GOAL_REACHED' && !boosted && !isSettled(contribution.initiative.payout?.status)));
  if (!accepting) {
    if (contribution.type === 'TICKET') await releaseTicketHoldInTx(tx, contribution);
    await approveRefundInTx(tx, contribution.id, { cause: 'LATE_CHARGE', lateCharge: true });
    return;
  }
  let capacityFull = false;
  // Una aportación «sin producto» de una venta de vales (Sprint 5.14a) suma a la hucha sin vales ni pase: no hay nada que emitir.
  if (contribution.type === 'TICKET' && !contribution.voucherNoProduct) {
    if (!options.qrSecret) throw new PaymentReconciliationError(`Cobro ${order}: falta el secreto del QR para emitir el pase.`);
    const seat = await settleTicketSeatInTx(tx, contribution, options.qrSecret, occurredAt);
    if (!seat.issued) {
      // Pago tardío sin plaza: el dinero entró, así que se devuelve entero. No llegó a contar en el aforo.
      await approveRefundInTx(tx, contribution.id, { cause: 'LATE_CHARGE', lateCharge: true });
      return;
    }
    capacityFull = seat.capacityFull;
  }
  const bonusCents = contribution.type === 'DONATION' ? await releaseMatching(tx, { ...contribution, fiscalYear }, order, occurredAt) : 0;
  // Lo que una donación aporta por encima de la meta va a la reserva adicional del proyecto (Sprint 5.17b): se guarda con el coste real de la pasarela de esa parte,
  // que la liquidación descuenta (decisión 128). La gestión de Mi Hucha ya cubre su pasarela: ahí no se carga nada a la entidad. Con «KORUM cubre la pasarela»
  // (decisión 174) tampoco: a quien paga se le dice que esa pasarela la paga KORUM, así que el pago la guarda a 0 y, si KORUM deja de cubrirla antes de la
  // liquidación, solo se retiene la de los pagos hechos sin cobertura. La fila de la campaña ya está bloqueada (el `update` de arriba) y quien cubre o deja de
  // cubrir bloquea la misma, así que la marca que se lee aquí es la de este pago; y un pago empezado con la pasarela cubierta guarda esa promesa
  // (`gatewayCoverPromised`), por si KORUM la deja de cubrir mientras el banco lo confirma.
  if (contribution.type === 'DONATION' && contribution.initiative.format === 'BUDGET') {
    const overGoalCents = overGoalPortionCents({ raisedAfterCents: initiative.raisedCents + bonusCents, amountCents: contribution.amountCents, goalCents: initiative.goalCents });
    if (overGoalCents > 0) {
      const overGatewayCents = pledge || initiative.absorbsGatewayCostByKorum || contribution.gatewayCoverPromised ? 0 : overGoalGatewayCents({ gatewayFeeCents, overGoalCents, totalChargedCents: contribution.totalChargedCents });
      await tx.contribution.update({ where: { id: contribution.id }, data: { overGoalCents, overGoalGatewayCents: overGatewayCents } });
      await tx.initiative.update({ where: { id: contribution.initiativeId }, data: { overGoalCents: { increment: overGoalCents }, overGoalGatewayCents: { increment: overGatewayCents } } });
    }
  }
  // Una venta de vales no tiene una meta que cumplir: sigue a la venta hasta su cierre, también agotada (Sprint 5.14a).
  const voucherSale = contribution.initiative.ticketSubtype === 'VOUCHER';
  if (!voucherSale && initiative.status === 'FUNDRAISING' && (capacityFull || initiative.raisedCents + bonusCents >= initiative.goalCents)) {
    // Un evento agotado pasa a liquidable; una campaña con presupuesto sigue recaudando hasta su fecha (Sprint 5.17b) y solo avisa, una vez, de que llegó a la meta.
    // Quienes firman lo saben al instante; quienes donaron, por lotes (Sprint 4.4a).
    await markGoalReached(tx, contribution.organizationId, contribution.initiativeId, occurredAt);
  }
  // Un cobro de entradas que llega con el evento ya celebrado y sin liquidar sube lo vendido: el mantenimiento proporcional se pone al día (Sprint 5.13).
  if (contribution.type === 'TICKET') await syncHeldEvent(tx, contribution.initiativeId, processedAt);
  // La factura simplificada de la gestión (entradas, vales o Mi Hucha; Sprint 5.20b) sale con su asiento, antes del recibo que la lleva.
  await syncPurchaseInvoiceInTx(tx, contribution.id, occurredAt, { mayIssue: true, ...(options.invoicing ? { invoicing: options.invoicing } : {}) });
  // El recibo se escribe en la misma transacción que el asiento: o existen los dos o ninguno.
  await queueContributionReceipt(tx, contribution.id);
}

export async function applyPaymentNotification(tx: Db, notification: PaymentNotification, receivedAt: Date, options: PaymentEventOptions = {}): Promise<void> {
  // Un pago desde el panel a KORUM (pedido `KE`: una deuda, Sprint 5.20c2; una aportación o un servicio, Sprint 5.20c4) no es una aportación: tiene su propio camino.
  if (isDebtPaymentOrder(notification.order)) return applyDebtPaymentNotification(tx, notification, receivedAt, options.invoicing);
  const occurredAt = notification.occurredAt ?? receivedAt;
  switch (notification.kind) {
    case 'PAYMENT_COMPLETED':
      // La hora del banco puede ser anterior a la fecha del evento aunque el aviso llegue después: lo ya celebrado se decide con la de proceso (auditoría del 5.13).
      await completePayment(tx, notification, occurredAt, options, new Date(Math.max(occurredAt.getTime(), receivedAt.getTime())));
      return;
    case 'PAYMENT_FAILED': {
      // Se bloquea primero la iniciativa, en el mismo orden que un cobro: un fallo y un cobro simultáneos no se quedan esperándose.
      const contribution = await loadLockedContribution(tx, { paycometOrder: notification.order });
      const { count } = await tx.contribution.updateMany({ where: { paycometOrder: notification.order, status: 'PENDING' }, data: { status: 'FAILED' } });
      if (count === 1 && contribution?.type === 'TICKET') await releaseTicketHoldInTx(tx, contribution);
      if (count === 1 && contribution?.walletSubscriptionId) await pledgeChargeFailedInTx(tx, contribution, receivedAt);
      return;
    }
    case 'REFUND_COMPLETED':
      await applyConfirmedRefundInTx(tx, notification, occurredAt, options.invoicing, receivedAt);
      return;
    case 'CHARGEBACK': {
      await applyChargebackInTx(tx, notification, occurredAt);
      // Un mes de Mi Hucha reclamado al banco: no se vuelve a cobrar con esa tarjeta.
      const charged = await tx.contribution.findUnique({ where: { paycometOrder: notification.order }, select: { walletSubscriptionId: true } });
      if (charged?.walletSubscriptionId) await pledgeChargedBackInTx(tx, charged.walletSubscriptionId, occurredAt);
      return;
    }
    case 'REFUND_FAILED':
      // Sigue en `REFUND_PENDING`, y ahora se sabe que no se hizo: ya se puede volver a pedir.
      await clearRefundClaimInTx(tx, notification.order, notification.occurredAt);
      await clearPartialRefundClaimInTx(tx, notification.order, notification.occurredAt);
      return;
    case 'IGNORED':
      return;
  }
}
