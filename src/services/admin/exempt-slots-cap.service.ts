import { z } from 'zod';
import { exemptCampaignsPerYearSchema } from '@/core/studio/exempt-slots';
import { assertVerifiedSuperadmin, revalidateActor, type VerifiedSuperadminActor } from '@/core/security/verified-actor';
import { inTransaction, type Db } from '@/lib/db';
import { loadExemptSlots } from '@/repositories/exempt-slots.repository';
import type { RequestMeta } from '@/repositories/tenant-guard';
import { writeAudit } from '@/services/audit/audit.service';
import { GlobalRulesRejectedError, auditWho } from './global-rules.service';
import { OrgAdminRejectedError } from './org-admin.service';

/**
 * Campañas al 0 % por curso en la consola (Sprint 5.20a2, decisiones 166 y 169 a 171): un módulo pequeño en el motor de reglas (global, 3 por defecto) y en la
 * ficha 360º (de cada entidad; vacío, sigue el global).
 *
 * - Vale al momento para lo que se envíe a revisión desde que se guarda; lo ya enviado conserva su plaza (bajar el tope no quita ninguna).
 * - **No es una tarifa:** no cambia lo que cobra KORUM, sino cuántas campañas pueden ir sin comisión, así que no mueve la fecha de «vigentes desde» ni avisa por
 *   email (como la meta máxima). El Estudio dice a la entidad cuántas le quedan.
 * - Exige el Super-Admin verificado, bloquea la fila antes de leerla, no pisa lo que otra persona guardó mientras tanto (`STALE`, por valor) y deja en la auditoría
 *   el antes y el después.
 */

export const globalExemptSlotsInputSchema = z.object({ cap: exemptCampaignsPerYearSchema, expected: exemptCampaignsPerYearSchema }).strict();
export const organizationExemptSlotsInputSchema = z.object({ cap: exemptCampaignsPerYearSchema.nullable(), expected: exemptCampaignsPerYearSchema.nullable() }).strict();

/** Guarda el tope global. Devuelve si cambió algo. */
export async function saveGlobalExemptSlotsCap(db: Db, actor: VerifiedSuperadminActor, raw: unknown, now: Date = new Date(), meta?: RequestMeta): Promise<boolean> {
  assertVerifiedSuperadmin(actor, 'rules.exempt_slots_update', now);
  const parsed = globalExemptSlotsInputSchema.safeParse(raw);
  if (!parsed.success) throw new GlobalRulesRejectedError('INVALID', ['exemptCampaignsPerYear']);
  const { cap, expected } = parsed.data;
  return inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'rules.exempt_slots_update', now);
    await tx.globalConfig.updateMany({ where: { id: 'GLOBAL' }, data: { updatedAt: now } });
    const { exemptCampaignsPerYear: before } = await tx.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' }, select: { exemptCampaignsPerYear: true } });
    if (before !== expected) throw new GlobalRulesRejectedError('STALE');
    if (before === cap) return false;
    await tx.globalConfig.update({ where: { id: 'GLOBAL' }, data: { exemptCampaignsPerYear: cap } });
    await writeAudit(tx, { ...auditWho(actor, meta), action: 'rules.exempt_slots_updated', targetType: 'GlobalConfig', targetId: 'GLOBAL', metadata: { changes: { exemptCampaignsPerYear: { from: before, to: cap } } } });
    return true;
  });
}

/** Guarda el tope propio de una entidad (vacío: sigue el global). Una entidad archivada no se toca. Devuelve si cambió algo. */
export async function saveOrganizationExemptSlotsCap(db: Db, actor: VerifiedSuperadminActor, organizationId: string, raw: unknown, now: Date = new Date(), meta?: RequestMeta): Promise<boolean> {
  assertVerifiedSuperadmin(actor, 'organization.exempt_slots_update', now);
  const parsed = organizationExemptSlotsInputSchema.safeParse(raw);
  if (!parsed.success) throw new OrgAdminRejectedError('INVALID', ['exemptCampaignsPerYear']);
  const { cap, expected } = parsed.data;
  return inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'organization.exempt_slots_update', now);
    const { count } = await tx.organization.updateMany({ where: { id: organizationId, archivedAt: null }, data: { updatedAt: now } });
    if (count !== 1) {
      const exists = await tx.organization.findUnique({ where: { id: organizationId }, select: { id: true } });
      throw new OrgAdminRejectedError(exists ? 'ARCHIVED' : 'NOT_FOUND');
    }
    const { exemptCampaignsPerYear: before } = await tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { exemptCampaignsPerYear: true } });
    if (before !== expected) throw new OrgAdminRejectedError('STALE');
    if (before === cap) return false;
    await tx.organization.update({ where: { id: organizationId }, data: { exemptCampaignsPerYear: cap } });
    await writeAudit(tx, {
      ...auditWho(actor, meta),
      organizationId,
      action: 'organization.exempt_slots_updated',
      targetType: 'Organization',
      targetId: organizationId,
      metadata: { changes: { exemptCampaignsPerYear: { from: before, to: cap } } }
    });
    return true;
  });
}

export interface OrganizationExemptSlotsView {
  /** El propio de la entidad, si lo tiene. */
  ownCap: number | null;
  globalCap: number;
  /** Las que ya ocupan plaza en el curso de hoy. */
  usedCount: number;
}

/** Lo que enseña el módulo de la ficha 360º. */
export async function loadOrganizationExemptSlots(db: Db, organizationId: string, now: Date = new Date()): Promise<OrganizationExemptSlotsView> {
  const [organization, global, slots] = await Promise.all([
    db.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { exemptCampaignsPerYear: true } }),
    db.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' }, select: { exemptCampaignsPerYear: true } }),
    loadExemptSlots(db, organizationId, now)
  ]);
  return { ownCap: organization.exemptCampaignsPerYear, globalCap: global.exemptCampaignsPerYear, usedCount: slots.usedCount };
}
