import { postJournal } from '@/core/finance/ledger.service';
import { refundClaimReleasableUntil } from '@/core/finance/refund-costs';
import { syncPurchaseInvoiceInTx } from '@/services/invoicing/purchase-invoices';
import { heldRefundAlertKey } from '@/core/finance/partial-refund-review-rules';
import { raiseAlert } from '@/core/jobs/ops-alerts';
import type { JournalLine } from '@/core/finance/ledger-accounts';
import { refundExecutionLines } from '@/core/finance/payment-journals';
import { vatIncludedFeeOf } from '@/core/finance/vat';
import { syncHeldEvent } from '@/core/ticketing/held-event';
import { unspentRefundLines } from '@/core/ticketing/voucher-lifecycle-rules';
import { inTransaction, type Db } from '@/lib/db';
import { queueRefundIssued } from '@/services/email/outbox-writers';
import { PaymentProviderError, type PaymentNotification, type PaymentProvider } from './payment-provider';
import { postRefundFeeInTx } from './refund-fee';
import { clearRefundClaimInTx, isSettled, liveRefundOf, loadLockedContribution, payinLinesOf, PaymentReconciliationError, PLEDGE_FEE_REFUND_REASON, RefundNotAllowedError, refundedPledgeFeeCents, type RefundResult } from './payment-reversals';

/**
 * Devolución de **lo no gastado** de una compra de vales en la que ya se gastó algún vale (Sprint 5.14c, decisión 69; condiciones de entradas y vales §4.5). La
 * entidad cancela la venta antes de liquidarla, o acorta la validez y la persona lo pide: vuelve la parte de lo pagado que corresponde a los vales sin gastar,
 * línea a línea (vales a la hucha y Gastos de gestión digital), redondeada al céntimo; lo gastado se queda y se liquida a la entidad. Una compra sin ningún
 * vale gastado se devuelve entera por el camino de siempre (`approveRefundInTx`).
 *
 * - **Aprobar** (en la transacción de quien llama, con la venta y el pase bloqueados): fila `PartialRefund`, asiento `ESCROW_REFUND_DONOR` (la hucha y la gestión
 *   al pasivo de devoluciones), el pase deja de valer y lo vendido baja en los vales devueltos. La compra sigue `COMPLETED`: lo gastado sigue siendo suyo.
 * - **Enviar** a Paycomet (`executePartialRefund`): se reserva antes de llamar (dos ejecuciones no devuelven dos veces); con el resultado desconocido no se
 *   reintenta; rechazada, se puede volver a pedir.
 * - **Confirmar** (`settlePartialRefundInTx`): por la respuesta de la API o por la notificación de Paycomet, con su asiento de ejecución y el email «Devolución
 *   realizada» por el importe devuelto. Repetirlo no hace nada.
 *
 * Un contracargo o una devolución por otro importe de un cobro con devolución parcial no se adivinan: se revisan a mano (`assertNoPartialRefund`). Mientras,
 * la devolución parcial que aún no se había enviado queda **retenida** (`ON_HOLD`, `holdPartialRefundForReview`): no se envía nunca sola, porque el banco
 * podría haber retirado ya el cobro entero.
 *
 * Desde el Sprint 5.15, también **la gestión de un cobro de Mi Hucha** que se cancela en sus 14 días (`PLEDGE_FEE_WITHDRAWAL`, decisión 38): vuelve solo la
 * gestión (de los ingresos de KORUM); la donación sigue en la hucha de su campaña y, si la campaña no se consigue, se devuelve **el resto** del cobro por el
 * camino de siempre (`refundRestOf`).
 */

/** El cobro de una devolución parcial recibió un contracargo o una devolución por otro importe: lo revisa una persona y la devolución pendiente se retiene. */
export class PartialRefundReviewError extends PaymentReconciliationError {
  readonly contributionId: number;

  constructor(contributionId: number, message: string) {
    super(message);
    this.name = 'PartialRefundReviewError';
    this.contributionId = contributionId;
  }
}

export type PartialRefundReason = 'VOUCHER_SALE_CANCELLED' | 'VOUCHER_VALIDITY_SHORTENED' | typeof PLEDGE_FEE_REFUND_REASON;

/**
 * Aprueba la devolución de la gestión de un cobro de Mi Hucha (Sprint 5.15, decisión 38), en la transacción de quien llama. `null` si no hay nada que devolver
 * por esta vía: cobro no confirmado (o ya devuelto entero), sin gestión, o con su devolución ya aprobada. La donación no se toca: sigue en la hucha de su campaña.
 */
export async function approvePledgeFeeRefundInTx(tx: Db, contributionId: number, at: Date, options: { causedByKorum: boolean }): Promise<{ amountCents: number } | null> {
  const contribution = await loadLockedContribution(tx, { id: contributionId });
  if (!contribution || contribution.status !== 'COMPLETED' || contribution.walletSubscriptionId === null) return null;
  if ((await tx.partialRefund.count({ where: { contributionId } })) > 0) return null;
  const payin = await payinLinesOf(tx, contribution, at);
  // Lo que se cobró de gestión según el asiento del cobro (no según la configuración de hoy): su base y, desde el Sprint 5.20a, su cuota de IVA. A la familia
  // le vuelve la gestión entera que pagó.
  const fee = vatIncludedFeeOf(payin.lines);
  const feeCents = fee.grossCents;
  if (feeCents <= 0) return null;
  // Un cobro nunca sale por encima de lo cobrado: si una liquidación ya lo repartió tanto que la gestión no cabe, la devolución queda retenida con alerta (no se envía sola).
  const usedCents = await splitUsedCents(tx, contributionId);
  const blocked = usedCents + feeCents > contribution.totalChargedCents;
  await tx.partialRefund.create({
    data: { contributionId, initiativeId: contribution.initiativeId, organizationId: contribution.organizationId, reason: PLEDGE_FEE_REFUND_REASON, vouchers: 0, amountCents: feeCents, escrowCents: 0, feeCents, status: blocked ? 'ON_HOLD' : 'PENDING', causedByKorum: options.causedByKorum, createdAt: at }
  });
  if (blocked) {
    await raiseAlert(tx, { type: 'RECONCILIATION_MISMATCH', severity: 'CRITICAL', dedupeKey: heldRefundAlertKey(contributionId), organizationId: contribution.organizationId, targetType: 'Contribution', targetId: String(contributionId), detail: { initiativeId: contribution.initiativeId, amountCents: feeCents, splitCents: usedCents, partial: true, kind: 'PLEDGE_FEE_AFTER_SPLIT' } }, at);
  }
  await postJournal(tx, {
    idempotencyKey: `payment:partial-refund-approval:${contributionId}`,
    kind: 'ESCROW_REFUND_DONOR',
    description: `Devolución aprobada de la gestión de Mi Hucha de ${contribution.paycometOrder ?? contributionId}`,
    organizationId: contribution.organizationId,
    initiativeId: contribution.initiativeId,
    contributionId,
    paycometReference: contribution.paycometOrder,
    occurredAt: at,
    createdById: 'system',
    lines: [
      { account: 'KORUM_REVENUE_TOPUP_FEE', direction: 'DEBIT', amountCents: fee.baseCents, organizationId: contribution.organizationId },
      ...(fee.vatCents > 0 ? [{ account: 'TAX_PAYABLE_VAT' as const, direction: 'DEBIT' as const, amountCents: fee.vatCents, organizationId: contribution.organizationId }] : []),
      { account: 'REFUNDS_PAYABLE', direction: 'CREDIT', amountCents: feeCents, organizationId: contribution.organizationId }
    ]
  });
  await syncPurchaseInvoiceInTx(tx, contributionId, at, { mayIssue: false });
  return { amountCents: feeCents };
}

/** Lo que las liquidaciones (de campaña y del Fondo de actividades) ya repartieron o van a repartir de un cobro: lo que no cuenta, lo anulado. */
export async function splitUsedCents(tx: Db, contributionId: number): Promise<number> {
  const split = await tx.escrowPayoutSplit.aggregate({ where: { contributionId, status: { not: 'CANCELLED' } }, _sum: { amountCents: true } });
  const fundSplit = await tx.activityFundSplit.aggregate({ where: { contributionId, payout: { status: { not: 'CANCELLED' } } }, _sum: { amountCents: true } });
  return (split._sum.amountCents ?? 0) + (fundSplit._sum.amountCents ?? 0);
}

export interface PartialRefundApproval {
  amountCents: number;
  vouchers: number;
}

/**
 * Aprueba la devolución de los vales sin gastar de una compra. `null` si no hay nada que devolver por esta vía: compra no cobrada, pase anulado, todo gastado o
 * nada gastado (esa va entera por `approveRefundInTx`). Lanza si la venta ya está liquidada: el dinero ya no está en la hucha.
 */
export async function approvePartialRefundInTx(tx: Db, contributionId: number, options: { reason: PartialRefundReason; at: Date; causedByKorum?: boolean }): Promise<PartialRefundApproval | null> {
  const contribution = await loadLockedContribution(tx, { id: contributionId });
  if (!contribution || contribution.status !== 'COMPLETED') return null;
  if (isSettled(contribution.initiative.payout?.status)) throw new RefundNotAllowedError(contributionId, 'la venta ya está liquidada');
  // El pase se bloquea como lo bloquea el puesto al canjear: un canje simultáneo espera y después lo ve anulado.
  const pass = await tx.ticketPass.updateMany({ where: { contributionId }, data: { checkedInCount: { increment: 0 } } });
  if (pass.count !== 1) return null;
  const { quantity, checkedInCount, revokedAt } = await tx.ticketPass.findUniqueOrThrow({ where: { contributionId }, select: { quantity: true, checkedInCount: true, revokedAt: true } });
  const unspent = quantity - checkedInCount;
  if (revokedAt !== null || checkedInCount === 0 || unspent <= 0) return null;
  if ((await tx.partialRefund.count({ where: { contributionId } })) > 0) return null;

  const payin = await payinLinesOf(tx, contribution, options.at);
  // Cada línea del cobro en proporción a los vales sin gastar: lo que salió a la hucha y lo que se quedó KORUM vuelve en la misma proporción.
  const lines: JournalLine[] = unspentRefundLines(payin.lines, unspent, quantity);
  const escrowCents = lines.filter((line) => line.account === 'INITIATIVE_ESCROW').reduce((total, line) => total + line.amountCents, 0);
  const amountCents = lines.reduce((total, line) => total + line.amountCents, 0);
  if (amountCents <= 0) return null;

  await tx.partialRefund.create({
    data: { contributionId, initiativeId: contribution.initiativeId, organizationId: contribution.organizationId, reason: options.reason, vouchers: unspent, amountCents, escrowCents, feeCents: amountCents - escrowCents, causedByKorum: options.causedByKorum ?? false, createdAt: options.at }
  });
  await postJournal(tx, {
    idempotencyKey: `payment:partial-refund-approval:${contributionId}`,
    kind: 'ESCROW_REFUND_DONOR',
    description: `Devolución aprobada de ${unspent} vales sin gastar de ${contribution.paycometOrder ?? contributionId}`,
    organizationId: contribution.organizationId,
    initiativeId: contribution.initiativeId,
    contributionId,
    paycometReference: contribution.paycometOrder,
    occurredAt: options.at,
    createdById: 'system',
    lines: [...lines, { account: 'REFUNDS_PAYABLE', direction: 'CREDIT', amountCents, organizationId: contribution.organizationId }]
  });
  // Los vales que quedaban dejan de valer; los gastados siguen contando como vendidos (y en el mantenimiento proporcional).
  await tx.ticketPass.update({ where: { contributionId }, data: { revokedAt: options.at } });
  await tx.initiative.update({ where: { id: contribution.initiativeId }, data: { raisedCents: { decrement: escrowCents }, ticketsSold: { decrement: unspent } } });
  await syncHeldEvent(tx, contribution.initiativeId, options.at);
  await syncPurchaseInvoiceInTx(tx, contributionId, options.at, { mayIssue: false });
  return { amountCents, vouchers: unspent };
}

/** Registra que lo no gastado ya ha vuelto al medio de pago, con su asiento y el email. Idempotente: lo pueden avisar la API y el webhook. */
export async function settlePartialRefundInTx(tx: Db, contributionId: number, occurredAt: Date): Promise<boolean> {
  // También una retenida: si Paycomet confirma que la devolvió, el dinero salió y hay que asentarlo.
  const { count } = await tx.partialRefund.updateMany({ where: { contributionId, status: { in: ['PENDING', 'ON_HOLD'] } }, data: { status: 'REFUNDED', refundedAt: occurredAt, sendingAt: null } });
  if (count === 0) return false;
  const refund = await tx.partialRefund.findUniqueOrThrow({ where: { contributionId }, select: { reason: true, amountCents: true, organizationId: true, initiativeId: true, contribution: { select: { paycometOrder: true } } } });
  // Se suma a lo ya devuelto: tras la gestión de Mi Hucha puede devolverse después el resto del cobro (o haberse devuelto antes).
  await tx.contribution.update({ where: { id: contributionId }, data: { refundedCents: { increment: refund.amountCents }, refundedAt: occurredAt } });
  await postJournal(tx, {
    idempotencyKey: `payment:partial-refund-execution:${contributionId}`,
    kind: 'ESCROW_REFUND_DONOR',
    description: `Devolución ejecutada de los vales sin gastar de ${refund.contribution.paycometOrder ?? contributionId}`,
    organizationId: refund.organizationId,
    initiativeId: refund.initiativeId,
    contributionId,
    paycometReference: refund.contribution.paycometOrder,
    occurredAt,
    createdById: 'system',
    lines: refundExecutionLines(refund.organizationId, refund.amountCents)
  });
  // Lo que PAYCOMET cobre por devolver (Sprint 5.20a3, decisión 175): también una devolución parcial es una devolución.
  await postRefundFeeInTx(tx, { contributionId, organizationId: refund.organizationId, initiativeId: refund.initiativeId, order: refund.contribution.paycometOrder, partial: true, occurredAt });
  await queueRefundIssued(tx, contributionId, { amountCents: refund.amountCents, variant: refund.reason === PLEDGE_FEE_REFUND_REASON ? 'pledgeFee' : 'partial' });
  return true;
}

/** Pide a Paycomet una devolución parcial ya aprobada. Como `executePendingRefund`: reserva antes de llamar y, con el resultado desconocido, no reintenta. */
export async function executePartialRefund(db: Db, provider: PaymentProvider, contributionId: number, originalIp: string, now: Date = new Date()): Promise<RefundResult> {
  const refund = await db.partialRefund.findUnique({ where: { contributionId }, select: { status: true, amountCents: true, organizationId: true, contribution: { select: { paycometOrder: true, paycometAuthCode: true } } } });
  if (!refund) throw new RefundNotAllowedError(contributionId, 'no tiene una devolución parcial aprobada');
  if (refund.status === 'REFUNDED') return { refunded: false, outcome: 'ALREADY_REFUNDED' };
  const { paycometOrder, paycometAuthCode } = refund.contribution;
  if (!paycometOrder || !paycometAuthCode) throw new RefundNotAllowedError(contributionId, 'no tiene el cobro original');
  const claim = await db.partialRefund.updateMany({ where: { contributionId, status: 'PENDING', sendingAt: null }, data: { sendingAt: now, sendAttempts: { increment: 1 } } });
  if (claim.count === 0) return { refunded: false, outcome: 'IN_PROGRESS' };

  const audit = (action: string, code: string) =>
    db.auditLog.create({ data: { actorType: 'SYSTEM', organizationId: refund.organizationId, action, targetType: 'Contribution', targetId: String(contributionId), metadataJson: { code, amountCents: refund.amountCents, partial: true } } });
  try {
    await provider.refund({ order: paycometOrder, authCode: paycometAuthCode, amountCents: refund.amountCents, originalIp });
  } catch (error) {
    if (!(error instanceof PaymentProviderError)) throw error;
    if (error.outcomeUnknown) {
      await audit('payment.refund_unknown', error.code);
      return { refunded: false, outcome: 'UNKNOWN', code: error.code };
    }
    // También si se retuvo mientras se enviaba (Sprint 5.19c): se sabe que no salió y la revisión en la consola ya puede resolverla.
    await db.partialRefund.updateMany({ where: { contributionId, status: { in: ['PENDING', 'ON_HOLD'] } }, data: { sendingAt: null } });
    await audit('payment.refund_rejected', error.code);
    return { refunded: false, outcome: 'REJECTED', code: error.code };
  }
  await inTransaction(db, async (tx) => {
    await loadLockedContribution(tx, { id: contributionId });
    await settlePartialRefundInTx(tx, contributionId, now);
  });
  return { refunded: true, outcome: 'REFUNDED' };
}

/**
 * Notificación de Paycomet de una devolución confirmada: si es la de una devolución parcial pendiente (mismo importe), se confirma y devuelve `true`. Si el
 * cobro tiene una devolución parcial y la notificación es de otro importe, no se adivina: se revisa a mano.
 */
export async function applyConfirmedPartialRefundInTx(
  tx: Db,
  contribution: { id: number; status: string; totalChargedCents: number },
  notification: Pick<PaymentNotification, 'order' | 'amountCents' | 'currency'>,
  occurredAt: Date
): Promise<boolean> {
  const contributionId = contribution.id;
  const refund = await liveRefundOf(tx, contributionId);
  if (!refund) return false;
  // Tras devolver la gestión de Mi Hucha, la devolución del resto que pidió KORUM (la campaña no se consiguió) sigue el camino de siempre. Si los dos importes
  // coinciden no se puede saber cuál es: se revisa a mano.
  const rest = contribution.totalChargedCents - refund.amountCents;
  // También con la aportación ya `REFUNDED`: lo normal es que la respuesta de la API lo asiente antes de que llegue el aviso (repetirlo no hace nada).
  const restPending = contribution.status === 'REFUND_PENDING' || contribution.status === 'REFUNDED';
  if (refund.reason === PLEDGE_FEE_REFUND_REASON && restPending && notification.currency === 'EUR' && notification.amountCents === rest && rest !== refund.amountCents) return false;
  if (notification.currency !== 'EUR' || notification.amountCents !== refund.amountCents) {
    throw new PartialRefundReviewError(contributionId, `Devolución de ${notification.amountCents} sobre un cobro con una devolución parcial de ${refund.amountCents} (${notification.order}): se revisa a mano.`);
  }
  await settlePartialRefundInTx(tx, contributionId, occurredAt);
  return true;
}

/** Un contracargo de un cobro ya devuelto en parte no se asienta a ciegas (el banco puede retirar el total o lo que queda): se revisa a mano. */
export async function assertNoPartialRefund(tx: Db, contributionId: number, order: string, label: string): Promise<void> {
  const partial = await liveRefundOf(tx, contributionId);
  if (partial) throw new PartialRefundReviewError(contributionId, `${label} de ${order}, un cobro con una devolución parcial (${partial.reason === PLEDGE_FEE_REFUND_REASON ? 'la gestión de Mi Hucha' : 'vales sin gastar'}): se revisa a mano.`);
}

/**
 * Retiene la devolución parcial de un cobro que hay que revisar a mano (fuera de la transacción del aviso, que se deshizo) y abre la alerta crítica para el
 * Super-Admin. Repetirlo no hace nada distinto. Una ya devuelta no cambia, pero también avisa: el banco pudo retirar el cobro entero.
 */
export async function holdPartialRefundForReview(db: Db, contributionId: number, now: Date): Promise<void> {
  // Con la campaña bloqueada, como quien libera o anula en la consola o aprueba la liquidación (Sprint 5.19c): nadie la ve pendiente a medio retener.
  await inTransaction(db, async (tx) => {
    if (!(await loadLockedContribution(tx, { id: contributionId }))) return;
    await tx.partialRefund.updateMany({ where: { contributionId, status: 'PENDING' }, data: { status: 'ON_HOLD' } });
    const refund = await tx.partialRefund.findUnique({ where: { contributionId }, select: { organizationId: true, initiativeId: true, amountCents: true, status: true } });
    // Una anulada en la consola ya no se revisa: una nueva entrega del aviso que llega a la vez no reabre su alerta.
    if (!refund || refund.status === 'CANCELLED') return;
    await raiseAlert(tx, { type: 'RECONCILIATION_MISMATCH', severity: 'CRITICAL', dedupeKey: heldRefundAlertKey(contributionId), organizationId: refund.organizationId, targetType: 'Contribution', targetId: String(contributionId), detail: { initiativeId: refund.initiativeId, amountCents: refund.amountCents, status: refund.status, partial: true } }, now);
  });
}

/**
 * Paycomet avisa de que una devolución falló (Sprint 5.11c, N141): se suelta solo la reserva **de la devolución que el aviso dice por su importe**. Un cobro de Mi
 * Hucha puede tener a la vez reservadas la devolución de su gestión (`PartialRefund`) y la del resto del cobro: antes, el fallo de una soltaba también la otra, que
 * podía pedirse otra vez y salir dos veces. El importe del resto es el mismo que se pide a PAYCOMET (`executePendingRefund`: el cobro menos la gestión ya
 * devuelta o por devolver). Si el aviso coincide con las dos, no se sabe de cuál es y no se suelta ninguna: la resuelve una persona (`REFUND_STUCK`). Cada una,
 * además, solo si el fallo es posterior a su reserva y la reserva es del primer intento (Sprint 5.11b). Sin fecha, nada se suelta.
 */
export async function clearFailedRefundClaimsInTx(tx: Db, notification: Pick<PaymentNotification, 'order' | 'amountCents' | 'currency' | 'occurredAt'>): Promise<void> {
  const { occurredAt } = notification;
  // Como en la confirmación (`applyConfirmedPartialRefundInTx`): un aviso en otra moneda no cuadra con ninguna reserva y queda para una persona.
  if (!occurredAt || notification.currency !== 'EUR') return;
  const contribution = await loadLockedContribution(tx, { paycometOrder: notification.order });
  if (!contribution) return;
  const partial = await tx.partialRefund.findUnique({ where: { contributionId: contribution.id }, select: { amountCents: true, status: true, sendingAt: true } });
  const restCents = contribution.totalChargedCents - (await refundedPledgeFeeCents(tx, contribution.id));
  const isRest = contribution.status === 'REFUND_PENDING' && contribution.refundSendingAt !== null && notification.amountCents === restCents;
  const isPartial = partial !== null && partial.sendingAt !== null && (partial.status === 'PENDING' || partial.status === 'ON_HOLD') && notification.amountCents === partial.amountCents;
  if (isRest && isPartial) return;
  if (isRest) await clearRefundClaimInTx(tx, contribution.id, occurredAt);
  if (isPartial) {
    await tx.partialRefund.updateMany({
      where: { contributionId: contribution.id, status: { in: ['PENDING', 'ON_HOLD'] }, sendingAt: { lte: refundClaimReleasableUntil(occurredAt) }, sendAttempts: { lte: 1 } },
      data: { sendingAt: null }
    });
  }
}
