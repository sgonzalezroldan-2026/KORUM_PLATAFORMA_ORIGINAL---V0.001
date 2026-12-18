import { z } from 'zod';
import { inTransaction } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { recordAudit, type SessionActor } from '@/repositories/tenant-guard';
import { requireSigner } from './kyb.service';

/**
 * Interruptor de los retos por grupos de toda la entidad (Sprint 5.27a, decisión 266). Antes solo se apagaban campaña a campaña, en el Estudio. Apagado, ninguna ficha de la
 * entidad enseña el reto ni el pago pide el grupo (`effectiveRewardEnabled`); los contadores ya guardados no se tocan y, al volver a encenderlo, se ven otra vez.
 *
 * Lo cambia **una** persona firmante con el segundo factor (no hace falta la otra: no mueve dinero), sin el Super-Admin, con el antes y el después en la auditoría y en la misma
 * transacción. Con la entidad suspendida se rechaza (no es una de las excepciones de la suspensión). El valor se lee con la fila de la entidad bloqueada.
 */

export class ChallengesSwitchError extends Error {
  constructor(readonly reason: 'INVALID_INPUT' | 'UNCHANGED') {
    super(`Interruptor de los retos: ${reason}`);
    this.name = 'ChallengesSwitchError';
  }
}

export const challengesSwitchSchema = z.object({ enabled: z.boolean() }).strict();

export async function setChallengesEnabled(db: KorumPrismaClient, actor: SessionActor, organizationId: string, payload: unknown, now: Date = new Date()): Promise<{ enabled: boolean }> {
  const signer = await requireSigner(db, actor, organizationId, 'organization.challenges_update');
  const parsed = challengesSwitchSchema.safeParse(payload);
  if (!parsed.success) throw new ChallengesSwitchError('INVALID_INPUT');
  const { enabled } = parsed.data;
  return inTransaction(db, async (tx) => {
    // Escribir `updatedAt` primero bloquea la fila: dos cambios a la vez se ordenan y el segundo ve el valor del primero.
    const before = await tx.organization.update({ where: { id: organizationId }, data: { updatedAt: now }, select: { challengesEnabled: true } });
    if (before.challengesEnabled === enabled) throw new ChallengesSwitchError('UNCHANGED');
    await tx.organization.update({ where: { id: organizationId }, data: { challengesEnabled: enabled } });
    await recordAudit(tx, signer, { action: 'organization.challenges_updated', organizationId, targetType: 'Organization', targetId: organizationId, metadata: { before: before.challengesEnabled, after: enabled } }, { required: true });
    return { enabled };
  });
}
