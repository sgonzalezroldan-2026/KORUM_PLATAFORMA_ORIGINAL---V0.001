'use server';

import { getSessionActor } from '@/lib/auth/session';
import { dispatchOutboxSoon } from '@/lib/panel/outbox-soon';
import { getPrisma } from '@/lib/prisma';
import { findOrganizationIdBySlug } from '@/repositories/organization.repository';
import { TenantAccessError } from '@/repositories/tenant-guard';
import { closeCampaignEarly, EarlyCloseError, type EarlyCloseRejection } from '@/services/panel/campaign-early-close.service';

/**
 * Cerrar una campaña que ya superó su meta antes de su fecha, para liquidar ya (Sprint 5.17b, decisión 68). La entidad sale de su `orgSlug` y quien la cierra, de
 * la sesión con el segundo factor superado (las acciones no pasan por el `layout`); el servicio comprueba el cargo, que la campaña sea de esa entidad y que no esté
 * suspendida. El aviso a quienes firman sale al momento.
 */

export type EarlyCloseActionResult = { status: 'OK' } | { status: 'ERROR'; reason: EarlyCloseRejection | 'FORBIDDEN' | 'SUSPENDED' };

export async function closeCampaignEarlyAction(orgSlug: string, payload: unknown): Promise<EarlyCloseActionResult> {
  const db = getPrisma();
  const organizationId = await findOrganizationIdBySlug(db, orgSlug.slice(0, 64));
  if (!organizationId) return { status: 'ERROR', reason: 'FORBIDDEN' };
  const actor = await getSessionActor();
  try {
    const receipt = await closeCampaignEarly(db, actor, organizationId, payload);
    const notices = await db.outboxMessage.findMany({ where: { templateKey: 'initiative.goalReached', organizationId, status: 'PENDING', idempotencyKey: { startsWith: `initiative.goalReached:${receipt.initiativeId}:` } }, select: { id: true } });
    dispatchOutboxSoon(db, notices.map((notice) => notice.id), 'outbox-after-early-close');
    return { status: 'OK' };
  } catch (error) {
    if (error instanceof EarlyCloseError) return { status: 'ERROR', reason: error.reason };
    if (error instanceof TenantAccessError) return { status: 'ERROR', reason: error.reason === 'ENTITY_SUSPENDED' ? 'SUSPENDED' : 'FORBIDDEN' };
    throw error;
  }
}
