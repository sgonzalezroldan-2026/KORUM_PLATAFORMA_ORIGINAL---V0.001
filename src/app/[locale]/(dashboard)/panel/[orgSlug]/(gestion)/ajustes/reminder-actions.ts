'use server';

import { z } from 'zod';
import { SIGNER_ROLES } from '@/core/security/double-check-evaluation';
import { getSessionActor } from '@/lib/auth/session';
import { getPrisma } from '@/lib/prisma';
import { findOrganizationIdBySlug } from '@/repositories/organization.repository';
import { authorizeTenant, TenantAccessError } from '@/repositories/tenant-guard';
import { setEntityReminders } from '@/services/account/entity-reminder-preference.service';

/**
 * La casilla «Recibir los recordatorios» de los ajustes (Sprint 5.25d). La preferencia es de la propia cuenta (solo cambia la de quien tiene la sesión), pero la
 * casilla vive en el panel, así que la entidad sale de su `orgSlug` y solo la usa quien firma en ella, como el resto de acciones del panel. También con la
 * entidad suspendida: no cambia nada suyo.
 */

export type ReminderActionResult = { status: 'OK' } | { status: 'ERROR'; reason: 'INVALID' | 'FORBIDDEN' };

export async function setEntityRemindersAction(orgSlug: string, enabled: unknown): Promise<ReminderActionResult> {
  const db = getPrisma();
  const organizationId = await findOrganizationIdBySlug(db, String(orgSlug).slice(0, 64));
  const actor = await getSessionActor();
  if (!organizationId || actor.kind !== 'user') return { status: 'ERROR', reason: 'FORBIDDEN' };
  try {
    await authorizeTenant(db, actor, organizationId, { roles: SIGNER_ROLES, action: 'panel.reminders', targetType: 'Organization', targetId: organizationId });
  } catch (error) {
    if (error instanceof TenantAccessError) return { status: 'ERROR', reason: 'FORBIDDEN' };
    throw error;
  }
  const parsed = z.boolean().safeParse(enabled);
  if (!parsed.success) return { status: 'ERROR', reason: 'INVALID' };
  await setEntityReminders(db, actor.userId, parsed.data);
  return { status: 'OK' };
}
