import { reverseJournal } from '@/core/finance/ledger.service';
import { syncPurchaseInvoiceInTx } from '@/services/invoicing/purchase-invoices';
import { heldRefundActions, heldRefundAlertKey, PLEDGE_FEE_REASON, type HeldRefundBlock, type PartialRefundReviewOutcome } from '@/core/finance/partial-refund-review-rules';
import { queuePledgeFeeRefundCancelled } from '@/services/email/outbox-writers';
import { resolveAlert } from '@/core/jobs/ops-alerts';
import type { Db } from '@/lib/db';
import { heldRefundStateOf, noticesOf } from './held-refund-state';
import { applyPaymentNotification, type PaymentEventOptions } from './payment-events.service';
import { isSettled, loadLockedContribution, safeErrorMessage } from './payment-reversals';

/**
 * Revisión de una devolución parcial retenida (Sprint 5.19c, N27, decisión 156): el motor, dentro de la transacción de quien llama (la consola, con el Super-Admin
 * verificado y su auditoría, en `held-refunds.service.ts`). Las reglas de qué se puede hacer, en `partial-refund-review-rules.ts`; el estado, en `held-refund-state.ts`.
 *
 * - **Liberar:** `ON_HOLD → PENDING` con la marca de la revisión (la base no deja otra salida) y la tarea de devoluciones la envía. Los avisos se miran con la campaña
 *   ya bloqueada, también los que otra entrega está procesando: uno que llegue a la vez no se queda fuera (devolvería dos veces).
 * - **Anular:** solo con avisos que asentar. Se reservan primero (`FAILED → PROCESSED`, en el mismo orden que el webhook: su fila y después la campaña; una nueva
 *   entrega a la vez espera y después lo encuentra asentado) y, con la campaña bloqueada: contra-asiento de la aprobación (`REVERSAL`), la fila a `CANCELLED` para
 *   siempre, lo recaudado vuelve a la campaña y los avisos se asientan por el camino de siempre. El pase sigue anulado: el aviso saca la compra entera de la venta
 *   (lo recaudado entero), así que de lo vendido solo se descuentan aquí los vales que se gastaron (devolver los no gastados y quitarlos después podría pasarse
 *   del tope de la venta si se volvieron a vender). Si un aviso no se puede asentar, no cambia nada.
 */

export type HeldRefundRejection = 'NOT_FOUND' | 'NOT_HELD' | 'NOT_ALLOWED' | 'NOTICE_FAILED';

export class HeldRefundError extends Error {
  readonly reason: HeldRefundRejection;
  readonly block: HeldRefundBlock | null;

  constructor(reason: HeldRefundRejection, message: string, block: HeldRefundBlock | null = null) {
    super(message);
    this.name = 'HeldRefundError';
    this.reason = reason;
    this.block = block;
  }
}


export interface HeldRefundReviewResult {
  outcome: PartialRefundReviewOutcome;
  organizationId: string;
  initiativeId: number;
  amountCents: number;
  /** Lo que salía de la hucha de la campaña: 0 en la gestión de Mi Hucha. */
  escrowCents: number;
  reason: string;
  noticesSettled: number;
}

const notHeld = (contributionId: number, block: HeldRefundBlock | null = null) => new HeldRefundError('NOT_HELD', `La devolución parcial de ${contributionId} ya no está retenida.`, block);

const notAllowed = (contributionId: number, outcome: PartialRefundReviewOutcome, block: HeldRefundBlock | null) =>
  new HeldRefundError('NOT_ALLOWED', `La devolución parcial de ${contributionId} no se puede ${outcome === 'RELEASED' ? 'liberar' : 'anular'} así.`, block);

/** Libera o anula una devolución retenida. Lanza `HeldRefundError` si ya no está retenida o si esa salida no le corresponde. */
export async function reviewHeldRefundInTx(
  tx: Db,
  contributionId: number,
  outcome: PartialRefundReviewOutcome,
  at: Date,
  options: { createdById: string; events?: PaymentEventOptions }
): Promise<HeldRefundReviewResult> {
  const reference = await tx.contribution.findUnique({ where: { id: contributionId }, select: { paycometOrder: true } });
  if (!reference) throw new HeldRefundError('NOT_FOUND', `No existe la aportación ${contributionId}.`);
  const order = reference.paycometOrder;
  // Anular los asienta: se reservan ya, antes de bloquear la campaña. Si algo falla después, la transacción se deshace y vuelven a quedar pendientes.
  const claimed = outcome === 'CANCELLED' ? (await noticesOf(tx, order, at)).pending : [];
  if (claimed.length > 0) {
    const { count } = await tx.webhookEvent.updateMany({ where: { id: { in: claimed.map((notice) => notice.id) }, status: { in: ['FAILED', 'RECEIVED'] } }, data: { status: 'PROCESSED', processedAt: at, errorMessage: null, attempts: { increment: 1 } } });
    if (count !== claimed.length) throw notAllowed(contributionId, outcome, 'NOTICE_PENDING');
  }

  const contribution = await loadLockedContribution(tx, { id: contributionId });
  const refund = await tx.partialRefund.findUnique({ where: { contributionId }, select: { contributionId: true, status: true, reason: true, vouchers: true, amountCents: true, escrowCents: true, sendingAt: true } });
  if (!contribution || !refund) throw new HeldRefundError('NOT_FOUND', `La aportación ${contributionId} no tiene una devolución parcial.`);
  // Con la campaña bloqueada se vuelven a leer: al liberar, cualquier aviso de ese cobro, también el que otra entrega esté procesando; al anular, los reservados, y
  // uno que haya fallado justo después de reservarlos no se queda fuera.
  const live = await noticesOf(tx, order, at);
  if (outcome === 'CANCELLED' && live.pending.length > 0) throw notAllowed(contributionId, outcome, 'NOTICE_PENDING');
  const notices = outcome === 'CANCELLED' ? claimed : live.pending;
  const state = await heldRefundStateOf(tx, refund, { totalChargedCents: contribution.totalChargedCents, settled: isSettled(contribution.initiative.payout?.status), completed: contribution.status === 'COMPLETED' }, { pending: notices, inFlight: live.inFlight });
  const actions = heldRefundActions(state);
  if (refund.status !== 'ON_HOLD') throw notHeld(contributionId, actions.none);
  if (!actions.outcomes.includes(outcome)) throw notAllowed(contributionId, outcome, actions.blocks[outcome] ?? actions.none);

  const base = { outcome, organizationId: contribution.organizationId, initiativeId: contribution.initiativeId, amountCents: refund.amountCents, escrowCents: refund.escrowCents, reason: refund.reason };
  if (outcome === 'RELEASED') {
    const { count } = await tx.partialRefund.updateMany({ where: { contributionId, status: 'ON_HOLD', sendingAt: null }, data: { status: 'PENDING', reviewedAt: at, reviewOutcome: 'RELEASED' } });
    if (count !== 1) throw notHeld(contributionId);
    await resolveAlert(tx, heldRefundAlertKey(contributionId), at);
    return { ...base, noticesSettled: 0 };
  }

  const approval = await tx.ledgerJournal.findUnique({ where: { idempotencyKey: `payment:partial-refund-approval:${contributionId}` }, select: { id: true } });
  if (!approval) throw new HeldRefundError('NOT_FOUND', `La devolución parcial de ${contributionId} no tiene su asiento de aprobación.`);
  await reverseJournal(tx, {
    journalId: approval.id,
    idempotencyKey: `payment:partial-refund-cancel:${contributionId}`,
    description: `Devolución parcial anulada tras revisarla de ${order ?? contributionId}`,
    occurredAt: at,
    createdById: options.createdById
  });
  const { count } = await tx.partialRefund.updateMany({ where: { contributionId, status: 'ON_HOLD', sendingAt: null }, data: { status: 'CANCELLED', reviewedAt: at, reviewOutcome: 'CANCELLED' } });
  if (count !== 1) throw notHeld(contributionId);
  // Lo recaudado que salió al aprobarla vuelve: el aviso lo quitará entero, con lo gastado. De lo vendido no se toca nada: el pase sigue anulado y el aviso quita los
  // vales gastados (`removeFromInitiative`). Con un tope de venta, así nunca se pasa aunque los vales que se liberaron se hayan vuelto a vender.
  if (refund.escrowCents > 0) await tx.initiative.update({ where: { id: contribution.initiativeId }, data: { raisedCents: { increment: refund.escrowCents } } });
  for (const notice of notices) {
    const { notification } = notice;
    if (!notification) throw new HeldRefundError('NOTICE_FAILED', `El aviso ${notice.id} de ${order ?? contributionId} no tiene la forma esperada.`);
    try {
      await applyPaymentNotification(tx, notification, at, options.events ?? {});
    } catch (error) {
      throw new HeldRefundError('NOTICE_FAILED', `El aviso ${notice.id} no se pudo asentar: ${safeErrorMessage(error, 300)}`);
    }
  }
  // La familia que anuló Mi Hucha en sus 14 días esperaba la devolución de su gestión: se le dice que ya la tiene, con el cobro entero (decisión 160).
  if (refund.reason === PLEDGE_FEE_REASON) {
    const via = notices.some((notice) => notice.notification?.kind === 'CHARGEBACK') ? 'CHARGEBACK' : 'REFUND';
    await queuePledgeFeeRefundCancelled(tx, contributionId, { feeCents: refund.amountCents, via });
  }
  // Anulada la devolución, lo facturado vuelve a seguir al libro: la rectificativa que la acompañó se compensa (o la deshace el aviso que llegó después).
  await syncPurchaseInvoiceInTx(tx, contributionId, at, { mayIssue: false });
  await resolveAlert(tx, heldRefundAlertKey(contributionId), at);
  return { ...base, noticesSettled: notices.length };
}
