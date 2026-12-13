import { postJournal, reverseJournal } from '@/core/finance/ledger.service';
import { refundClaimReleasableUntil } from '@/core/finance/refund-costs';
import { syncPurchaseInvoiceInTx } from '@/services/invoicing/purchase-invoices';
import { PLEDGE_FEE_REASON } from '@/core/finance/partial-refund-review-rules';
import type { JournalLine } from '@/core/finance/ledger-accounts';
import { PAYIN_KINDS, refundApprovalLines, refundExecutionLines } from '@/core/finance/payment-journals';
import { syncHeldEvent } from '@/core/ticketing/held-event';
import { isGoalMet } from '@/core/ticketing/ticket-goal';
import { revokePassInTx } from '@/core/ticketing/ticket-issuance';
import { inTransaction, type Db } from '@/lib/db';
import { queueRefundIssued } from '@/services/email/outbox-writers';
import { rescaleResizedAfterLoss } from '@/services/resize/resized-loss';
import { refreshSponsorCategory } from '@/services/sponsors/sponsor-category';
import { placeEntityVatLines } from './entity-vat-reversals';
import { applyMovedUndo, movedPayinLines } from './moved-sponsor-reversals';
import { PaymentProviderError, type PaymentProvider } from './payment-provider';
import { retireMatchingPool, splitReleasedPool, type PayinToUndo } from './sponsor-reversals';
import { recordStatusChange } from '@/services/audit/status-change-audit';
import type { RefundCause } from '@/generated/prisma/enums';
import { closedInitiativeRefundCause, postRefundFeeInTx } from './refund-fee';
import { payoutHasLeft } from '@/core/payouts/payout-status';

/**
 * Lo que deshace un cobro: reembolsos al medio de pago original y contracargos (Regla 02 §7). El reembolso devuelve siempre el 100 % de
 * lo cobrado y solo al cobro original: el destino no es un dato que nadie pueda indicar (QA-P02). Toda decisión sobre dónde está el
 * dinero se toma con la fila de la iniciativa bloqueada, para que un contracargo y una aprobación simultáneos no se pisen.
 */

export class RefundNotAllowedError extends Error {
  constructor(contributionId: number, reason: string) {
    super(`La aportación ${contributionId} no se puede reembolsar: ${reason}.`);
    this.name = 'RefundNotAllowedError';
  }
}

export class PaymentReconciliationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PaymentReconciliationError';
  }
}

/**
 * La devolución parcial de la gestión de Mi Hucha (`PartialRefund.reason`, Sprint 5.15): la única tras la que un cobro aún se puede devolver entero (el resto).
 * Vive aquí y no en `partial-refunds.ts`, que importa este módulo: así no hay importaciones en círculo.
 */
export const PLEDGE_FEE_REFUND_REASON = PLEDGE_FEE_REASON;

/**
 * La devolución parcial de un cobro que sigue valiendo: una anulada por el Super-Admin (Sprint 5.19c) es como si no existiera, porque su contra-asiento ya deshizo la
 * aprobación y no se devolverá nunca. `null` si no la hay.
 *
 * Solo lo necesitan quienes leen el cobro mientras se anula: la anulación asienta en la misma transacción un aviso del cobro entero, que lo deja contracargado o
 * devuelto. Así, tras confirmarse, el cobro de una anulada nunca sigue `COMPLETED`, y los lectores que solo miran cobros completados (la liquidación, el certificado,
 * la salud de precios) no tienen que distinguirla.
 */
export function liveRefundOf(tx: Db, contributionId: number): Promise<{ reason: string; amountCents: number } | null> {
  return tx.partialRefund.findFirst({ where: { contributionId, status: { not: 'CANCELLED' } }, select: { reason: true, amountCents: true } });
}

/** El mensaje de un error que se puede guardar o enseñar: los propios, que no llevan datos de personas (recortados); de cualquier otro, su tipo. */
export const safeErrorMessage = (error: unknown, max: number = 500): string => (error instanceof PaymentReconciliationError ? error.message.slice(0, max) : error instanceof Error ? error.name : 'Error desconocido');

/**
 * Lo que queda por devolver de un cobro cuando ya se devolvió (o se va a devolver) su gestión de Mi Hucha: lo cobrado menos esa gestión. `null` si el cobro no
 * tiene ninguna devolución parcial; lanza si tiene una de vales, que no admite devolver el resto (lo gastado es de la entidad).
 */
async function refundRestOf(tx: Db, contribution: { id: number; totalChargedCents: number }): Promise<{ alreadyCents: number; restCents: number } | null> {
  const partial = await liveRefundOf(tx, contribution.id);
  if (!partial) return null;
  if (partial.reason !== PLEDGE_FEE_REFUND_REASON) throw new RefundNotAllowedError(contribution.id, 'ya se devolvió lo no gastado de esta compra');
  return { alreadyCents: partial.amountCents, restCents: contribution.totalChargedCents - partial.amountCents };
}

/**
 * La gestión de Mi Hucha ya devuelta (o aprobada para devolver) de un cobro en sus 14 días (Sprint 5.15): lo que una devolución completa posterior ya no
 * vuelve a devolver. `0` si no la hay (también si la parcial es de vales: esas no se devuelven enteras después).
 */
export async function refundedPledgeFeeCents(tx: Db, contributionId: number): Promise<number> {
  const partial = await liveRefundOf(tx, contributionId);
  return partial?.reason === PLEDGE_FEE_REFUND_REASON ? partial.amountCents : 0;
}

/** Las líneas del cobro sin la gestión de Mi Hucha que ya se devolvió (su base y, desde el Sprint 5.20a, su cuota de IVA): lo que queda por deshacer. */
function withoutRefundedFee(lines: readonly JournalLine[], feeCents: number, contributionId: number): JournalLine[] {
  if (feeCents === 0) return [...lines];
  let pending = feeCents;
  const result = lines.flatMap((line) => {
    if (pending === 0 || (line.account !== 'KORUM_REVENUE_TOPUP_FEE' && line.account !== 'TAX_PAYABLE_VAT') || line.direction !== 'CREDIT') return [line];
    const taken = Math.min(pending, line.amountCents);
    pending -= taken;
    return line.amountCents - taken > 0 ? [{ ...line, amountCents: line.amountCents - taken }] : [];
  });
  if (pending !== 0) throw new PaymentReconciliationError(`La gestión devuelta de la aportación ${contributionId} no cuadra con su cobro.`);
  return result;
}

/** Estados de iniciativa en los que se reembolsa: la campaña ha fallado o se ha cancelado. */
const REFUNDABLE_INITIATIVE_STATUSES = new Set(['REFUNDING', 'CANCELLED']);

/** Una liquidación aprobada ya vació la hucha, aunque su ejecución haya fallado y se vaya a reintentar. Una anulada (Sprint 5.20c3c) no: su campaña se devuelve. */
export const isSettled = (payoutStatus: string | undefined): boolean => payoutHasLeft(payoutStatus);

export type ContributionRow = NonNullable<Awaited<ReturnType<typeof loadContribution>>>;

function loadContribution(db: Db, where: { id: number } | { paycometOrder: string }) {
  return db.contribution.findUnique({ where, include: { initiative: { select: { status: true, format: true, goalCents: true, closesAt: true, closedEarlyAt: true, consolidatedAt: true, ticketSubtype: true, voucherValidUntil: true, voucherCancelledAt: true, selfBoostCents: true, payout: { select: { status: true } }, resizePoll: { select: { status: true } } } } } });
}

/** Bloquea la iniciativa del cobro y lo lee después: lo que se lea ya no puede cambiar hasta confirmar la transacción. */
export async function loadLockedContribution(tx: Db, where: { id: number } | { paycometOrder: string }): Promise<ContributionRow | null> {
  const reference = await tx.contribution.findUnique({ where, select: { initiativeId: true } });
  if (!reference) return null;
  await tx.initiative.update({ where: { id: reference.initiativeId }, data: { updatedAt: new Date() } });
  return loadContribution(tx, where);
}

/** Los apuntes del asiento del cobro tal como se escribieron (cuenta, sentido e importe), sin recolocar nada. Vacío si el cobro aún no tiene asiento. */
export async function payinEntriesOf(db: Db, contributionId: number): Promise<Array<Pick<JournalLine, 'account' | 'direction' | 'amountCents'>>> {
  const journal = await db.ledgerJournal.findFirst({ where: { contributionId, kind: { in: [...PAYIN_KINDS] } }, select: { entries: { select: { account: true, direction: true, amountCents: true } } } });
  return journal?.entries ?? [];
}

/**
 * Lo que se deshace de un cobro: sus líneas al haber, con la bolsa Matching 2x en parte liberada separada (`splitReleasedPool`) y, si el comercio ya
 * movió su dinero (reasignado o en la bolsa, Sprint 4.2d), la línea del nivel repartida según dónde está ahora (`movedPayinLines`).
 */
export async function payinLinesOf(db: Db, contribution: ContributionRow, now: Date = new Date()): Promise<PayinToUndo> {
  const journal = await db.ledgerJournal.findFirst({ where: { contributionId: contribution.id, kind: { in: [...PAYIN_KINDS] } }, include: { entries: true } });
  if (!journal) throw new PaymentReconciliationError(`El cobro ${contribution.paycometOrder ?? contribution.id} no tiene asiento: no se puede deshacer.`);
  const lines: JournalLine[] = journal.entries.map((entry) => ({
    account: entry.account,
    direction: entry.direction,
    amountCents: entry.amountCents,
    organizationId: entry.organizationId,
    initiativeId: entry.initiativeId,
    userId: entry.userId,
    sponsorId: entry.sponsorId
  }));
  // El IVA de la entidad (modo publicidad, Sprint 5.16a) ya no está en la espera si la entidad lo admitió: sale de donde esté hoy.
  const placed = await placeEntityVatLines(db, lines);
  const moved = await movedPayinLines(db, contribution, placed, now);
  if (!moved) return splitReleasedPool(db, placed);
  const origin = await splitReleasedPool(db, moved.originLines);
  return { lines: [...moved.lines, ...origin.lines], poolReleasedCents: origin.poolReleasedCents, moved: moved.undo };
}

/**
 * Si la donación liberó bolsa Matching, ese bonus deja de existir: vuelve a la bolsa y se anula su asiento. Si el comercio de la bolsa ya no está
 * aprobado (se le devolvió o hubo contracargo), lo liberado ya salió de la hucha con su devolución: no vuelve a ninguna bolsa ni se resta dos veces.
 */
async function undoMatchingBonus(tx: Db, contribution: ContributionRow): Promise<number> {
  if (contribution.matchedBonusCents === 0 || !contribution.paycometOrder) return 0;
  const release = await tx.contribution.findUnique({ where: { paycometOrder: `${contribution.paycometOrder}-match` } });
  if (!release || release.status !== 'COMPLETED') return 0;
  const journal = await tx.ledgerJournal.findFirst({ where: { contributionId: release.id, kind: 'MATCHING_RELEASE' }, select: { id: true, entries: { where: { account: 'MATCHING_POOL' }, select: { sponsorId: true } } } });
  if (!journal) throw new PaymentReconciliationError(`La liberación de bolsa de ${contribution.paycometOrder} no tiene asiento.`);
  const poolSponsorId = journal.entries[0]?.sponsorId;
  const poolSponsor = poolSponsorId
    ? await tx.sponsor.findUnique({ where: { id: poolSponsorId }, select: { id: true, organizationId: true, status: true, reassignedCents: true, amountCents: true, creditPoolAt: true } })
    : null;
  const moved = poolSponsor !== null && poolSponsor.reassignedCents > 0;
  if (!poolSponsor || (poolSponsor.status !== 'APPROVED' && !(moved && poolSponsor.status === 'CREDIT_POOL'))) return 0;
  await reverseJournal(tx, { journalId: journal.id, idempotencyKey: `payment:matching-undo:${release.id}`, description: `Anulación del bonus Matching 2x de ${contribution.paycometOrder}`, createdById: 'system' });
  await tx.contribution.update({ where: { id: release.id }, data: { status: 'REFUNDED', refundedCents: release.amountCents, refundedAt: new Date() } });
  if (!moved) {
    await tx.initiative.update({ where: { id: contribution.initiativeId }, data: { matchingPoolRemainingCents: { increment: release.amountCents } } });
    return release.amountCents;
  }
  // La bolsa ya salió de la campaña (reasignada, Sprint 4.2d; auditoría financiera N1): el bonus que vuelve no se queda en una bolsa apagada, sigue al
  // comercio a su bolsa de reasignación y la tarea lo coloca con la regla de la entidad.
  const amount = Math.min(release.amountCents, poolSponsor.amountCents - poolSponsor.reassignedCents);
  if (amount > 0) {
    await postJournal(tx, {
      idempotencyKey: `sponsor:to-pool:release:${release.id}`,
      kind: 'CREDIT_POOL_TRANSFER',
      description: `Bonus Matching 2x devuelto a la bolsa de reasignación del comercio ${poolSponsor.id}`,
      organizationId: poolSponsor.organizationId,
      initiativeId: contribution.initiativeId,
      createdById: 'system',
      lines: [
        { account: 'MATCHING_POOL', direction: 'DEBIT', amountCents: amount, organizationId: poolSponsor.organizationId, initiativeId: contribution.initiativeId, sponsorId: poolSponsor.id },
        { account: 'SPONSOR_CREDIT_POOL', direction: 'CREDIT', amountCents: amount, organizationId: poolSponsor.organizationId, sponsorId: poolSponsor.id }
      ]
    });
    await tx.sponsor.update({ where: { id: poolSponsor.id }, data: { reassignedCents: { increment: amount }, status: 'CREDIT_POOL', creditPoolAt: poolSponsor.creditPoolAt ?? new Date() } });
  }
  return release.amountCents;
}

/**
 * Quita el cobro de los contadores de la iniciativa, en la misma transacción que su asiento. Si baja de la meta antes de liquidar,
 * vuelve a recaudar: la liquidación pendiente no se aprobará porque ya no cuadra. No se reabre un evento de taquilla cuya fecha ya pasó (`at` es el momento del
 * cobro deshecho): ya no puede revender, y `CAMPAIGN_EXPIRY` acabaría devolviendo el dinero a quienes asistieron (decisión del 01-11-2026). Ni una campaña
 * redimensionada por votación (Sprint 4.4b): su fecha ya pasó y la votación ya decidió; se liquida lo que queda.
 */
/**
 * Vales que aún cuentan como vendidos de una compra cuyo pase ya anuló una devolución de lo no gastado (Sprint 5.14c): los gastados, que esa devolución no quitó.
 * Solo se llega aquí deshaciendo el cobro entero tras anular esa devolución en la consola (Sprint 5.19c). 0 si el pase no lo anuló una devolución parcial.
 */
async function spentAfterPartialRefund(tx: Db, contributionId: number): Promise<number> {
  const [pass, partial] = [await tx.ticketPass.findUnique({ where: { contributionId }, select: { quantity: true, revokedAt: true } }), await tx.partialRefund.findUnique({ where: { contributionId }, select: { vouchers: true } })];
  return pass?.revokedAt && partial && partial.vouchers > 0 ? pass.quantity - partial.vouchers : 0;
}

export async function removeFromInitiative(tx: Db, contribution: ContributionRow, at: Date, payin: Pick<PayinToUndo, 'poolReleasedCents' | 'moved'> = { poolReleasedCents: 0 }): Promise<void> {
  const bonusCents = await undoMatchingBonus(tx, contribution);
  const releasedTickets = (await revokePassInTx(tx, contribution.id, at)) || (contribution.type === 'TICKET' ? await spentAfterPartialRefund(tx, contribution.id) : 0);
  let leavesRaised = contribution.amountCents + bonusCents;
  let leavesCount = 1;
  if (contribution.type === 'SPONSORSHIP' && contribution.sponsorId) {
    const sponsor = await tx.sponsor.findUniqueOrThrow({ where: { id: contribution.sponsorId }, select: { id: true, isMatchingPool: true, status: true, amplifiesId: true, expiresAt: true } });
    // Una renovación pagada dos veces que aún esperaba sus 14 días (Sprint 5.16c) deja de esperar: devuelta o contracargada, ya no hay nada retenido. Y su distintivo
    // termina hoy: el año de conservación de su contacto cuenta desde aquí (tabla de plazos §3.8).
    await tx.sponsor.update({ where: { id: contribution.sponsorId }, data: { status: 'REFUNDED', creditPoolAt: null, duplicateHeldUntil: null, expiresAt: new Date(Math.min(sponsor.expiresAt.getTime(), at.getTime())) } });
    // Una ampliación deshecha deja de sumar a la categoría de su año (Sprint 5.16a).
    if (sponsor.amplifiesId !== null) await refreshSponsorCategory(tx, sponsor.amplifiesId);
    if (payin.moved) {
      // Reasignado (Sprint 4.2d): el origen solo pierde lo que aún tenía (lo liberado de su bolsa) y las otras campañas, lo suyo.
      leavesRaised = payin.poolReleasedCents;
      leavesCount = payin.moved.originCounted ? 1 : 0;
      await applyMovedUndo(tx, payin.moved, at);
      if (sponsor.isMatchingPool) await retireMatchingPool(tx, sponsor, contribution.initiativeId, at);
    } else if (sponsor.isMatchingPool) {
      // De una bolsa Matching 2x solo había sumado a lo recaudado lo ya liberado. Se apaga: ninguna donación posterior la buscará.
      leavesRaised = payin.poolReleasedCents;
      await retireMatchingPool(tx, sponsor, contribution.initiativeId, at);
    }
  }
  const initiative = await tx.initiative.update({
    where: { id: contribution.initiativeId },
    // La parte que pasaba de la meta deja de ser reserva adicional del proyecto, con la pasarela que se le iba a descontar (Sprint 5.17b).
    data: {
      raisedCents: { decrement: leavesRaised },
      totalContributions: { decrement: leavesCount },
      ticketsSold: { decrement: releasedTickets },
      overGoalCents: { decrement: contribution.overGoalCents },
      overGoalGatewayCents: { decrement: contribution.overGoalGatewayCents }
    },
    select: { raisedCents: true, goalCents: true, selfBoostCents: true, status: true, format: true, closesAt: true, ticketsSold: true, ticketMax: true, resizePoll: { select: { status: true } } }
  });
  if (contribution.groupName) {
    await tx.initiativeCourseProgress.updateMany({ where: { initiativeId: contribution.initiativeId, groupName: contribution.groupName, familiesCount: { gt: 0 } }, data: { familiesCount: { decrement: 1 } } });
  }
  const eventAlreadyHeld = initiative.format === 'TICKETING' && initiative.closesAt <= at;
  const resized = initiative.resizePoll?.status === 'CLOSED_APPROVED';
  if (initiative.status === 'GOAL_REACHED' && !isGoalMet(initiative) && !eventAlreadyHeld && !resized) {
    // Una campaña que la entidad cerró antes de tiempo (Sprint 5.17b) vuelve a admitir pagos hasta su fecha: necesita lo que el contracargo le quitó.
    // La bonificación del Auto-Impulso aplicada al cerrar (Sprint 5.21, decisión 239) se quita: era lo que faltaba entonces. Sigue armado, así que la tarea de
    // vencimiento vuelve a mirar lo que falta ahora y, si cabe en el tope, la aplica de nuevo por ese importe; si no, la campaña vence como siempre.
    await tx.initiative.update({ where: { id: contribution.initiativeId }, data: { status: 'FUNDRAISING', stepIndex: 4, closedEarlyAt: null, selfBoostCents: 0, selfBoostAppliedAt: null } });
    await recordStatusChange(tx, { initiativeId: contribution.initiativeId, organizationId: contribution.organizationId, from: 'GOAL_REACHED', to: 'FUNDRAISING', reason: 'REOPENED_BY_REVERSAL' });
    if (initiative.selfBoostCents > 0) {
      await tx.auditLog.create({
        data: { actorType: 'SYSTEM', organizationId: contribution.organizationId, action: 'selfboost.withdrawn', targetType: 'Initiative', targetId: String(contribution.initiativeId), metadataJson: { amountCents: initiative.selfBoostCents, raisedCents: initiative.raisedCents, goalCents: initiative.goalCents } }
      });
    }
  }
  // Evento celebrado sin liquidar (Sprint 5.13): se liquida por lo vendido, y el mantenimiento sigue siendo proporcional a lo que queda.
  // Si se queda sin dinero, se cierra como un evento sin ventas y devuelve sus cupos (auditoría financiera del 5.13).
  if (eventAlreadyHeld) await syncHeldEvent(tx, contribution.initiativeId, at);
  // Redimensionada y sin liquidar: la meta y las comisiones bajan con lo que se pierde (auditoría financiera del 4.4b, H1).
  if (resized && initiative.status === 'GOAL_REACHED' && !isSettled(contribution.initiative.payout?.status)) await rescaleResizedAfterLoss(tx, contribution.initiativeId);
}

/**
 * Aprueba el reembolso dentro de la transacción de quien llama: asiento, contadores y estado. Repetirla no hace nada. Con `lateCharge`, el
 * cobro acaba de entrar y no formó parte de ninguna liquidación: se puede devolver aunque la iniciativa ya esté liquidada. `cause` es por qué se devuelve
 * (Sprint 5.20a3, decisión 177): se guarda en el cobro y el aviso de riesgo de la consola cuenta solo las que provoca la entidad o quien compra.
 */
export async function approveRefundInTx(tx: Db, contributionId: number, options: { cause: RefundCause; lateCharge?: boolean; at?: Date }): Promise<void> {
  const contribution = await loadLockedContribution(tx, { id: contributionId });
  if (!contribution) throw new RefundNotAllowedError(contributionId, 'no existe');
  if (contribution.status !== 'COMPLETED') return;
  const at = options.at ?? new Date();
  // Una compra de vales ya devuelta en parte (Sprint 5.14c) no se devuelve entera: lo que queda es lo gastado, que es de la entidad. Un cobro de Mi Hucha con
  // su gestión ya devuelta (Sprint 5.15) sí: se devuelve el resto.
  const rest = await refundRestOf(tx, contribution);
  const payin = await payinLinesOf(tx, contribution, at);
  // Un patrocinio reasignado no depende de que su campaña de origen esté liquidada: lo que salió con ella lo asume KORUM y el resto vuelve de donde está.
  if (!options.lateCharge && !payin.moved && isSettled(contribution.initiative.payout?.status)) throw new RefundNotAllowedError(contributionId, 'la iniciativa ya está liquidada');

  await tx.contribution.update({ where: { id: contributionId }, data: { status: 'REFUND_PENDING', refundCause: options.cause } });
  await postJournal(tx, {
    idempotencyKey: `payment:refund-approval:${contributionId}`,
    kind: 'ESCROW_REFUND_DONOR',
    description: `Reembolso aprobado de ${contribution.paycometOrder ?? contributionId}`,
    organizationId: contribution.organizationId,
    initiativeId: contribution.initiativeId,
    contributionId,
    paycometReference: contribution.paycometOrder,
    createdById: 'system',
    lines: refundApprovalLines(withoutRefundedFee(payin.lines, rest?.alreadyCents ?? 0, contributionId), contribution.organizationId, rest?.restCents ?? contribution.totalChargedCents)
  });
  await removeFromInitiative(tx, contribution, at, payin);
  // Lo que se devuelve de la gestión deshace su factura simplificada (rectificativa por diferencias, Sprint 5.20b).
  await syncPurchaseInvoiceInTx(tx, contributionId, at, { mayIssue: false });
}

/** Registra que el dinero ya ha vuelto al medio de pago. Idempotente: lo pueden avisar la respuesta de la API y el webhook. */
export async function settleRefundInTx(tx: Db, contributionId: number, occurredAt: Date): Promise<boolean> {
  const contribution = await tx.contribution.findUniqueOrThrow({ where: { id: contributionId } });
  // Lo que vuelve con esta devolución: todo lo cobrado, o el resto si su gestión de Mi Hucha ya se devolvió aparte.
  const feeCents = await refundedPledgeFeeCents(tx, contributionId);
  const amountCents = contribution.totalChargedCents - feeCents;
  const { count } = await tx.contribution.updateMany({
    where: { id: contributionId, status: 'REFUND_PENDING' },
    data: { status: 'REFUNDED', refundedCents: { increment: amountCents }, refundedAt: occurredAt, refundSendingAt: null }
  });
  if (count === 0) return false;
  await postJournal(tx, {
    idempotencyKey: `payment:refund-execution:${contributionId}`,
    kind: 'ESCROW_REFUND_DONOR',
    description: `Reembolso ejecutado de ${contribution.paycometOrder ?? contributionId}`,
    organizationId: contribution.organizationId,
    initiativeId: contribution.initiativeId,
    contributionId,
    paycometReference: contribution.paycometOrder,
    occurredAt,
    createdById: 'system',
    lines: refundExecutionLines(contribution.organizationId, amountCents)
  });
  // Lo que PAYCOMET cobre por devolver (Sprint 5.20a3, decisión 175), en la misma transacción y una sola vez.
  await postRefundFeeInTx(tx, { contributionId, organizationId: contribution.organizationId, initiativeId: contribution.initiativeId, order: contribution.paycometOrder, partial: false, occurredAt });
  await queueRefundIssued(tx, contributionId, feeCents > 0 ? { amountCents, variant: 'rest' } : {});
  return true;
}

/**
 * Paycomet confirma que una devolución falló: ya se puede volver a pedir. Solo si el fallo es posterior a la reserva, con 2 minutos de margen por si los dos relojes
 * no coinciden (N67): el aviso atrasado de un intento anterior no dice nada del intento en curso. Sin fecha, la reserva sigue y lo resuelve una persona.
 * Y solo la del **primer** intento (Sprint 5.11b, P18.7): en un reintento, el aviso podría ser del intento anterior aunque su hora parezca posterior (un reloj de
 * PAYCOMET adelantado), y soltar el que está en curso dejaría pedir una tercera devolución. Entonces la reserva se queda y la resuelve una persona (`REFUND_STUCK`).
 * Quién decide si el aviso es de esta devolución (por su importe, Sprint 5.11c, N141) es `clearFailedRefundClaimsInTx`, en `partial-refunds.ts`.
 */
export async function clearRefundClaimInTx(tx: Db, contributionId: number, occurredAt: Date): Promise<void> {
  await tx.contribution.updateMany({ where: { id: contributionId, status: 'REFUND_PENDING', refundSendingAt: { lte: refundClaimReleasableUntil(occurredAt) }, refundAttempts: { lte: 1 } }, data: { refundSendingAt: null } });
}

export type RefundOutcome = 'REFUNDED' | 'ALREADY_REFUNDED' | 'IN_PROGRESS' | 'REJECTED' | 'UNKNOWN';
export interface RefundResult {
  refunded: boolean;
  outcome: RefundOutcome;
  code?: string;
}

/**
 * Pide la devolución de un reembolso ya aprobado. Se reserva antes de llamar, así que dos ejecuciones no devuelven dos veces. Si Paycomet
 * la rechaza, se puede reintentar. Si se corta la conexión, no se sabe si se hizo y **no se reintenta**: queda reservada hasta que llegue
 * su notificación o una persona lo compruebe (`resolveUnknownRefund`).
 */
export async function executePendingRefund(db: Db, provider: PaymentProvider, contributionId: number, originalIp: string, now: Date = new Date()): Promise<RefundResult> {
  const contribution = await db.contribution.findUniqueOrThrow({ where: { id: contributionId } });
  if (contribution.status === 'REFUNDED') return { refunded: false, outcome: 'ALREADY_REFUNDED' };
  if (contribution.status !== 'REFUND_PENDING') throw new RefundNotAllowedError(contributionId, `está en estado ${contribution.status}`);
  if (!contribution.paycometOrder || !contribution.paycometAuthCode) throw new RefundNotAllowedError(contributionId, 'no tiene el cobro original');

  const claim = await db.contribution.updateMany({ where: { id: contributionId, status: 'REFUND_PENDING', refundSendingAt: null }, data: { refundSendingAt: now, refundAttempts: { increment: 1 } } });
  if (claim.count === 0) return { refunded: false, outcome: 'IN_PROGRESS' };
  // Tras devolver la gestión de Mi Hucha (Sprint 5.15), solo se pide el resto del cobro.
  const amountCents = contribution.totalChargedCents - (await refundedPledgeFeeCents(db, contributionId));

  const audit = (action: string, code: string) =>
    db.auditLog.create({ data: { actorType: 'SYSTEM', organizationId: contribution.organizationId, action, targetType: 'Contribution', targetId: String(contributionId), metadataJson: { code, amountCents } } });
  try {
    await provider.refund({ order: contribution.paycometOrder, authCode: contribution.paycometAuthCode, amountCents, originalIp });
  } catch (error) {
    if (!(error instanceof PaymentProviderError)) throw error;
    if (error.outcomeUnknown) {
      await audit('payment.refund_unknown', error.code);
      return { refunded: false, outcome: 'UNKNOWN', code: error.code };
    }
    await db.contribution.updateMany({ where: { id: contributionId, status: 'REFUND_PENDING' }, data: { refundSendingAt: null } });
    await audit('payment.refund_rejected', error.code);
    return { refunded: false, outcome: 'REJECTED', code: error.code };
  }
  await inTransaction(db, async (tx) => {
    await loadLockedContribution(tx, { id: contributionId });
    await settleRefundInTx(tx, contributionId, now);
  });
  return { refunded: true, outcome: 'REFUNDED' };
}

/** Reembolso completo de una donación o entrada de una campaña fallida o cancelada. Los patrocinios se reasignan, no se devuelven (Regla 02 §5). */
export async function refundContribution(db: Db, provider: PaymentProvider, contributionId: number, originalIp: string, now: Date = new Date()): Promise<RefundResult> {
  await inTransaction(db, async (tx) => {
    const contribution = await loadLockedContribution(tx, { id: contributionId });
    if (!contribution) throw new RefundNotAllowedError(contributionId, 'no existe');
    if (contribution.status === 'REFUND_PENDING' || contribution.status === 'REFUNDED') return;
    if (contribution.type !== 'DONATION' && contribution.type !== 'TICKET') throw new RefundNotAllowedError(contributionId, `las aportaciones de tipo ${contribution.type} no se reembolsan así`);
    if (!REFUNDABLE_INITIATIVE_STATUSES.has(contribution.initiative.status)) throw new RefundNotAllowedError(contributionId, `la iniciativa está en estado ${contribution.initiative.status}`);
    if (contribution.status !== 'COMPLETED') throw new RefundNotAllowedError(contributionId, `está en estado ${contribution.status}`);
    const cause = await closedInitiativeRefundCause(tx, { id: contribution.initiativeId, format: contribution.initiative.format, ticketSubtype: contribution.initiative.ticketSubtype });
    await approveRefundInTx(tx, contributionId, { cause, at: now });
  });
  return executePendingRefund(db, provider, contributionId, originalIp, now);
}
