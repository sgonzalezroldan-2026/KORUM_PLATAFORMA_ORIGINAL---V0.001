import { z } from 'zod';
import { SIGNER_ROLES } from '@/core/security/double-check-evaluation';
import { inTransaction } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { reserveAttempt } from '@/lib/rate-limit';
import { EARLY_CLOSE_RULE } from '@/lib/rate-limit-rules';
import { authorizeTenant, recordAudit, recordCrossTenantAttempt, recordMissingResourceProbe, TenantAccessError, type SessionActor } from '@/repositories/tenant-guard';
import { closeReachedCampaign } from '@/services/payments/goal-reached';

/**
 * Cerrar una campaña antes de su fecha para liquidar ya (Sprint 5.17b, decisión 68). Desde este sprint, una campaña con presupuesto que llega a su meta sigue
 * recaudando hasta su fecha límite; la entidad puede cerrarla antes con **una firma**: no mueve dinero (la liquidación sigue pidiendo su doble firma, o la firma
 * única que la entidad haya elegido), así que basta una persona firmante de esa entidad con su segundo factor, y la otra recibe el aviso (`initiative.goalReached` con `closedEarly`). Queda en la auditoría.
 *
 * Desde el cierre no se admite ningún pago; uno que estaba en curso y se confirma después se devuelve entero. Solo con la meta cumplida: una campaña que no ha
 * llegado no se cierra así (vence en su fecha, con sus 14 días para decidir). Con la entidad o la campaña suspendidas no se puede (lo rechaza `authorizeTenant`).
 */

export type EarlyCloseRejection = 'INVALID_INPUT' | 'NOT_FOUND' | 'GOAL_NOT_MET' | 'WRONG_STATUS' | 'RATE_LIMITED';

export class EarlyCloseError extends Error {
  readonly reason: EarlyCloseRejection;

  constructor(reason: EarlyCloseRejection) {
    super(`La campaña no se puede cerrar antes de tiempo: ${reason}.`);
    this.name = 'EarlyCloseError';
    this.reason = reason;
  }
}

export const earlyCloseSchema = z.object({ initiativeId: z.number().int().positive().max(2_147_483_647) }).strict();

const ACTION = 'campaign.close_early';

async function authorizeEarlyClose(db: KorumPrismaClient, actor: SessionActor, organizationId: string, initiativeId: number, now: Date): Promise<Extract<SessionActor, { kind: 'user' }>> {
  const target = { targetType: 'Initiative', targetId: String(initiativeId) };
  if (actor.kind !== 'user' || actor.secondFactor !== true) {
    await recordAudit(db, actor, { action: 'tenant.access_denied', organizationId, ...target, metadata: { reason: 'SECOND_FACTOR_REQUIRED', attempted: ACTION } });
    throw new TenantAccessError(actor.kind === 'user' ? 'ROLE_NOT_ALLOWED' : 'ANONYMOUS');
  }
  await authorizeTenant(db, actor, organizationId, { roles: SIGNER_ROLES, action: ACTION, targetType: 'Initiative', targetId: initiativeId, allowSuperadmin: false });
  const owner = await db.initiative.findUnique({ where: { id: initiativeId }, select: { organizationId: true } });
  const probe = { organizationId, resourceType: 'Initiative', resourceId: initiativeId };
  if (!owner) {
    await recordMissingResourceProbe(db, actor, probe);
    throw new EarlyCloseError('NOT_FOUND');
  }
  if (owner.organizationId !== organizationId) {
    await recordCrossTenantAttempt(db, actor, { ...probe, ownerOrganizationId: owner.organizationId });
    throw new EarlyCloseError('NOT_FOUND');
  }
  if (!(await reserveAttempt(db, `${EARLY_CLOSE_RULE.prefix}${organizationId}:${actor.userId}`, EARLY_CLOSE_RULE, now))) {
    await recordAudit(db, actor, { action: 'campaign.rate_limited', organizationId, ...target, metadata: { attempted: ACTION, limit: EARLY_CLOSE_RULE.limit } });
    throw new EarlyCloseError('RATE_LIMITED');
  }
  return actor;
}

export interface EarlyCloseReceipt {
  initiativeId: number;
  closedAt: Date;
}

export async function closeCampaignEarly(db: KorumPrismaClient, actor: SessionActor, organizationId: string, payload: unknown, now: Date = new Date()): Promise<EarlyCloseReceipt> {
  const parsed = earlyCloseSchema.safeParse(payload);
  if (!parsed.success) throw new EarlyCloseError('INVALID_INPUT');
  const { initiativeId } = parsed.data;
  const user = await authorizeEarlyClose(db, actor, organizationId, initiativeId, now);
  return inTransaction(db, async (tx) => {
    // Bloquea la fila: un cobro o un contracargo simultáneos esperan, y después ya la ven cerrada.
    await tx.initiative.updateMany({ where: { id: initiativeId }, data: { ticketsHeld: { increment: 0 } } });
    const initiative = await tx.initiative.findUniqueOrThrow({ where: { id: initiativeId }, select: { id: true, organizationId: true, status: true, format: true, closesAt: true, raisedCents: true, goalCents: true } });
    if (initiative.status !== 'FUNDRAISING' || initiative.format !== 'BUDGET' || initiative.closesAt.getTime() <= now.getTime()) throw new EarlyCloseError('WRONG_STATUS');
    if (initiative.goalCents <= 0 || initiative.raisedCents < initiative.goalCents) throw new EarlyCloseError('GOAL_NOT_MET');
    if (!(await closeReachedCampaign(tx, initiative, now, { kind: 'ENTITY', userId: user.userId }))) throw new EarlyCloseError('WRONG_STATUS');
    await tx.auditLog.create({
      data: {
        actorType: 'USER',
        actorUserId: user.userId,
        organizationId,
        action: 'initiative.closed_early',
        targetType: 'Initiative',
        targetId: String(initiativeId),
        metadataJson: { raisedCents: initiative.raisedCents, goalCents: initiative.goalCents, closesAt: initiative.closesAt.toISOString() }
      }
    });
    return { initiativeId, closedAt: now };
  });
}
