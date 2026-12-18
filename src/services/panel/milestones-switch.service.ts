import { z } from 'zod';
import { inTransaction } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { recordAudit, type SessionActor } from '@/repositories/tenant-guard';
import { requireSigner } from './kyb.service';

/**
 * Interruptor de los hitos de la comunidad y los sellos del curso de toda la entidad (Sprint 5.27b, decisión 269). Apagado, ni su portada pública, ni su memoria del curso, ni
 * el PDF de la memoria los enseñan, y «Compartir este logro» deja de contar. Los hitos no se guardan (se calculan con lo que ya existe), así que al volver a encenderlo
 * reaparecen todos.
 *
 * Lo cambia **una** persona firmante con el segundo factor (no mueve dinero), sin el Super-Admin, con el antes y el después en la auditoría y en la misma transacción. Con la
 * entidad suspendida se rechaza. El valor se lee con la fila de la entidad bloqueada.
 */

export class MilestonesSwitchError extends Error {
  constructor(readonly reason: 'INVALID_INPUT' | 'UNCHANGED') {
    super(`Interruptor de los hitos: ${reason}`);
    this.name = 'MilestonesSwitchError';
  }
}

export const milestonesSwitchSchema = z.object({ enabled: z.boolean() }).strict();

export async function setMilestonesEnabled(db: KorumPrismaClient, actor: SessionActor, organizationId: string, payload: unknown, now: Date = new Date()): Promise<{ enabled: boolean }> {
  const signer = await requireSigner(db, actor, organizationId, 'organization.milestones_update');
  const parsed = milestonesSwitchSchema.safeParse(payload);
  if (!parsed.success) throw new MilestonesSwitchError('INVALID_INPUT');
  const { enabled } = parsed.data;
  return inTransaction(db, async (tx) => {
    // Escribir `updatedAt` primero bloquea la fila: dos cambios a la vez se ordenan y el segundo ve el valor del primero.
    const before = await tx.organization.update({ where: { id: organizationId }, data: { updatedAt: now }, select: { milestonesEnabled: true } });
    if (before.milestonesEnabled === enabled) throw new MilestonesSwitchError('UNCHANGED');
    await tx.organization.update({ where: { id: organizationId }, data: { milestonesEnabled: enabled } });
    await recordAudit(tx, signer, { action: 'organization.milestones_updated', organizationId, targetType: 'Organization', targetId: organizationId, metadata: { before: before.milestonesEnabled, after: enabled } }, { required: true });
    return { enabled };
  });
}
