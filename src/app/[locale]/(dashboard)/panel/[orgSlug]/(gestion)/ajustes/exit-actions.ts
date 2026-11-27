'use server';

import { secondFactorIsFresh } from '@/core/security/verified-actor';
import { getAuthSession, getSessionActor } from '@/lib/auth/session';
import { dispatchOutboxSoon } from '@/lib/panel/outbox-soon';
import { getPrisma } from '@/lib/prisma';
import { findOrganizationIdBySlug } from '@/repositories/organization.repository';
import { ResourceNotFoundError, TenantAccessError } from '@/repositories/tenant-guard';
import { cancelEntityExit, EntityExitRejectedError, requestEntityExit, type ExitRejection } from '@/services/entity/entity-exit.service';

/**
 * Pedir o anular la baja de la entidad (Sprint 5.10d, decisiones 55 y 98). La entidad sale de su `orgSlug`; quien actúa y si confirmó su código hace menos de
 * 10 minutos, de la sesión (nunca del formulario). Los avisos a quienes firman y al email general salen al momento con `after()`.
 */

export type ExitActionResult = { status: 'OK' } | { status: 'ERROR'; reason: ExitRejection | 'FORBIDDEN' };

async function run(orgSlug: string, operation: typeof requestEntityExit, payload: unknown): Promise<ExitActionResult> {
  const db = getPrisma();
  const organizationId = await findOrganizationIdBySlug(db, orgSlug.slice(0, 64));
  if (!organizationId) return { status: 'ERROR', reason: 'FORBIDDEN' };
  const [actor, session] = await Promise.all([getSessionActor(), getAuthSession()]);
  const secondFactorFresh = session !== null && actor.kind === 'user' && session.userId === actor.userId ? await secondFactorIsFresh(db, { userId: session.userId, sessionId: session.sessionId }) : false;
  try {
    const { outbox } = await operation(db, actor, organizationId, payload, { secondFactorFresh });
    dispatchOutboxSoon(db, outbox, 'outbox-after-entity-exit');
    return { status: 'OK' };
  } catch (error) {
    if (error instanceof EntityExitRejectedError) return { status: 'ERROR', reason: error.reason };
    if (error instanceof TenantAccessError || error instanceof ResourceNotFoundError) return { status: 'ERROR', reason: 'FORBIDDEN' };
    throw error;
  }
}

export async function requestEntityExitAction(orgSlug: string, payload: unknown): Promise<ExitActionResult> {
  return run(orgSlug, requestEntityExit, payload);
}

export async function cancelEntityExitAction(orgSlug: string, payload: unknown): Promise<ExitActionResult> {
  return run(orgSlug, cancelEntityExit, payload);
}
