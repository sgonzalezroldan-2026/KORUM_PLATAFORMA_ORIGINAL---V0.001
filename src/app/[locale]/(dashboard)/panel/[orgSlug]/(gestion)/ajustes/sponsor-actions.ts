'use server';

import { getSessionActor } from '@/lib/auth/session';
import { dispatchOutboxSoon } from '@/lib/panel/outbox-soon';
import { revalidatePortal } from '@/lib/portal/revalidate-portal';
import { getPrisma } from '@/lib/prisma';
import { findOrganizationIdBySlug } from '@/repositories/organization.repository';
import { ResourceNotFoundError, TenantAccessError } from '@/repositories/tenant-guard';
import { changeSponsorMode, setSponsorThanks, setSponsorThanksHidden, SponsorModeError } from '@/services/sponsors/sponsor-mode.service';

/**
 * Ajustes de los comercios en el panel (Sprint 5.16b): el modo (donación o patrocinio con publicidad, con la declaración de IVA) y el agradecimiento con el nombre.
 * La entidad sale de su `orgSlug`; quien actúa y su segundo factor, de la sesión (nunca del formulario). El aviso del cambio de modo a quienes firman sale al
 * momento y la página pública de comercios se regenera, porque dice qué recibe un comercio y a quién se agradece.
 */

export type SponsorSettingsResult = { status: 'OK' } | { status: 'ERROR'; reason: 'INVALID_INPUT' | 'DECLARATION_REQUIRED' | 'UNCHANGED' | 'FOR_PROFIT_SCHOOL' | 'FORBIDDEN' };

async function run(orgSlug: string, operation: (organizationId: string) => Promise<void>): Promise<SponsorSettingsResult> {
  const slug = orgSlug.slice(0, 64);
  const organizationId = await findOrganizationIdBySlug(getPrisma(), slug);
  if (!organizationId) return { status: 'ERROR', reason: 'FORBIDDEN' };
  try {
    await operation(organizationId);
  } catch (error) {
    if (error instanceof SponsorModeError) return { status: 'ERROR', reason: error.reason };
    if (error instanceof TenantAccessError || error instanceof ResourceNotFoundError) return { status: 'ERROR', reason: 'FORBIDDEN' };
    throw error;
  }
  revalidatePortal(slug);
  return { status: 'OK' };
}

export async function changeSponsorModeAction(orgSlug: string, payload: unknown): Promise<SponsorSettingsResult> {
  return run(orgSlug, async (organizationId) => {
    const db = getPrisma();
    const startedAt = new Date();
    await changeSponsorMode(db, await getSessionActor(), organizationId, payload, startedAt);
    const pending = await db.outboxMessage.findMany({ where: { organizationId, templateKey: 'sponsor.modeChanged', status: 'PENDING', idempotencyKey: { startsWith: `sponsor.modeChanged:mode:${startedAt.toISOString()}:` } }, select: { id: true }, take: 10 });
    dispatchOutboxSoon(db, pending.map((row) => row.id), 'outbox-after-sponsor-mode');
  });
}

/** Quitar (o volver a poner) el nombre de un comercio que dona de «Gracias a…», desde su tarjeta de la bandeja. */
export async function setSponsorThanksHiddenAction(orgSlug: string, payload: unknown): Promise<SponsorSettingsResult> {
  return run(orgSlug, async (organizationId) => {
    await setSponsorThanksHidden(getPrisma(), await getSessionActor(), organizationId, payload);
  });
}

export async function setSponsorThanksAction(orgSlug: string, payload: unknown): Promise<SponsorSettingsResult> {
  return run(orgSlug, async (organizationId) => {
    await setSponsorThanks(getPrisma(), await getSessionActor(), organizationId, payload);
  });
}
