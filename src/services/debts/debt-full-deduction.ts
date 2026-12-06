import { z } from 'zod';
import { inTransaction } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import type { SessionActor } from '@/repositories/tenant-guard';
import { requireDebtSigner } from './debt-payments';

/**
 * «Descontad toda la deuda» (Sprint 5.20c2, decisión 202). La entidad pide que cada liquidación descuente todo lo que pueda de lo que debe, no solo la parte de su
 * etapa, hasta saldarla: también la entrega automática. La pide o la quita una persona firmante con su segundo factor, aunque la entidad esté suspendida (es pagar lo
 * que debe). Se quita sola al saldar la deuda (`afterDebtsPaidInTx`).
 *
 * **Lo firmado manda:** con una liquidación de campaña pendiente de firma no se puede cambiar, porque cambiaría lo que se descuenta de ella y sus firmas dejarían de
 * valer; se firma o se retira antes.
 */

export const DEBT_FULL_DEDUCTION_ACTION = 'entity_debt.full_deduction';

export const debtFullDeductionSchema = z.object({ on: z.boolean() }).strict();

export type DebtFullDeductionRejection = 'INVALID_INPUT' | 'NOTHING_OWED' | 'PAYOUT_PENDING' | 'UNCHANGED';
export type DebtFullDeductionResult = { status: 'SAVED'; on: boolean } | { status: 'REJECTED'; reason: DebtFullDeductionRejection };

export async function setDebtFullDeduction(db: KorumPrismaClient, actor: SessionActor, organizationId: string, payload: unknown, now: Date = new Date()): Promise<DebtFullDeductionResult> {
  const signer = await requireDebtSigner(db, actor, organizationId, DEBT_FULL_DEDUCTION_ACTION);
  const parsed = debtFullDeductionSchema.safeParse(payload);
  if (!parsed.success) return { status: 'REJECTED', reason: 'INVALID_INPUT' };
  const { on } = parsed.data;
  return inTransaction(db, async (tx): Promise<DebtFullDeductionResult> => {
    // La fila de la entidad, bloqueada: una liquidación que se pide a la vez lee la marca antes o después, nunca a medias.
    const organization = await tx.organization.update({ where: { id: organizationId }, data: { updatedAt: now }, select: { debtFullDeductionAt: true } });
    if ((organization.debtFullDeductionAt !== null) === on) return { status: 'REJECTED', reason: 'UNCHANGED' };
    if (on && (await tx.entityDebt.count({ where: { organizationId, settledAt: null } })) === 0) return { status: 'REJECTED', reason: 'NOTHING_OWED' };
    // Ni con una liquidación de campaña pedida, que descuenta la deuda: la marca cambiaría lo que se firmó. Las mismas que enseña el panel: la de una campaña
    // al 0 % no cuenta, porque nunca descuenta deuda (decisión 211), ni la de una campaña que ya no está conseguida, que no se puede aprobar.
    const campaignPending = await tx.escrowPayout.count({ where: { organizationId, status: 'PENDING_DOUBLE_CHECK', initiative: { status: 'GOAL_REACHED', exemptPurposeType: null } } });
    if (campaignPending > 0) return { status: 'REJECTED', reason: 'PAYOUT_PENDING' };
    // Tampoco con una liquidación del Fondo pedida (Sprint 5.20c2b): también descuenta la deuda.
    if ((await tx.activityFundPayout.count({ where: { organizationId, status: 'PENDING_DOUBLE_CHECK' } })) > 0) return { status: 'REJECTED', reason: 'PAYOUT_PENDING' };
    await tx.organization.update({ where: { id: organizationId }, data: on ? { debtFullDeductionAt: now, debtFullDeductionById: signer.userId } : { debtFullDeductionAt: null, debtFullDeductionById: null } });
    await tx.auditLog.create({
      data: { actorType: 'USER', actorUserId: signer.userId, organizationId, action: on ? 'entity_debt.full_deduction_on' : 'entity_debt.full_deduction_off', targetType: 'Organization', targetId: organizationId, metadataJson: {} }
    });
    return { status: 'SAVED', on };
  });
}
