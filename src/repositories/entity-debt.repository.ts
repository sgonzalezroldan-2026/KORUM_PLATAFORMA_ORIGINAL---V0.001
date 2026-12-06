import { SIGNER_ROLES } from '@/core/security/double-check-evaluation';
import type { KorumPrismaClient } from '@/lib/prisma';
import { authorizeTenant, type SessionActor } from './tenant-guard';

/**
 * Lecturas de una deuda de la entidad con KORUM para sus documentos (Sprint 5.20c3). Quienes firman en la entidad, con su segundo factor, o el Super-Admin
 * (con registro, por `authorizeTenant`). Una deuda de otra entidad responde igual que una que no existe.
 */

export const entityDebtOwner = async (db: KorumPrismaClient, debtId: number): Promise<string | null> =>
  (await db.entityDebt.findUnique({ where: { id: debtId }, select: { organizationId: true } }))?.organizationId ?? null;

/** Lo necesario para el justificante de una penalización por incumplimiento, solo si es de esta entidad y es una penalización (si no, `null`). */
export async function loadBreachReceiptRow(db: KorumPrismaClient, actor: SessionActor, organizationId: string, debtId: number) {
  await authorizeTenant(db, actor, organizationId, { roles: SIGNER_ROLES, action: 'entity_debt.receipt', targetType: 'EntityDebt', targetId: debtId });
  return db.entityDebt.findFirst({
    where: { id: debtId, organizationId, origin: 'BREACH', breachKind: 'PENALTY' },
    select: {
      id: true,
      breachReason: true,
      breachExplanation: true,
      originalCents: true,
      outstandingCents: true,
      noticeAt: true,
      dueAt: true,
      organization: { select: { name: true, legalName: true } },
      initiative: { select: { title: true, walletEscrowId: true } }
    }
  });
}
