import { PUBLISHED_INITIATIVE_WHERE, normalizeReferralCode } from '@/core/entity/referral-rules';
import { referralRewardUsage, type ReferralRewardUsage } from '@/core/entity/referral-reward-rules';
import { lastValidDayOf } from '@/core/finance/exemption-rules';
import { isForProfitSchool } from '@/core/onboarding/for-profit-school';
import type { ReferralSource } from '@/generated/prisma/enums';
import { inTransaction, type Db } from '@/lib/db';
import { reserveAttempt } from '@/lib/rate-limit';
import { REFERRAL_CODE_RULE } from '@/lib/rate-limit-rules';
import type { KorumPrismaClient } from '@/lib/prisma';
import { NOT_LEAVING_WHERE } from '@/repositories/entity-standing';
import { authorizeTenant, ResourceNotFoundError, type SessionActor } from '@/repositories/tenant-guard';
import { requireSigner } from '@/services/panel/kyb.service';
import { loadReferralProgram } from './referral-exemption.service';

/**
 * Recomendación entre entidades (Sprint 5.25c, R-25, decisión 84). Aquí se anota quién recomendó a quién; la exención que recibe la que recomienda (Sprint 5.25e)
 * la decide `referral-exemption.service.ts` y nunca es dinero.
 * Una entidad nueva cuenta una sola recomendación, no se recomienda a sí misma (la base lo vigila) y solo puede escribirla en el alta o, mientras no haya publicado
 * nada, en sus Ajustes. Quién la escribió queda en la auditoría.
 */

export type ReferralFailure = 'INVALID_CODE' | 'UNKNOWN_CODE' | 'OWN_CODE' | 'ALREADY_SET' | 'ALREADY_PUBLISHED' | 'RATE_LIMITED';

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
  /** Exención por recomendación (Sprint 5.25e): el programa de hoy y las entidades que ha traído, con lo que recibió por cada una. */
  reward: ReferralRewardSummary;
}

export interface ReferralRewardSummary {
  /** Programa encendido y la entidad puede recibirla (un colegio con ánimo de lucro no publica campañas con presupuesto). */
  offered: boolean;
  cents: number;
  perYear: number;
  rewardedThisCourse: number;
  referred: Array<{
    name: string;
    state: 'PENDING' | 'GRANTED' | 'NOT_GRANTED' | 'CANCELLED';
    reason: string | null;
    cents: number;
    lastDay: string | null;
    /** De una concedida: lo que queda por usar (0 si ya se usó o caducó) y en qué quedó, como en la consola (`rewardOf` de `referral-admin.repository.ts`). */
    leftCents: number;
    usage: ReferralRewardUsage | null;
  }>;
}


/** Lo que enseña el panel: el código propio, quién recomendó a la entidad y si aún puede escribirlo. */
export async function loadReferralSettings(db: KorumPrismaClient, actor: SessionActor, organizationId: string): Promise<ReferralSettings> {
  await authorizeTenant(db, actor, organizationId, { roles: ['DIRECTOR', 'COSIGNER'], action: 'organization.referral_view', targetType: 'Organization', targetId: organizationId });
  const organization = await db.organization.findUnique({
    where: { id: organizationId },
    select: { referralCode: true, referredBy: { select: { referrer: { select: { name: true } } } }, initiatives: { where: PUBLISHED_INITIATIVE_WHERE, select: { id: true }, take: 1 } }
  });
  if (!organization) throw new ResourceNotFoundError('Entidad');
  return {
    code: organization.referralCode,
    referredBy: organization.referredBy ? { name: organization.referredBy.referrer.name } : null,
    canEnter: !organization.referredBy && organization.initiatives.length === 0,
    reward: await loadRewardSummary(db, organizationId)
  };
}

async function loadRewardSummary(db: KorumPrismaClient, organizationId: string, now: Date = new Date()): Promise<ReferralRewardSummary> {
  const [config, organization, rows] = await Promise.all([
    loadReferralProgram(db),
    db.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { legalForm: true, quotaPeriod: true } }),
    db.entityReferral.findMany({
      // Con su nombre, solo las ya decididas o con la recomendada verificada: cualquiera puede darse de alta con un código público y el nombre que quiera, y un alta
      // sin verificar ni es pública ni debe aparecer en el panel de otra entidad (ni empujar fuera de la lista a las reales).
      where: { referrerOrganizationId: organizationId, OR: [{ rewardStatus: { not: null } }, { referred: { kybStatus: 'VERIFIED' } }] },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 50,
      select: { rewardStatus: true, rewardReason: true, rewardPeriod: true, referred: { select: { name: true } }, rewardLot: { select: { grantedCents: true, remainingCents: true, expiredCents: true, expiredAt: true, expiresAt: true } } }
    })
  ]);
  return {
    offered: config.active && !isForProfitSchool(organization.legalForm),
    cents: config.cents,
    perYear: config.perYear,
    rewardedThisCourse: rows.filter((row) => row.rewardStatus === 'GRANTED' && row.rewardPeriod === organization.quotaPeriod).length,
    referred: rows.map((row) => {
      const granted = row.rewardStatus === 'GRANTED' && row.rewardLot ? row.rewardLot : null;
      const usage = granted ? referralRewardUsage(granted, now) : { leftCents: 0, usage: null };
      return {
        name: row.referred.name,
        state: row.rewardStatus ?? 'PENDING',
        reason: row.rewardReason,
        cents: granted?.grantedCents ?? 0,
        lastDay: granted ? lastValidDayOf(granted.expiresAt) : null,
        ...usage
      };
    })
  };
}

/** La entidad escribe en sus Ajustes quién la recomendó. Solo quienes firman, con su segundo factor, mientras no haya publicado nada. */
export async function setReferrer(db: KorumPrismaClient, actor: SessionActor, organizationId: string, raw: string, now: Date = new Date()): Promise<{ name: string }> {
  const signer = await requireSigner(db, actor, organizationId, 'organization.referral_record');
  // Cada intento cuenta, también el de un código mal escrito: una cuenta firmante no puede probar códigos de otras entidades sin parar (N162).
  if (!(await reserveAttempt(db, `${REFERRAL_CODE_RULE.prefix}${organizationId}`, REFERRAL_CODE_RULE, now))) throw new ReferralError('RATE_LIMITED');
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
