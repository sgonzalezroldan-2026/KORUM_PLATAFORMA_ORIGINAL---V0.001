import { flagRepeatedRefundNoticeInTx, isRepeatedRefundNoticeInTx } from './repeated-refund-notice';
import { postJournal } from '@/core/finance/ledger.service';
import { syncPurchaseInvoiceInTx } from '@/services/invoicing/purchase-invoices';
import type { JournalLine } from '@/core/finance/ledger-accounts';
import { toReviewLines } from '@/core/finance/chargeback-review-rules';
import { chargebackLines, type ChargebackMode } from '@/core/finance/payment-journals';
import { feeOfPayin } from '@/core/finance/vat';
import { revokePassInTx } from '@/core/ticketing/ticket-issuance';
import type { Db } from '@/lib/db';
import { queueRefundIssued } from '@/services/email/outbox-writers';
import type { PaymentNotification } from './payment-provider';
import { approveRefundInTx, isSettled, loadLockedContribution, payinEntriesOf, payinLinesOf, PaymentReconciliationError, refundedPledgeFeeCents, removeFromInitiative, settleRefundInTx, type ContributionRow } from './payment-reversals';
import { korumLossDebits, rectifySponsorFeeAfterReversal, retireMatchingPool } from './sponsor-reversals';
import { refreshSponsorCategory } from '@/services/sponsors/sponsor-category';
import type { InvoicingContext } from './sponsorship-events';
import { applyConfirmedPartialRefundInTx, assertNoPartialRefund } from './partial-refunds';
import { openChargebackCaseInTx, postChargebackFeeInTx } from './chargeback-review';
import { postRefundFeeInTx } from './refund-fee';

/**
 * Lo que Paycomet avisa que ya ha pasado con un cobro (Sprint 2.1, separado de `payment-reversals.ts` en el 4.2b): una devolución hecha (pedida por
 * KORUM o desde su panel) y un contracargo. Mismas reglas: la fila de la iniciativa bloqueada y el asiento según dónde esté el dinero.
 */

/** `true` si el cobro es de un comercio que ya movió dinero fuera de su campaña de origen (reasignado o en la bolsa). */
async function isMovedSponsorship(tx: Db, contribution: Pick<ContributionRow, 'type' | 'sponsorId'>): Promise<boolean> {
  if (contribution.type !== 'SPONSORSHIP' || !contribution.sponsorId) return false;
  const sponsor = await tx.sponsor.findUnique({ where: { id: contribution.sponsorId }, select: { reassignedCents: true } });
  return (sponsor?.reassignedCents ?? 0) > 0;
}

/** Un patrocinio devuelto o contracargado ya no es un comercio amigo vigente, aunque la iniciativa ya estuviera liquidada; su bolsa, si tenía, se apaga. */
async function markSponsorRefunded(tx: Db, contribution: Pick<ContributionRow, 'type' | 'sponsorId' | 'initiativeId'>, at: Date): Promise<void> {
  if (contribution.type !== 'SPONSORSHIP' || !contribution.sponsorId) return;
  const sponsor = await tx.sponsor.findUniqueOrThrow({ where: { id: contribution.sponsorId }, select: { id: true, isMatchingPool: true, status: true, amplifiesId: true } });
  await tx.sponsor.update({ where: { id: sponsor.id }, data: { status: 'REFUNDED', creditPoolAt: null } });
  // Una ampliación deshecha deja de sumar a la categoría de su año (Sprint 5.16a).
  if (sponsor.amplifiesId !== null) await refreshSponsorCategory(tx, sponsor.amplifiesId);
  await retireMatchingPool(tx, sponsor, contribution.initiativeId, at);
}

/** Asiento de un cobro que ya no está en la hucha (liquidado o ya devuelto): lo asume KORUM, salvo el sobrante de una bolsa Matching 2x, que sigue en la bolsa. */
async function korumLossLines(tx: Db, contribution: ContributionRow): Promise<JournalLine[]> {
  return [...(await korumLossDebits(tx, contribution)), { account: 'PSP_CLEARING', direction: 'CREDIT', amountCents: contribution.totalChargedCents, organizationId: contribution.organizationId }];
}

/**
 * Reembolso de un cobro ya liquidado: la venta se deshace, así que la gestión que KORUM cobró con ella (Gastos de gestión digital, gestión de Mi Hucha o gestión de
 * un comercio) deja de ser ingreso **con su cuota de IVA** (Sprint 5.20b, N41: antes solo salía la cuota): base y cuota salen de sus cuentas y la pérdida que
 * asume KORUM es solo lo que ya salió hacia la entidad. Así el libro coincide con la rectificativa que acompaña a la devolución. Un cobro anterior al Sprint 5.20a
 * no tiene cuota (su gestión entera está en la cuenta de ingreso); uno con la gestión de Mi Hucha ya devuelta aparte no llega aquí (se revisa a mano).
 */
async function withFeeUndone(tx: Db, contribution: ContributionRow, lines: JournalLine[]): Promise<JournalLine[]> {
  // Una donación (que no sea de Mi Hucha) no lleva gestión: no hace falta leer nada.
  if (contribution.type === 'DONATION' && contribution.walletSubscriptionId === null) return lines;
  const fee = feeOfPayin(contribution.type, await payinEntriesOf(tx, contribution.id));
  const loss = lines.find((line) => line.account === 'CHARGEBACK_LOSSES' && line.direction === 'DEBIT');
  if (!fee || !loss || loss.amountCents < fee.baseCents + fee.vatCents) return lines;
  const rest = loss.amountCents - fee.baseCents - fee.vatCents;
  const organizationId = contribution.organizationId;
  const undo: JournalLine[] = [{ account: fee.account, direction: 'DEBIT', amountCents: fee.baseCents, organizationId }];
  if (fee.vatCents > 0) undo.push({ account: 'TAX_PAYABLE_VAT', direction: 'DEBIT', amountCents: fee.vatCents, organizationId });
  return [...lines.flatMap((line) => (line !== loss ? [line] : rest > 0 ? [{ ...line, amountCents: rest }] : [])), ...undo];
}

/** `expectedCents`: lo que debe traer el aviso; todo el cobro, salvo el resto de un cobro de Mi Hucha con la gestión ya devuelta (Sprint 5.15). */
function assertMatchesCharge(contribution: ContributionRow, notification: Pick<PaymentNotification, 'order' | 'amountCents' | 'currency'>, label: string, expectedCents: number = contribution.totalChargedCents): void {
  if (notification.currency !== 'EUR') throw new PaymentReconciliationError(`${label} de ${notification.order} en ${notification.currency}: KORUM solo opera en euros.`);
  if (notification.amountCents !== expectedCents) {
    throw new PaymentReconciliationError(`${label} de ${notification.amountCents} sobre un cobro de ${contribution.totalChargedCents} (${notification.order}): los parciales se revisan a mano.`);
  }
}

/**
 * Momento que decide si un evento ya se celebró: el más tardío entre la fecha del banco y el instante en que se procesa. Un aviso atrasado o reintentado
 * con fecha anterior al evento, procesado después, no debe reabrir una campaña que `CAMPAIGN_EXPIRY` acabaría venciendo y devolviendo.
 */
const laterOf = (occurredAt: Date): Date => new Date(Math.max(occurredAt.getTime(), Date.now()));

/** Un reembolso que Paycomet confirma: el pedido por KORUM, o uno hecho desde su panel. Si ya se liquidó, el dinero ya ha salido y lo asume KORUM. */
export async function applyConfirmedRefundInTx(tx: Db, notification: PaymentNotification, occurredAt: Date, invoicing?: InvoicingContext, receivedAt: Date = new Date()): Promise<void> {
  const contribution = await loadLockedContribution(tx, { paycometOrder: notification.order });
  if (!contribution) throw new PaymentReconciliationError(`Reembolso de un pedido desconocido: ${notification.order}`);
  // Un segundo aviso de devolución por el mismo importe, con otro identificador, de un pedido ya devuelto: no se asienta y se revisa a mano (N67).
  if (await isRepeatedRefundNoticeInTx(tx, notification)) return flagRepeatedRefundNoticeInTx(tx, notification, contribution.organizationId, receivedAt);
  // La devolución de lo no gastado de una compra de vales (Sprint 5.14c) o de la gestión de Mi Hucha (5.15) es parcial: se confirma la suya y nada más. Si pasa
  // de aquí con una parcial, es el resto de un cobro de Mi Hucha que KORUM pidió devolver (`REFUND_PENDING`).
  if (await applyConfirmedPartialRefundInTx(tx, contribution, notification, occurredAt)) return;
  assertMatchesCharge(contribution, notification, 'Reembolso', contribution.totalChargedCents - (await refundedPledgeFeeCents(tx, contribution.id)));
  // Un patrocinio reasignado (Sprint 4.2d) no sigue el camino «ya liquidada»: su dinero puede estar en la bolsa o en otras campañas, y sale de allí.
  if (contribution.status === 'COMPLETED' && isSettled(contribution.initiative.payout?.status) && !(await isMovedSponsorship(tx, contribution))) {
    await tx.contribution.update({ where: { id: contribution.id }, data: { status: 'REFUNDED', refundCause: 'PAYMENT_PROVIDER', refundedCents: contribution.totalChargedCents, refundedAt: occurredAt } });
    // Ya liquidada, el aforo no se recalcula; pero el pase de quien ha recuperado su dinero deja de valer.
    await revokePassInTx(tx, contribution.id, occurredAt);
    // Antes de apagar la bolsa: el asiento necesita su sobrante tal como está.
    // Aquí el cobro no tiene ninguna devolución parcial viva: un aviso por el resto de un cobro con la gestión de Mi Hucha ya devuelta, o con vales devueltos,
    // no llega (`applyConfirmedPartialRefundInTx` lo manda a revisar a mano mientras el cobro siga `COMPLETED`). Así que el asiento es siempre por el cobro entero.
    const lines = await withFeeUndone(tx, contribution, await korumLossLines(tx, contribution));
    await markSponsorRefunded(tx, contribution, occurredAt);
    await rectifySponsorFeeAfterReversal(tx, contribution, 'REFUND', invoicing, occurredAt);
    await postJournal(tx, {
      idempotencyKey: `payment:refund-after-settlement:${contribution.id}`,
      kind: 'ESCROW_REFUND_DONOR',
      description: `Reembolso tras liquidar de ${notification.order}: lo asume KORUM`,
      organizationId: contribution.organizationId,
      initiativeId: contribution.initiativeId,
      contributionId: contribution.id,
      paycometReference: notification.order,
      occurredAt,
      createdById: 'webhook',
      lines
    });
    await syncPurchaseInvoiceInTx(tx, contribution.id, occurredAt, { mayIssue: false, ...(invoicing ? { invoicing } : {}) });
    // También esta devolución la cobra PAYCOMET (Sprint 5.20a3, decisión 175).
    await postRefundFeeInTx(tx, { contributionId: contribution.id, organizationId: contribution.organizationId, initiativeId: contribution.initiativeId, order: notification.order, partial: false, occurredAt });
    await queueRefundIssued(tx, contribution.id);
    await tx.auditLog.create({
      data: { actorType: 'WEBHOOK', organizationId: contribution.organizationId, action: 'payment.refund_after_settlement', targetType: 'Contribution', targetId: String(contribution.id), metadataJson: { amountCents: contribution.totalChargedCents } }
    });
    return;
  }
  if (contribution.status === 'COMPLETED') {
    await approveRefundInTx(tx, contribution.id, { cause: 'PAYMENT_PROVIDER', at: laterOf(occurredAt) });
    // Una devolución hecha fuera del rechazo del comercio (desde el panel de Paycomet) también anula la factura del fee.
    await rectifySponsorFeeAfterReversal(tx, contribution, 'REFUND', invoicing, occurredAt);
  }
  await settleRefundInTx(tx, contribution.id, occurredAt);
}

/**
 * Contracargo: asiento, estado `CHARGEBACK` y progreso recalculado, según dónde esté el dinero. Repetirlo no hace nada.
 *
 * Lo que ya no estaba en la hucha (liquidado a la entidad, o ya devuelto) **no se asume al momento** (Sprint 5.19b, decisión 53): queda en
 * `CHARGEBACKS_IN_REVIEW` y abre un caso que el Super-Admin cierra (`chargeback-review.ts`). La tasa de PAYCOMET se asienta con cada contracargo.
 */
export async function applyChargebackInTx(tx: Db, notification: PaymentNotification, occurredAt: Date): Promise<boolean> {
  const { order } = notification;
  const contribution = await loadLockedContribution(tx, { paycometOrder: order });
  if (!contribution) throw new PaymentReconciliationError(`Contracargo de un cobro desconocido: ${order}`);
  await assertNoPartialRefund(tx, contribution.id, order, 'Contracargo');
  assertMatchesCharge(contribution, notification, 'Contracargo');
  if (contribution.status !== 'COMPLETED' && contribution.status !== 'REFUND_PENDING' && contribution.status !== 'REFUNDED') return false;
  await tx.contribution.update({ where: { id: contribution.id }, data: { status: 'CHARGEBACK', refundSendingAt: null } });

  // Reasignado (Sprint 4.2d): la liquidación del origen no decide nada; el asiento sale de donde esté cada parte del dinero y lo ya liquidado es pérdida.
  const settled = isSettled(contribution.initiative.payout?.status) && !(await isMovedSponsorship(tx, contribution));
  const mode: ChargebackMode = contribution.status === 'REFUND_PENDING' ? 'REFUND_PENDING' : contribution.status === 'REFUNDED' || settled ? 'KORUM_LOSS' : 'IN_ESCROW';
  const payin = mode === 'IN_ESCROW' ? await payinLinesOf(tx, contribution, laterOf(occurredAt)) : { lines: [], poolReleasedCents: 0 };
  // Sin la hucha, lo asume KORUM; pero el sobrante de una bolsa Matching 2x sigue en la bolsa y sale de ella (antes de apagarla).
  const lossLines = mode === 'KORUM_LOSS' ? await korumLossLines(tx, contribution) : null;
  const review = toReviewLines(lossLines ?? chargebackLines(mode, payin.lines, contribution.organizationId, contribution.totalChargedCents), contribution.organizationId);
  await postJournal(tx, {
    idempotencyKey: `payment:chargeback:${contribution.id}`,
    kind: 'CHARGEBACK',
    description: `Contracargo de ${order}`,
    organizationId: contribution.organizationId,
    initiativeId: contribution.initiativeId,
    contributionId: contribution.id,
    paycometReference: order,
    occurredAt,
    createdById: 'webhook',
    lines: review.lines
  });
  // Con el dinero aún en la hucha, el contracargo deshace la venta: su factura simplificada se rectifica. Si ya se liquidó, espera al cierre del caso (N41).
  await syncPurchaseInvoiceInTx(tx, contribution.id, occurredAt, { mayIssue: false });
  if (mode === 'IN_ESCROW') await removeFromInitiative(tx, contribution, laterOf(occurredAt), payin);
  else {
    await revokePassInTx(tx, contribution.id, occurredAt);
    await markSponsorRefunded(tx, contribution, occurredAt);
  }
  // La factura de la gestión de un comercio con contracargo la decide el Super-Admin en su alerta (decisión 182). Si el cobro ya se había devuelto, su gestión ya
  // salió del libro con la devolución: su rectificativa sigue siendo la de la devolución, que la tarea de facturas reintenta sola si quedó pendiente.
  await rectifySponsorFeeAfterReversal(tx, contribution, contribution.status === 'COMPLETED' ? 'CHARGEBACK' : 'REFUND', undefined, occurredAt);
  await tx.auditLog.create({
    data: { actorType: 'WEBHOOK', organizationId: contribution.organizationId, action: 'payment.chargeback', targetType: 'Contribution', targetId: String(contribution.id), metadataJson: { mode, amountCents: notification.amountCents, initiativeId: contribution.initiativeId, inReviewCents: review.inReviewCents } }
  });
  const feeCents = await postChargebackFeeInTx(tx, contribution, occurredAt);
  if (review.inReviewCents > 0) {
    // Se abre con la hora de proceso (no la del banco, que puede venir desfasada): el cierre siempre es posterior.
    await openChargebackCaseInTx(tx, { contribution, kind: contribution.status === 'REFUNDED' ? 'ALREADY_REFUNDED' : 'SETTLED', inReviewCents: review.inReviewCents, fromEscrow: mode === 'IN_ESCROW', feeCents, at: new Date() });
  }
  return true;
}
