import type { KorumPrismaClient } from '@/lib/prisma';
import { authorizeSuperadmin, type SessionActor } from './tenant-guard';

/**
 * Quién recomendó a quién, para la consola (Sprint 5.25c, R-25). Solo nombres de entidades, cuándo y por dónde se anotó: ni personas ni dinero (la exención por
 * recomendación llega en el 5.25e). Cada lectura pasa por `authorizeSuperadmin`.
 */

export interface ReferralRow {
  id: number;
  referrerId: string;
  referrerName: string;
  referredId: string;
  referredName: string;
  source: 'SIGNUP' | 'SETTINGS';
  createdAt: string;
}

const SELECT = {
  id: true,
  source: true,
  createdAt: true,
  referrer: { select: { id: true, name: true } },
  referred: { select: { id: true, name: true } }
} as const;

const toRow = (row: { id: number; source: 'SIGNUP' | 'SETTINGS'; createdAt: Date; referrer: { id: string; name: string }; referred: { id: string; name: string } }): ReferralRow => ({
  id: row.id,
  referrerId: row.referrer.id,
  referrerName: row.referrer.name,
  referredId: row.referred.id,
  referredName: row.referred.name,
  source: row.source,
  createdAt: row.createdAt.toISOString()
});

/** Las recomendaciones de la plataforma, la más reciente primero. */
export async function listReferrals(db: KorumPrismaClient, actor: SessionActor): Promise<ReferralRow[]> {
  await authorizeSuperadmin(db, actor, 'console.referrals', 'Organization');
  const rows = await db.entityReferral.findMany({ select: SELECT, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 500 });
  return rows.map(toRow);
}

/** Lo de una entidad: quién la recomendó (si alguien) y a quiénes ha traído. */
export async function getOrganizationReferrals(db: KorumPrismaClient, actor: SessionActor, organizationId: string): Promise<{ code: string; referredBy: ReferralRow | null; referred: ReferralRow[] }> {
  await authorizeSuperadmin(db, actor, 'console.referrals', 'Organization');
  const [organization, referredBy, referred] = await Promise.all([
    db.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { referralCode: true } }),
    db.entityReferral.findUnique({ where: { referredOrganizationId: organizationId }, select: SELECT }),
    db.entityReferral.findMany({ where: { referrerOrganizationId: organizationId }, select: SELECT, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 100 })
  ]);
  return { code: organization.referralCode, referredBy: referredBy ? toRow(referredBy) : null, referred: referred.map(toRow) };
}
