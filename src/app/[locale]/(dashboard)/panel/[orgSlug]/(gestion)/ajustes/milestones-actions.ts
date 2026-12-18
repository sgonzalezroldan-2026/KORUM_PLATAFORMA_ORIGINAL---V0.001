'use server';

import { getSessionActor } from '@/lib/auth/session';
import { revalidatePortal } from '@/lib/portal/revalidate-portal';
import { getPrisma } from '@/lib/prisma';
import { findOrganizationIdBySlug } from '@/repositories/organization.repository';
import { ResourceNotFoundError, TenantAccessError } from '@/repositories/tenant-guard';
import { MilestonesSwitchError, setMilestonesEnabled } from '@/services/panel/milestones-switch.service';

/**
 * Interruptor de los hitos de la comunidad y los sellos del curso de toda la entidad (Sprint 5.27b, decisión 269). La entidad sale de su `orgSlug` y quien actúa, de la sesión; el
 * servicio exige una persona firmante con el segundo factor. La portada pública los enseña: se regenera al momento en sus tres idiomas.
 */

export type MilestonesSwitchResult = { status: 'OK'; enabled: boolean } | { status: 'ERROR'; reason: 'FORBIDDEN' | 'INVALID_INPUT' | 'UNCHANGED' };

export async function setMilestonesEnabledAction(orgSlug: string, payload: unknown): Promise<MilestonesSwitchResult> {
  const slug = orgSlug.slice(0, 64);
  const organizationId = await findOrganizationIdBySlug(getPrisma(), slug);
  if (!organizationId) return { status: 'ERROR', reason: 'FORBIDDEN' };
  try {
    const { enabled } = await setMilestonesEnabled(getPrisma(), await getSessionActor(), organizationId, payload);
    revalidatePortal(slug);
    return { status: 'OK', enabled };
  } catch (error) {
    if (error instanceof MilestonesSwitchError) return { status: 'ERROR', reason: error.reason };
    if (error instanceof TenantAccessError || error instanceof ResourceNotFoundError) return { status: 'ERROR', reason: 'FORBIDDEN' };
    throw error;
  }
}
