import { cancelExitSchema, exitIsCancellable, requestExitSchema } from '@/core/entity/standing-rules';
import { SIGNER_ROLES } from '@/core/security/double-check-evaluation';
import { inTransaction, isUniqueViolation, type Db } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { TenantAccessError, type SessionActor } from '@/repositories/tenant-guard';
import { requireSigner } from '@/services/panel/kyb.service';
import { queueStandingNotice } from './standing-notices';

/**
 * Baja de la entidad desde su panel (Sprint 5.10d, decisiones 55 y 98; condiciones para entidades §15.1).
 *
 * - **Pedirla** basta con una persona firmante, cualquiera de ellas, con su código de la app de verificación de hace menos de 10 minutos y marcando que entiende lo
 *   que pasa. Sin el Super-Admin. Desde ese momento no se publica nada nuevo; lo que está en marcha termina con sus reglas (la tarea `ENTITY_LIFECYCLE` abre los
 *   30 días de descarga cuando ya no queda dinero por mover). Una entidad suspendida también puede pedirla y sigue suspendida.
 * - **Anularla** la puede quien la pidió o la otra persona firmante, igual que al pedirla, mientras no hayan empezado los 30 días de descarga. Un cierre decidido
 *   por KORUM no lo anula la entidad.
 *
 * Las dos avisan por email a quienes firman y al email general de la entidad, y quedan en la auditoría.
 */

export type ExitRejection = 'REAUTH_REQUIRED' | 'INVALID' | 'ALREADY_REQUESTED' | 'NOT_FOUND' | 'TOO_LATE' | 'NOT_CANCELLABLE';

export class EntityExitRejectedError extends Error {
  constructor(readonly reason: ExitRejection) {
    super(`No se puede cambiar la baja de la entidad: ${reason}.`);
    this.name = 'EntityExitRejectedError';
  }
}

export interface ExitContext {
  secondFactorFresh: boolean;
  now?: Date;
}

/** El cargo de quien actúa, comprobado con la entidad ya bloqueada: una persona recién relevada ya no pide ni anula nada. */
async function lockAndCheckSigner(tx: Db, organizationId: string, userId: string, now: Date) {
  await tx.organization.updateMany({ where: { id: organizationId }, data: { updatedAt: now } });
  const seat = await tx.organizationMember.findFirst({ where: { organizationId, userId, role: { in: [...SIGNER_ROLES] } }, select: { id: true } });
  if (!seat) throw new TenantAccessError('ROLE_NOT_ALLOWED');
}

export async function requestEntityExit(db: KorumPrismaClient, actor: SessionActor, organizationId: string, raw: unknown, context: ExitContext): Promise<{ outbox: number[] }> {
  const signer = await requireSigner(db, actor, organizationId, 'entity.exit_request');
  if (!context.secondFactorFresh) throw new EntityExitRejectedError('REAUTH_REQUIRED');
  if (!requestExitSchema.safeParse(raw).success) throw new EntityExitRejectedError('INVALID');
  const now = context.now ?? new Date();
  try {
    return await inTransaction(db, async (tx) => {
      await lockAndCheckSigner(tx, organizationId, signer.userId, now);
      const open = await tx.organizationExit.findFirst({ where: { organizationId, status: { in: ['NOTICE', 'WINDING_DOWN', 'DOWNLOAD_WINDOW'] } }, select: { id: true } });
      if (open) throw new EntityExitRejectedError('ALREADY_REQUESTED');
      const exit = await tx.organizationExit.create({ data: { organizationId, origin: 'ENTITY', status: 'WINDING_DOWN', requestedById: signer.userId, requestedAt: now }, select: { id: true } });
      await tx.auditLog.create({ data: { actorType: 'USER', actorUserId: signer.userId, organizationId, action: 'organization.exit_requested', targetType: 'OrganizationExit', targetId: String(exit.id), metadataJson: { exitId: exit.id } } });
      const outbox = await queueStandingNotice(tx, organizationId, `exit:${exit.id}`, { stage: 'EXIT_REQUESTED', occurredAt: now });
      return { outbox };
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new EntityExitRejectedError('ALREADY_REQUESTED');
    throw error;
  }
}

export async function cancelEntityExit(db: KorumPrismaClient, actor: SessionActor, organizationId: string, raw: unknown, context: ExitContext): Promise<{ outbox: number[] }> {
  const signer = await requireSigner(db, actor, organizationId, 'entity.exit_cancel');
  if (!context.secondFactorFresh) throw new EntityExitRejectedError('REAUTH_REQUIRED');
  if (!cancelExitSchema.safeParse(raw).success) throw new EntityExitRejectedError('INVALID');
  const now = context.now ?? new Date();
  return inTransaction(db, async (tx) => {
    await lockAndCheckSigner(tx, organizationId, signer.userId, now);
    const open = await tx.organizationExit.findFirst({ where: { organizationId, status: { in: ['NOTICE', 'WINDING_DOWN', 'DOWNLOAD_WINDOW'] } }, select: { id: true, origin: true, status: true } });
    if (!open) throw new EntityExitRejectedError('NOT_FOUND');
    if (open.origin !== 'ENTITY') throw new EntityExitRejectedError('NOT_CANCELLABLE');
    if (!exitIsCancellable(open.status)) throw new EntityExitRejectedError('TOO_LATE');
    const { count } = await tx.organizationExit.updateMany({ where: { id: open.id, status: open.status }, data: { status: 'CANCELLED', cancelledAt: now, cancelledById: signer.userId } });
    if (count !== 1) throw new EntityExitRejectedError('TOO_LATE');
    await tx.auditLog.create({ data: { actorType: 'USER', actorUserId: signer.userId, organizationId, action: 'organization.exit_cancelled', targetType: 'OrganizationExit', targetId: String(open.id), metadataJson: { exitId: open.id } } });
    const outbox = await queueStandingNotice(tx, organizationId, `exit-cancelled:${open.id}`, { stage: 'EXIT_CANCELLED', occurredAt: now });
    return { outbox };
  });
}
