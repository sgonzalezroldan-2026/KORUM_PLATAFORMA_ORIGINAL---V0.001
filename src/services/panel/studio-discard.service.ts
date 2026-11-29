import { inTransaction } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { recordAudit, type SessionActor } from '@/repositories/tenant-guard';
import { recordStatusChange } from '@/services/audit/status-change-audit';
import { requireSigner } from './kyb.service';
import { StudioError } from './studio-error';
import { assertOwnedInitiative } from './studio.service';

/**
 * Descarta un borrador (PRD §4.1, `BUDGETING` → `CANCELLED`): una campaña sin publicar no ha cobrado ni reservado cupos, así que no hay nada que devolver.
 * Libera su sitio entre los borradores abiertos. Una publicada se cancela por el camino de las liquidaciones y los reembolsos (Sprint 4.4), no desde aquí.
 */
export async function discardStudioDraft(db: KorumPrismaClient, actor: SessionActor, organizationId: string, initiativeId: number): Promise<void> {
  const signer = await requireSigner(db, actor, organizationId, 'studio.discard');
  if (!Number.isSafeInteger(initiativeId) || initiativeId < 1 || initiativeId > 2_147_483_647) throw new StudioError('INVALID_INPUT', ['initiativeId']);
  await assertOwnedInitiative(db, actor, organizationId, initiativeId);
  await inTransaction(db, async (tx) => {
    const { count } = await tx.initiative.updateMany({ where: { id: initiativeId, organizationId, status: 'BUDGETING', raisedCents: 0, quotaReservedAt: null, exemptReviewDeadlineAt: null }, data: { status: 'CANCELLED' } });
    if (count === 0) throw new StudioError('NOT_EDITABLE', [], initiativeId);
    await recordStatusChange(tx, { initiativeId, organizationId, from: 'BUDGETING', to: 'CANCELLED', reason: 'DRAFT_DISCARDED', actorUserId: signer.userId });
    await recordAudit(tx, signer, { action: 'studio.draft_discarded', organizationId, targetType: 'Initiative', targetId: String(initiativeId), metadata: { initiativeId } }, { required: true });
  });
}
