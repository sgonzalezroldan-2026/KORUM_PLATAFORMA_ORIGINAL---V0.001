import { PUBLISHED_INITIATIVE_WHERE, normalizeReferralCode } from '@/core/entity/referral-rules';
import type { ReferralSource } from '@/generated/prisma/enums';
import { inTransaction, type Db } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { NOT_LEAVING_WHERE } from '@/repositories/entity-standing';
import { authorizeTenant, ResourceNotFoundError, type SessionActor } from '@/repositories/tenant-guard';
import { requireSigner } from '@/services/panel/kyb.service';

/**
 * Recomendación entre entidades (Sprint 5.25c, R-25, decisión 84). Esta entrega solo anota quién recomendó a quién: **no mueve dinero** (la exención es del 5.25e).
 * Una entidad nueva cuenta una sola recomendación, no se recomienda a sí misma (la base lo vigila) y solo puede escribirla en el alta o, mientras no haya publicado
 * nada, en sus Ajustes. Quién la escribió queda en la auditoría.
 */

export type ReferralFailure = 'INVALID_CODE' | 'UNKNOWN_CODE' | 'OWN_CODE' | 'ALREADY_SET' | 'ALREADY_PUBLISHED';

export class ReferralError extends Error {
  constructor(readonly reason: ReferralFailure) {
    super(`No se puede anotar la recomendación: ${reason}.`);
    this.name = 'ReferralError';
  }
}

/** La entidad dueña de un código (ya normalizado). Una entidad cerrada, o que se está yendo de KORUM, ya no recomienda. */
export async function findReferrer(db: Db, code: string) {
  return db.organization.findFirst({ where: { referralCode: code, archivedAt: null, ...NOT_LEAVING_WHERE }, select: { id: true, name: true } });
}

/** Anota la recomendación dentro de la transacción de quien llama (el alta o los Ajustes), con su rastro. */
export async function recordReferral(tx: Db, input: { referrerOrganizationId: string; referredOrganizationId: string; source: ReferralSource; actorUserId: string; now: Date }) {
  await tx.entityReferral.create({ data: { referrerOrganizationId: input.referrerOrganizationId, referredOrganizationId: input.referredOrganizationId, source: input.source, createdAt: input.now } });
  await tx.auditLog.create({
    data: {
      actorType: 'USER',
      actorUserId: input.actorUserId,
      organizationId: input.referredOrganizationId,
      action: 'organization.referral_recorded',
      targetType: 'Organization',
      targetId: input.referredOrganizationId,
      metadataJson: { referrerOrganizationId: input.referrerOrganizationId, source: input.source }
    }
  });
}

export interface ReferralSettings {
  code: string;
  /** Quién la recomendó, si ya está anotado (solo el nombre público de la entidad). */
  referredBy: { name: string } | null;
  /** Todavía puede escribirlo: no lo ha hecho y no ha publicado nada. */
  canEnter: boolean;
}

/** Lo que enseña el panel: el código propio, quién recomendó a la entidad y si aún puede escribirlo. */
export async function loadReferralSettings(db: KorumPrismaClient, actor: SessionActor, organizationId: string): Promise<ReferralSettings> {
  await authorizeTenant(db, actor, organizationId, { roles: ['DIRECTOR', 'COSIGNER'], action: 'organization.referral_view', targetType: 'Organization', targetId: organizationId });
  const organization = await db.organization.findUnique({
    where: { id: organizationId },
    select: { referralCode: true, referredBy: { select: { referrer: { select: { name: true } } } }, initiatives: { where: PUBLISHED_INITIATIVE_WHERE, select: { id: true }, take: 1 } }
  });
  if (!organization) throw new ResourceNotFoundError('Entidad');
  return { code: organization.referralCode, referredBy: organization.referredBy ? { name: organization.referredBy.referrer.name } : null, canEnter: !organization.referredBy && organization.initiatives.length === 0 };
}

/** La entidad escribe en sus Ajustes quién la recomendó. Solo quienes firman, con su segundo factor, mientras no haya publicado nada. */
export async function setReferrer(db: KorumPrismaClient, actor: SessionActor, organizationId: string, raw: string, now: Date = new Date()): Promise<{ name: string }> {
  const signer = await requireSigner(db, actor, organizationId, 'organization.referral_record');
  const code = normalizeReferralCode(raw);
  if (!code) throw new ReferralError('INVALID_CODE');
  return inTransaction(db, async (tx) => {
    // La fila de la entidad bloqueada ordena dos envíos a la vez y una publicación en curso (que también la actualiza).
    await tx.organization.updateMany({ where: { id: organizationId }, data: { updatedAt: now } });
    const organization = await tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { referralCode: true, referredBy: { select: { id: true } }, initiatives: { where: PUBLISHED_INITIATIVE_WHERE, select: { id: true }, take: 1 } } });
    if (organization.referredBy) throw new ReferralError('ALREADY_SET');
    if (organization.initiatives.length > 0) throw new ReferralError('ALREADY_PUBLISHED');
    if (organization.referralCode === code) throw new ReferralError('OWN_CODE');
    const referrer = await findReferrer(tx, code);
    if (!referrer) throw new ReferralError('UNKNOWN_CODE');
    await recordReferral(tx, { referrerOrganizationId: referrer.id, referredOrganizationId: organizationId, source: 'SETTINGS', actorUserId: signer.userId, now });
    return { name: referrer.name };
  });
}
