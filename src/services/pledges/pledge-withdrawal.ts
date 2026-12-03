import { withinPledgeWithdrawal, withinPledgeWithdrawalOnDay } from '@/core/pledges/pledge-rules';
import { deleteCardsOf } from '@/core/privacy/erasure.service';
import type { Keyring } from '@/core/security/crypto';
import { inTransaction, type Db } from '@/lib/db';
import { reportError } from '@/lib/error-reporting';
import { writeAudit } from '@/services/audit/audit.service';
import { approvePledgeFeeRefundInTx, executePartialRefund } from '@/services/payments/partial-refunds';
import type { PaymentProvider } from '@/services/payments/payment-provider';

/**
 * Cancelar una aportación mensual de Mi Hucha con la regla de los 14 días (Sprint 5.15; decisiones 38, 106 y 107; condiciones de la aportación mensual §6 y §9):
 *
 * - **Quién la cancela:** la propia familia con un clic (\`BY_FAMILY\`), KORUM en su nombre porque lo pidió por email (\`WITHDRAWAL_REQUEST\`, con el día de ese
 *   email) o KORUM porque el Super-Admin apaga Mi Hucha (\`SERVICE_DISABLED\`). En los dos últimos casos se le avisa por email.
 * - **Qué se devuelve:** si la petición llega dentro de los 14 días desde el primer pago, la gestión de cada cobro hecho (en la práctica, el del primer mes),
 *   al mismo medio de pago. Nunca la donación: sigue en su campaña y vuelve entera si la campaña no se consigue.
 * - **Cómo:** en una transacción se cancela y se aprueban las devoluciones (con su asiento); después se borra la tarjeta y se piden a Paycomet. Lo que no salga
 *   en ese momento lo envía la tarea \`MASS_REFUND\`, como cualquier devolución parcial pendiente.
 *
 * Las iniciativas de los cobros se bloquean **antes** que la aportación: es el orden de la confirmación de un cobro, así que no se cruzan.
 */

export type PledgeCancelReason = 'BY_FAMILY' | 'WITHDRAWAL_REQUEST' | 'SERVICE_DISABLED';

export interface PledgeCancelInput {
  pledgeId: number;
  /** De quién es la aportación; obligatorio cuando cancela la propia familia (nunca se cancela la de otra persona). */
  userId?: string;
  reason: PledgeCancelReason;
  /** Cuándo pidió cancelar la persona (el clic) o, en un desistimiento por email, \`requestedDay\` (el día del email, en la hora de España). */
  requestedAt: Date;
  requestedDay?: string;
  now: Date;
  /** Super-Admin que actúa (desistimiento por email o Mi Hucha apagada), para la auditoría. */
  actorUserId?: string;
}

export interface PledgeCancelOutcome {
  organizationId: string | null;
  /** Gestión que se devuelve (0 fuera de los 14 días). */
  feeRefundCents: number;
  /** Cobros con su gestión aprobada para devolver: los envía \`sendPledgeFeeRefunds\` o, si no, \`MASS_REFUND\`. */
  refundContributionIds: number[];
  /** Cobros hechos después del día del email de desistimiento (solo \`WITHDRAWAL_REQUEST\`): su donación no vuelve sola; lo revisa el Super-Admin. */
  chargesAfterRequest: number;
}

const LIVE = ['ACTIVE', 'PAUSED'] as const;
/** Al apagar Mi Hucha también se cancela el alta que espera su primer pago: si ese pago aún entrara, cuenta como donación y la tarjeta se borra. */
const LIVE_OR_PENDING = ['ACTIVE', 'PAUSED', 'PENDING'] as const;

export async function cancelPledgeInTx(tx: Db, input: PledgeCancelInput): Promise<PledgeCancelOutcome | null> {
  const statuses = input.reason === 'SERVICE_DISABLED' ? LIVE_OR_PENDING : LIVE;
  const where = { id: input.pledgeId, status: { in: [...statuses] }, ...(input.userId ? { userId: input.userId } : {}) };
  const pledge = await tx.walletSubscription.findFirst({ where, select: { userId: true, organizationId: true, activatedAt: true } });
  if (!pledge) return null;
  const within = input.requestedDay !== undefined ? withinPledgeWithdrawalOnDay(pledge.activatedAt, input.requestedDay) : withinPledgeWithdrawal(pledge.activatedAt, input.requestedAt);
  const charges = within ? await tx.contribution.findMany({ where: { walletSubscriptionId: input.pledgeId, status: 'COMPLETED' }, orderBy: { id: 'asc' }, select: { id: true, initiativeId: true, createdAt: true } }) : [];
  for (const initiativeId of [...new Set(charges.map((charge) => charge.initiativeId))].sort((a, b) => a - b)) {
    await tx.initiative.update({ where: { id: initiativeId }, data: { updatedAt: input.now } });
  }
  const { count } = await tx.walletSubscription.updateMany({ where, data: { status: 'CANCELLED', statusReason: input.reason, statusChangedAt: input.now } });
  if (count === 0) return null;

  let feeRefundCents = 0;
  const refundContributionIds: number[] = [];
  for (const charge of charges) {
    const approved = await approvePledgeFeeRefundInTx(tx, charge.id, input.now, { causedByKorum: input.reason === 'SERVICE_DISABLED' });
    if (!approved) continue;
    feeRefundCents += approved.amountCents;
    refundContributionIds.push(charge.id);
  }
  // Un cobro posterior al día del email no debió hacerse: se dice al Super-Admin para que lo revise con la persona.
  const chargesAfterRequest = input.requestedDay !== undefined ? await tx.contribution.count({ where: { walletSubscriptionId: input.pledgeId, status: 'COMPLETED', createdAt: { gt: endOfMadridDay(input.requestedDay) } } }) : 0;

  await writeAudit(tx, {
    // La familia, o el Super-Admin que actúa; al apagar Mi Hucha desde una tarea, el sistema.
    actorType: input.actorUserId || input.reason === 'BY_FAMILY' ? 'USER' : 'SYSTEM',
    actorUserId: input.actorUserId ?? (input.reason === 'BY_FAMILY' ? pledge.userId : null),
    organizationId: pledge.organizationId,
    action: input.reason === 'BY_FAMILY' ? 'pledge.cancelled' : input.reason === 'WITHDRAWAL_REQUEST' ? 'pledge.withdrawal_cancelled' : 'pledge.service_disabled_cancelled',
    targetType: 'WalletSubscription',
    targetId: String(input.pledgeId),
    metadata: { reason: input.reason, feeRefundCents, ...(input.requestedDay ? { requestedDay: input.requestedDay } : {}), ...(chargesAfterRequest > 0 ? { chargesAfterRequest } : {}) }
  });
  // Qué le contamos: no llegó a pagar el primer mes, la gestión vuelve, ya no estaba en plazo o no había nada cobrado que devolver.
  const outcome = pledge.activatedAt === null ? 'NOT_STARTED' : feeRefundCents > 0 ? 'REFUND' : within ? 'NOTHING' : 'OUTSIDE';
  if (input.reason !== 'BY_FAMILY') await queueCancelledNotice(tx, { pledgeId: input.pledgeId, userId: pledge.userId, organizationId: pledge.organizationId, reason: input.reason, feeRefundCents, outcome });
  return { organizationId: pledge.organizationId, feeRefundCents, refundContributionIds, chargesAfterRequest };
}

/** Final del día de España \`AAAA-MM-DD\` (con margen de un día por el cambio de hora: solo sirve para avisar, no decide dinero). */
function endOfMadridDay(day: string): Date {
  return new Date(`${day}T23:59:59.999+01:00`);
}

/** Aviso a la familia cuando la cancela KORUM (\`pledge.cancelled\`): por su email de desistimiento o porque Mi Hucha deja de estar disponible. */
async function queueCancelledNotice(
  tx: Db,
  input: { pledgeId: number; userId: string; organizationId: string | null; reason: 'WITHDRAWAL_REQUEST' | 'SERVICE_DISABLED'; feeRefundCents: number; outcome: 'NOT_STARTED' | 'REFUND' | 'NOTHING' | 'OUTSIDE' }
): Promise<void> {
  const user = await tx.user.findUnique({ where: { id: input.userId }, select: { email: true, locale: true, gdprAnonymizedAt: true } });
  if (!user || user.gdprAnonymizedAt || !input.organizationId) return;
  await tx.outboxMessage.createMany({
    data: [
      {
        idempotencyKey: `pledge.cancelled:${input.pledgeId}`,
        templateKey: 'pledge.cancelled',
        locale: user.locale,
        toAddress: user.email,
        userId: input.userId,
        organizationId: input.organizationId,
        payloadJson: { reason: input.reason, feeRefundCents: input.feeRefundCents, outcome: input.outcome }
      }
    ],
    skipDuplicates: true
  });
}

export interface PledgeCancelDeps {
  db: Db;
  paymentProvider: () => Promise<PaymentProvider>;
  keyring: Keyring;
}

/** Cancela (con la regla de los 14 días) y, ya confirmada la cancelación, borra la tarjeta en Paycomet. Las devoluciones se envían aparte. */
export async function cancelPledgeWithRefund(deps: PledgeCancelDeps, input: PledgeCancelInput): Promise<PledgeCancelOutcome | null> {
  const outcome = await inTransaction(deps.db, (tx) => cancelPledgeInTx(tx, input));
  if (!outcome) return null;
  const token = await deps.db.walletSubscription.findUnique({ where: { id: input.pledgeId }, select: { paymentMethodTokenId: true } });
  if (token && token.paymentMethodTokenId !== null) {
    await deps.db.paymentMethodToken.updateMany({ where: { id: token.paymentMethodTokenId, revokedAt: null }, data: { revokedAt: input.now } });
    await deleteCardsOf(deps.db, deps, { id: token.paymentMethodTokenId }, input.now);
  }
  return outcome;
}

/** Pide a Paycomet las devoluciones de la gestión recién aprobadas. Nunca hace fallar a quien llama: lo que no salga, lo envía \`MASS_REFUND\`. */
export async function sendPledgeFeeRefunds(db: Db, provider: PaymentProvider, originalIp: string, contributionIds: readonly number[], now: Date = new Date()): Promise<number> {
  let sent = 0;
  for (const contributionId of contributionIds) {
    try {
      const result = await executePartialRefund(db, provider, contributionId, originalIp, now);
      if (result.refunded) sent += 1;
    } catch (error) {
      reportError(error, { stage: 'pledge-fee-refund', contributionId });
    }
  }
  return sent;
}
