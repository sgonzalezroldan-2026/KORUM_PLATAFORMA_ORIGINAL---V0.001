import { releaseInitiativeQuotas } from '@/core/finance/quota-reservation';
import { revokeOpenChallenges } from '@/core/security/double-check-email';
import type { Db } from '@/lib/db';
import { recordStatusChange } from '@/services/audit/status-change-audit';
import { queueSupporterBroadcast } from '@/services/notifications/supporter-broadcast';
import { EventScheduleError } from '@/core/ticketing/event-schedule-rules';
import { VoucherSaleChangeError } from '@/core/ticketing/voucher-lifecycle-rules';
import { cancelEventInTx } from '@/services/ticketing/event-schedule.service';
import { cancelVoucherSaleInTx } from '@/services/ticketing/voucher-sale.service';
import { payoutHasLeft } from '@/core/payouts/payout-status';

/**
 * Devolver el dinero de una campaña suspendida (Sprint 5.10d, decisión 97), dentro de la transacción de la decisión. Se reutiliza el camino de siempre de cada
 * formato, con el motivo `SUSPENSION_REFUND`:
 *
 * - **Campaña de presupuesto** recaudando, conseguida sin liquidar o vencida: el Auto-Impulso vuelve a KORUM y la campaña pasa a `REFUNDING`; la tarea
 *   `MASS_REFUND` devuelve el 100 % de cada aportación a su medio de pago, los comercios siguen la regla de la entidad y, al terminar, los cupos vuelven. Sin nada
 *   aportado, se cierra (`CANCELLED`) con sus cupos de vuelta.
 * - **Evento con entradas:** la cancelación de la entidad (`cancelEventInTx`): el 100 % de cada compra.
 * - **Venta de vales:** la cancelación de la entidad (`cancelVoucherSaleInTx`): lo no gastado vuelve a cada persona y lo gastado se liquida a la entidad
 *   (decisión 69), así que esa parte queda liberada para su liquidación.
 *
 * Nunca con la liquidación aprobada o enviada: ese dinero ya no está entero en la hucha. Una liquidación que esperaba firmas deja de poder firmarse.
 */

export type SuspendedRefundOutcome = 'REFUNDING' | 'CANCELLED' | 'GOAL_REACHED' | 'UNCHANGED';

export class SuspendedFundsError extends Error {
  constructor(readonly reason: 'ALREADY_SETTLED' | 'NOT_REFUNDABLE') {
    super(`No se puede devolver el dinero de esta campaña: ${reason}`);
    this.name = 'SuspendedFundsError';
  }
}

/** Estados en los que el dinero de una campaña suspendida aún puede devolverse (los mismos que vigila la ventana de 90 días). */
export const REFUNDABLE_SUSPENDED_STATUSES = ['FUNDRAISING', 'GOAL_REACHED', 'EXPIRED'] as const;

/**
 * ¿Se puede dejar que la entidad liquide esta campaña? (auditoría financiera del 5.10d, H2). Solo si de verdad llegará a liquidarse: una campaña de presupuesto ya
 * conseguida, o un evento o una venta de vales, que pasan a liquidables al llegar su fecha. Una campaña de presupuesto recaudando o vencida no: su dinero solo puede
 * devolverse (o votarse un proyecto más pequeño, que la suspensión para), y liberarla lo dejaría sin salida.
 */
export function isReleasable(initiative: { format: string; status: string }): boolean {
  if (initiative.format === 'TICKETING') return initiative.status === 'FUNDRAISING' || initiative.status === 'GOAL_REACHED';
  return initiative.status === 'GOAL_REACHED';
}

/**
 * Lo decidido sobre el dinero de una campaña es de cada suspensión (auditoría financiera del 5.10d, S1): una liberación tomada con una suspensión no vale para otra que
 * llegue después (quizá por fraude), que vuelve a dejar la campaña sin decidir. Al decidir se escribe una fila por cada suspensión activa que cubre la campaña en ese
 * momento (la suya y la de toda la entidad), así que se decide una sola vez para todas las que ya existen.
 */
export const undecidedUnder = (suspensionIds: readonly number[]) => ({ OR: suspensionIds.map((suspensionId) => ({ suspensionFunds: { none: { suspensionId } } })) });

/**
 * Campañas de presupuesto liberadas que ya no llegarán a liquidarse (auditoría financiera del 5.10d, R1): un contracargo las devolvió a recaudar y quizá vencieron.
 * Su liberación ya no sirve: se pueden devolver (el Super-Admin o, el día 78, la plataforma), sin reescribir lo decidido.
 */
export const staleReleaseWhere = (suspensionIds: readonly number[]) => ({
  format: 'BUDGET' as const,
  status: { in: ['FUNDRAISING' as const, 'EXPIRED' as const] },
  suspensionFunds: { some: { suspensionId: { in: [...suspensionIds] }, choice: 'RELEASE' as const } },
  OR: [{ payout: { is: null } }, { payout: { is: { status: 'PENDING_DOUBLE_CHECK' as const } } }]
});

/** Las suspensiones activas que cubren la campaña: la suya y la de toda su entidad. */
export async function coveringSuspensionIds(db: Db, organizationId: string, initiativeId: number): Promise<number[]> {
  const rows = await db.organizationSuspension.findMany({ where: { organizationId, liftedAt: null, OR: [{ initiativeId: null }, { initiativeId }] }, orderBy: { id: 'asc' }, select: { id: true } });
  return rows.map((row) => row.id);
}

/**
 * Escribe lo decidido en cada suspensión activa que cubre la campaña y aún no lo tiene (lo ya decidido no se reescribe). Devuelve cuántas filas ha escrito. Se llama con
 * la entidad bloqueada: dos decisiones a la vez no se cruzan.
 */
export async function recordFundsDecision(tx: Db, input: { organizationId: string; initiativeId: number; choice: 'REFUND' | 'RELEASE'; decidedById: string | null; now: Date }): Promise<number> {
  const covering = await coveringSuspensionIds(tx, input.organizationId, input.initiativeId);
  const decided = await tx.suspensionFundsDecision.findMany({ where: { initiativeId: input.initiativeId, suspensionId: { in: covering } }, select: { suspensionId: true } });
  const done = new Set(decided.map((row) => row.suspensionId));
  const missing = covering.filter((id) => !done.has(id));
  for (const suspensionId of missing) {
    await tx.suspensionFundsDecision.create({ data: { suspensionId, initiativeId: input.initiativeId, choice: input.choice, decidedById: input.decidedById, decidedAt: input.now } });
  }
  return missing.length;
}

/** Liquidaciones ya aprobadas o en envío: su dinero ya está en lo debido a la entidad; solo pueden liberarse, y solo hacia la propia entidad (H3). */
export const SETTLING_PAYOUT_STATUSES = ['APPROVED', 'PROCESSING', 'FAILED'] as const;

export async function refundSuspendedInitiativeInTx(tx: Db, initiativeId: number, actorUserId: string | null, now: Date): Promise<SuspendedRefundOutcome> {
  // La fila de la iniciativa, bloqueada: un cobro, un contracargo o el vencimiento que lleguen a la vez esperan.
  await tx.initiative.updateMany({ where: { id: initiativeId }, data: { ticketsHeld: { increment: 0 } } });
  const initiative = await tx.initiative.findUniqueOrThrow({
    where: { id: initiativeId },
    select: { id: true, organizationId: true, format: true, ticketSubtype: true, status: true, raisedCents: true, selfBoostCents: true, voucherCancelledAt: true, voucherValidUntil: true, payout: { select: { id: true, status: true } } }
  });
  if (payoutHasLeft(initiative.payout?.status)) throw new SuspendedFundsError('ALREADY_SETTLED');
  if (!(REFUNDABLE_SUSPENDED_STATUSES as readonly string[]).includes(initiative.status)) return 'UNCHANGED';
  // Nadie firma ya la liquidación que esperaba: se anulan sus enlaces de firma.
  if (initiative.payout) await revokeOpenChallenges(tx, { targetType: 'ESCROW_PAYOUT', payoutId: initiative.payout.id }, now);

  const { organizationId } = initiative;
  if (initiative.format === 'TICKETING' && initiative.ticketSubtype === 'VOUCHER') {
    // Ya cancelada o con los vales caducados no queda nada que devolver: lo gastado se liquida a la entidad (decisión 69), que la decisión ya deja hacer.
    if (initiative.voucherCancelledAt !== null || initiative.voucherValidUntil === null || initiative.voucherValidUntil.getTime() <= now.getTime()) return 'UNCHANGED';
    const receipt = await asRefundError(() => cancelVoucherSaleInTx(tx, initiativeId, organizationId, { actorUserId, now, reason: 'SUSPENSION_REFUND' }));
    return receipt.status === 'GOAL_REACHED' || receipt.status === 'CANCELLED' ? receipt.status : 'UNCHANGED';
  }
  if (initiative.format === 'TICKETING') {
    if (initiative.status === 'EXPIRED') throw new SuspendedFundsError('NOT_REFUNDABLE');
    const receipt = await asRefundError(() => cancelEventInTx(tx, initiativeId, organizationId, { actorUserId, now, reason: 'SUSPENSION_REFUND' }));
    return receipt.status === 'REFUNDING' || receipt.status === 'CANCELLED' ? receipt.status : 'UNCHANGED';
  }

  // Campaña de presupuesto.
  const paid = await tx.contribution.count({ where: { initiativeId, status: { in: ['COMPLETED', 'REFUND_PENDING'] }, type: { not: 'SELF_BOOST' } } });
  const to = initiative.raisedCents > 0 || paid > 0 ? 'REFUNDING' : 'CANCELLED';
  // Ya no se consigue: la bonificación del Auto-Impulso aplicada al cerrar (Sprint 5.21, decisión 239), si la tenía, se quita (no hay comisión que bonificar).
  const { count } = await tx.initiative.updateMany({ where: { id: initiativeId, status: initiative.status }, data: { status: to, selfBoostCents: 0, selfBoostAppliedAt: null } });
  if (count !== 1) throw new SuspendedFundsError('NOT_REFUNDABLE');
  await recordStatusChange(tx, { initiativeId, organizationId, from: initiative.status as 'FUNDRAISING' | 'GOAL_REACHED' | 'EXPIRED', to, reason: 'SUSPENSION_REFUND', actorUserId });
  if (initiative.selfBoostCents > 0) {
    await tx.auditLog.create({
      data: { actorType: actorUserId ? 'USER' : 'SYSTEM', actorUserId, organizationId, action: 'selfboost.withdrawn', targetType: 'Initiative', targetId: String(initiativeId), metadataJson: { amountCents: initiative.selfBoostCents, raisedCents: initiative.raisedCents, bySuspension: true } }
    });
  }
  if (to === 'CANCELLED') await releaseInitiativeQuotas(tx, initiativeId);
  else await queueSupporterBroadcast(tx, initiativeId, 'initiative.refundingSupporter', now);
  return to;
}

/** Un rechazo de la cancelación de siempre (evento o venta en un estado que no se cambia) se dice como «no se puede devolver», no como un fallo sin traducir. */
async function asRefundError<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof VoucherSaleChangeError || error instanceof EventScheduleError) throw new SuspendedFundsError('NOT_REFUNDABLE');
    throw error;
  }
}
