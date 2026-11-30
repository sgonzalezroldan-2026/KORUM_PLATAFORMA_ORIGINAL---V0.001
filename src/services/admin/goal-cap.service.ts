import { z } from 'zod';
import { goalCapSchema } from '@/core/studio/goal-cap';
import { assertVerifiedSuperadmin, revalidateActor, type VerifiedSuperadminActor } from '@/core/security/verified-actor';
import { inTransaction, type Db } from '@/lib/db';
import type { RequestMeta } from '@/repositories/tenant-guard';
import { writeAudit } from '@/services/audit/audit.service';
import { GlobalRulesRejectedError, auditWho } from './global-rules.service';
import { OrgAdminRejectedError } from './org-admin.service';

/**
 * Tope de la meta en la consola (Sprint 5.18b, decisiones 77 y 146): un módulo pequeño en el motor de reglas (global) y en la ficha 360º (de cada entidad).
 *
 * - **Por defecto, sin límite** (`null`). El de la entidad, si lo tiene, manda sobre el global, más alto o más bajo.
 * - Vale para lo que se publique desde que se guarda; lo ya publicado no cambia. **No es una tarifa:** no mueve la fecha de «vigentes desde» ni avisa por email.
 * - Exige el Super-Admin verificado (segundo factor reciente), bloquea la fila antes de leerla, no pisa lo que otra persona guardó mientras tanto (`STALE`, por
 *   valor) y deja en la auditoría el antes y el después.
 */

export const goalCapInputSchema = z.object({ maxGoalCents: goalCapSchema, expectedCents: goalCapSchema }).strict();

/** Guarda la meta máxima global. Devuelve si cambió algo. */
export async function saveGlobalGoalCap(db: Db, actor: VerifiedSuperadminActor, raw: unknown, now: Date = new Date(), meta?: RequestMeta): Promise<boolean> {
  assertVerifiedSuperadmin(actor, 'rules.goal_cap_update', now);
  const parsed = goalCapInputSchema.safeParse(raw);
  if (!parsed.success) throw new GlobalRulesRejectedError('INVALID', ['maxGoalCents']);
  const { maxGoalCents, expectedCents } = parsed.data;
  return inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'rules.goal_cap_update', now);
    // Primero se bloquea la fila global (como el resto del motor de reglas) y después se lee: dos guardados a la vez se ordenan.
    await tx.globalConfig.updateMany({ where: { id: 'GLOBAL' }, data: { updatedAt: now } });
    const { maxGoalCents: before } = await tx.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' }, select: { maxGoalCents: true } });
    if (before !== expectedCents) throw new GlobalRulesRejectedError('STALE');
    if (before === maxGoalCents) return false;
    await tx.globalConfig.update({ where: { id: 'GLOBAL' }, data: { maxGoalCents } });
    await writeAudit(tx, { ...auditWho(actor, meta), action: 'rules.goal_cap_updated', targetType: 'GlobalConfig', targetId: 'GLOBAL', metadata: { changes: { maxGoalCents: { from: before, to: maxGoalCents } } } });
    return true;
  });
}

/** Guarda la meta máxima propia de una entidad (vacía: sigue la global). Una entidad archivada no se toca. Devuelve si cambió algo. */
export async function saveOrganizationGoalCap(db: Db, actor: VerifiedSuperadminActor, organizationId: string, raw: unknown, now: Date = new Date()): Promise<boolean> {
  assertVerifiedSuperadmin(actor, 'organization.goal_cap_update', now);
  const parsed = goalCapInputSchema.safeParse(raw);
  if (!parsed.success) throw new OrgAdminRejectedError('INVALID', ['maxGoalCents']);
  const { maxGoalCents, expectedCents } = parsed.data;
  return inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'organization.goal_cap_update', now);
    const { count } = await tx.organization.updateMany({ where: { id: organizationId, archivedAt: null }, data: { updatedAt: now } });
    if (count !== 1) {
      const exists = await tx.organization.findUnique({ where: { id: organizationId }, select: { id: true } });
      throw new OrgAdminRejectedError(exists ? 'ARCHIVED' : 'NOT_FOUND');
    }
    const { maxGoalCents: before } = await tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { maxGoalCents: true } });
    if (before !== expectedCents) throw new OrgAdminRejectedError('STALE');
    if (before === maxGoalCents) return false;
    await tx.organization.update({ where: { id: organizationId }, data: { maxGoalCents } });
    await writeAudit(tx, {
      actorType: 'USER',
      actorUserId: actor.userId,
      organizationId,
      action: 'organization.goal_cap_updated',
      targetType: 'Organization',
      targetId: organizationId,
      metadata: { changes: { maxGoalCents: { from: before, to: maxGoalCents } } }
    });
    return true;
  });
}

/** Lo que enseña el módulo: el tope global y, en la ficha 360º, el de la entidad. */
export async function loadGoalCaps(db: Db, organizationId?: string): Promise<{ globalCents: number | null; organizationCents: number | null }> {
  const [global, organization] = await Promise.all([
    db.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' }, select: { maxGoalCents: true } }),
    organizationId ? db.organization.findUnique({ where: { id: organizationId }, select: { maxGoalCents: true } }) : Promise.resolve(null)
  ]);
  return { globalCents: global.maxGoalCents, organizationCents: organization?.maxGoalCents ?? null };
}
