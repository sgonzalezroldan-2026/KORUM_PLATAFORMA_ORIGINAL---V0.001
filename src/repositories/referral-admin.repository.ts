import { lastValidDayOf } from '@/core/finance/exemption-rules';
import { referralLotUnused, type ReferralRewardReason } from '@/core/entity/referral-reward-rules';
import type { KorumPrismaClient } from '@/lib/prisma';
import { authorizeSuperadmin, type SessionActor } from './tenant-guard';

/**
 * Quién recomendó a quién, para la consola (Sprint 5.25c, R-25), con la exención por recomendación de cada una (Sprint 5.25e, decisión 84): si se concedió, por qué
 * no o si se anuló, y su importe concedido, usado, disponible y caducado. Solo nombres de entidades e importes de la comisión que KORUM deja de cobrar: ni personas ni
 * dinero de nadie. Cada lectura pasa por `authorizeSuperadmin`.
 */

export type ReferralRewardState = 'PENDING' | 'GRANTED' | 'NOT_GRANTED' | 'CANCELLED';

export interface ReferralReward {
  state: ReferralRewardState;
  reason: ReferralRewardReason | null;
  decidedAt: string | null;
  period: string | null;
  grantedCents: number;
  usedCents: number;
  availableCents: number;
  expiredCents: number;
  /** Último día en que vale (`AAAA-MM-DD`), si se concedió. */
  lastDay: string | null;
  /** Concedida, vigente y sin usar: la consola puede cambiar su importe o anularla. */
  editable: boolean;
}

export interface ReferralRow {
  id: number;
  referrerId: string;
  referrerName: string;
  referredId: string;
  referredName: string;
  source: 'SIGNUP' | 'SETTINGS';
  createdAt: string;
  reward: ReferralReward;
}

const SELECT = {
  id: true,
  source: true,
  createdAt: true,
  rewardStatus: true,
  rewardReason: true,
  rewardDecidedAt: true,
  rewardPeriod: true,
  rewardLot: { select: { grantedCents: true, remainingCents: true, expiredCents: true, expiredAt: true, expiresAt: true } },
  referrer: { select: { id: true, name: true } },
  referred: { select: { id: true, name: true } }
} as const;

interface SelectedRow {
  id: number;
  source: 'SIGNUP' | 'SETTINGS';
  createdAt: Date;
  rewardStatus: 'GRANTED' | 'NOT_GRANTED' | 'CANCELLED' | null;
  rewardReason: ReferralRewardReason | null;
  rewardDecidedAt: Date | null;
  rewardPeriod: string | null;
  rewardLot: { grantedCents: number; remainingCents: number; expiredCents: number; expiredAt: Date | null; expiresAt: Date } | null;
  referrer: { id: string; name: string };
  referred: { id: string; name: string };
}

function rewardOf(row: SelectedRow, now: Date): ReferralReward {
  const lot = row.rewardLot;
  const cancelled = row.rewardStatus === 'CANCELLED';
  const granted = lot?.grantedCents ?? 0;
  // Una exención anulada no se había usado (solo se anula sin usar): ni usada ni disponible. Una vigente que pasó su fecha sin cerrarse cuenta ya como caducada.
  const lapsed = lot !== null && lot.expiredAt === null && now.getTime() >= lot.expiresAt.getTime();
  const available = lot === null || cancelled || lapsed ? 0 : lot.remainingCents;
  const expired = lot === null || cancelled ? 0 : lapsed ? lot.remainingCents : lot.expiredCents;
  return {
    state: row.rewardStatus ?? 'PENDING',
    reason: row.rewardReason,
    decidedAt: row.rewardDecidedAt?.toISOString() ?? null,
    period: row.rewardPeriod,
    grantedCents: granted,
    usedCents: cancelled ? 0 : Math.max(0, granted - available - expired),
    availableCents: available,
    expiredCents: expired,
    lastDay: lot ? lastValidDayOf(lot.expiresAt) : null,
    editable: row.rewardStatus === 'GRANTED' && lot !== null && referralLotUnused(lot, now)
  };
}

const toRow = (row: SelectedRow, now: Date): ReferralRow => ({
  id: row.id,
  referrerId: row.referrer.id,
  referrerName: row.referrer.name,
  referredId: row.referred.id,
  referredName: row.referred.name,
  source: row.source,
  createdAt: row.createdAt.toISOString(),
  reward: rewardOf(row, now)
});

/** Las recomendaciones de la plataforma, la más reciente primero. */
export async function listReferrals(db: KorumPrismaClient, actor: SessionActor, now: Date = new Date()): Promise<ReferralRow[]> {
  await authorizeSuperadmin(db, actor, 'console.referrals', 'Organization');
  const rows = await db.entityReferral.findMany({ select: SELECT, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 500 });
  return rows.map((row) => toRow(row, now));
}

/** Lo de una entidad: quién la recomendó (si alguien) y a quiénes ha traído, con su exención por recomendación. */
export async function getOrganizationReferrals(
  db: KorumPrismaClient,
  actor: SessionActor,
  organizationId: string,
  now: Date = new Date()
): Promise<{ code: string; referredBy: ReferralRow | null; referred: ReferralRow[] }> {
  await authorizeSuperadmin(db, actor, 'console.referrals', 'Organization');
  const [organization, referredBy, referred] = await Promise.all([
    db.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { referralCode: true } }),
    db.entityReferral.findUnique({ where: { referredOrganizationId: organizationId }, select: SELECT }),
    db.entityReferral.findMany({ where: { referrerOrganizationId: organizationId }, select: SELECT, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 100 })
  ]);
  return { code: organization.referralCode, referredBy: referredBy ? toRow(referredBy, now) : null, referred: referred.map((row) => toRow(row, now)) };
}
