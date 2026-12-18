'use server';

import { getSessionActor } from '@/lib/auth/session';
import { revalidatePortal } from '@/lib/portal/revalidate-portal';
import { getPrisma } from '@/lib/prisma';
import { findOrganizationIdBySlug } from '@/repositories/organization.repository';
import { ResourceNotFoundError, TenantAccessError } from '@/repositories/tenant-guard';
import { ChallengesSwitchError, setChallengesEnabled } from '@/services/panel/challenges-switch.service';

/**
 * Interruptor de los retos por grupos de toda la entidad (Sprint 5.27a, decisión 266). La entidad sale de su `orgSlug` y quien actúa, de la sesión; el servicio exige una
 * persona firmante con el segundo factor. La ficha pública y el pago dependen de él: el portal se regenera al momento en sus tres idiomas.
 */

export type ChallengesSwitchResult = { status: 'OK'; enabled: boolean } | { status: 'ERROR'; reason: 'FORBIDDEN' | 'INVALID_INPUT' | 'UNCHANGED' };

export async function setChallengesEnabledAction(orgSlug: string, payload: unknown): Promise<ChallengesSwitchResult> {
  const slug = orgSlug.slice(0, 64);
  const organizationId = await findOrganizationIdBySlug(getPrisma(), slug);
  if (!organizationId) return { status: 'ERROR', reason: 'FORBIDDEN' };
  try {
    const { enabled } = await setChallengesEnabled(getPrisma(), await getSessionActor(), organizationId, payload);
    revalidatePortal(slug);
    return { status: 'OK', enabled };
  } catch (error) {
    if (error instanceof ChallengesSwitchError) return { status: 'ERROR', reason: error.reason };
    if (error instanceof TenantAccessError || error instanceof ResourceNotFoundError) return { status: 'ERROR', reason: 'FORBIDDEN' };
    throw error;
  }
}
