import { liveExemptionLots } from '@/core/finance/exemption-lots';
import { ENTITY_PAID_STATUSES, ENTITY_PUBLISHED_STATUSES, ENTITY_REACHED_STATUSES } from '@/core/measure/metrics-rules';
import { isForProfitSchool } from '@/core/onboarding/for-profit-school';
import { lastValidDayOf } from '@/core/finance/exemption-rules';
import type { KorumPrismaClient } from '@/lib/prisma';
import { listInitiatives } from './initiative.repository';
import { listSigners } from './organization.repository';
import { authorizeTenant, ResourceNotFoundError, type SessionActor } from './tenant-guard';

/**
 * Lecturas del panel de la entidad (Sprint 4.1): la cabecera de gestión, el cuadro de mandos y el kit de medallas. Cada función autoriza primero
 * (`DIRECTOR` o `COSIGNER` de **esa** entidad, `AuditLog` si se deniega) y elige los campos uno a uno: ni el IBAN, ni el CIF, ni el email o el
 * teléfono de las personas firmantes llegan a estas vistas.
 */

const STAFF = ['DIRECTOR', 'COSIGNER'] as const;

const OVERVIEW_VIEW = {
  id: true,
  signatureMode: true,
  slug: true,
  name: true,
  vertical: true,
  legalForm: true,
  walletId: true,
  contactPhone: true,
  phone: true,
  kybStatus: true,
  fiscalAddress: true,
  ley49: true,
  ley49VerifiedAt: true,
  exemptLimitCents: true,
  exemptRemainingCents: true,
  medalRank: true,
  medalRankReachedAt: true,
  medalGrantCourseCents: true,
  medalGrantAvailableCents: true,
  medalGrantUsedInTitle: true,
  completedThisYear: true,
  maintActive: true,
  maintPaidCents: true,
  maintAnnualCapCents: true,
  exemptCapPerCampaignCents: true,
  exemptCapPerCampaignBps: true,
  referralExemptRemainingCents: true,
  quotaPeriod: true
} as const;

/** Una parte de la exención para la pantalla (Sprint 5.18a2): su tipo, lo que queda y su último día (en España). */
export interface ExemptionLotDisplay {
  kind: 'DEFAULT' | 'MEDAL' | 'REFERRAL';
  remainingCents: number;
  lastDay: string;
}

/** Niveles de medalla de la plataforma (reglas globales de la consola): no son de ninguna entidad, pero solo las leen quienes gestionan una. */
async function loadMedalTiers(db: KorumPrismaClient) {
  return db.medalTierConfig.findMany({ orderBy: { rank: 'asc' }, select: { key: true, name: true, icon: true, rank: true, campaignsRequired: true, grantCents: true } });
}

/** Cabecera de gestión: datos de la entidad, las dos personas firmantes con su cargo y los niveles de medalla. */
export async function getPanelOverview(db: KorumPrismaClient, actor: SessionActor, organizationId: string) {
  await authorizeTenant(db, actor, organizationId, { roles: STAFF, action: 'panel.overview', targetType: 'Organization' });
  const [organization, signers, tiers] = await Promise.all([
    db.organization.findUnique({ where: { id: organizationId }, select: OVERVIEW_VIEW }),
    listSigners(db, actor, organizationId),
    loadMedalTiers(db)
  ]);
  if (!organization) throw new ResourceNotFoundError('Entidad');
  // Partes de la exención con su fecha (Sprint 5.18a2): lo que se enseña es lo que vale **ahora**: los cupos de la entidad menos lo que queda en partes ya vencidas que la
  // tarea diaria aún no ha cerrado (`syncExemptionLots` hace lo mismo al escribir). Solo lee.
  const now = new Date();
  const [lots, due, gone] = await Promise.all([
    liveExemptionLots(db, organizationId, organization.quotaPeriod, now),
    db.exemptionLot.groupBy({ by: ['kind'], where: { organizationId, period: organization.quotaPeriod, expiredAt: null, expiresAt: { lte: now } }, _sum: { remainingCents: true } }),
    // Lo que caducó sin usarse en el curso: la cabecera lo dice, para que «sin beca» no parezca que nunca la hubo.
    db.exemptionLot.findMany({ where: { organizationId, period: organization.quotaPeriod, OR: [{ expiredAt: { not: null }, expiredCents: { gt: 0 } }, { expiredAt: null, remainingCents: { gt: 0 }, expiresAt: { lte: now } }] }, orderBy: { expiresAt: 'asc' }, select: { kind: true, expiresAt: true, expiredCents: true, remainingCents: true, expiredAt: true } })
  ]);
  const dueOf = (kind: ExemptionLotDisplay['kind']) => due.find((row) => row.kind === kind)?._sum.remainingCents ?? 0;
  const exemptionLots: ExemptionLotDisplay[] = lots.map((lot) => ({ kind: lot.kind, remainingCents: lot.remainingCents, lastDay: lastValidDayOf(lot.expiresAt) }));
  const expiredLots: ExemptionLotDisplay[] = gone.map((lot) => ({ kind: lot.kind, remainingCents: lot.expiredAt === null ? lot.remainingCents : lot.expiredCents, lastDay: lastValidDayOf(lot.expiresAt) }));
  // El domicilio fiscal no sale de aquí: la cabecera y el cuadro de mandos solo saben si falta (decisión 183, aviso de la entidad sin domicilio).
  const { fiscalAddress, legalForm, ...withoutAddress } = organization;
  // Un colegio con ánimo de lucro no publica campañas con presupuesto (decisión 242): sin cupos ni «Campañas vencidas», salvo que ya tuviera alguna que acabar (decisión 245).
  const forProfitSchool = isForProfitSchool(legalForm);
  const hideBudgetSections = forProfitSchool && (await db.initiative.count({ where: { organizationId, format: 'BUDGET', status: { notIn: ['BUDGETING', 'CANCELLED'] } } })) === 0;
  const shown = { ...withoutAddress, forProfitSchool, hideBudgetSections, fiscalAddressMissing: !fiscalAddress?.trim(), exemptRemainingCents: Math.max(0, organization.exemptRemainingCents - dueOf('DEFAULT')), medalGrantAvailableCents: Math.max(0, organization.medalGrantAvailableCents - dueOf('MEDAL')),
    referralExemptRemainingCents: Math.max(0, organization.referralExemptRemainingCents - dueOf('REFERRAL'))
  };
  // Primera firma (dirección) antes que la segunda (cofirmante): es el orden en que se firma y en que lo cuenta la pantalla.
  const byRole = (role: string) => (role === 'DIRECTOR' ? 0 : 1);
  return { organization: { ...shown, exemptionLots, expiredLots }, signers: [...signers].sort((a, b) => byRole(a.role) - byRole(b.role)), tiers, menu: await loadMenuContent(db, organizationId, now) };
}

/**
 * «Campañas vencidas» y «Fondo de actividades» solo salen en el menú cuando tienen algo que enseñar (Sprint 5.25b, R-12): la primera, alguna campaña vencida,
 * en votación, devolviéndose o ya resuelta; el segundo, algún ingreso o liquidación. Sus direcciones no cambian (los emails siguen llevando a ellas).
 */
async function loadMenuContent(db: KorumPrismaClient, organizationId: string, now: Date): Promise<{ expired: boolean; fund: boolean }> {
  const [expired, deposits, payouts] = await Promise.all([
    db.initiative.count({
      where: {
        organizationId,
        OR: [{ status: { in: ['EXPIRED', 'RESIZE_VOTING', 'REFUNDING'] } }, { status: 'REFUNDED', closesAt: { lt: now } }, { status: { in: ['GOAL_REACHED', 'CLOSED'] }, resizePoll: { status: 'CLOSED_APPROVED' } }]
      }
    }),
    db.activityFundDeposit.count({ where: { organizationId } }),
    db.activityFundPayout.count({ where: { organizationId } })
  ]);
  return { expired: expired > 0, fund: deposits + payouts > 0 };
}

/** Cuadro de mandos: las iniciativas de la entidad (todas, sin PIN de portería) y los comercios activos. */
export async function getDashboardData(db: KorumPrismaClient, actor: SessionActor, organizationId: string, now: Date) {
  const initiatives = await listInitiatives(db, actor, organizationId);
  const [activeSponsors, milestones] = await Promise.all([countActiveSponsors(db, organizationId, now), getEntityMilestones(db, organizationId)]);
  return { initiatives, activeSponsors, milestones };
}

/**
 * Los hitos de la entidad para «Vuestro camino en KORUM» (Sprint 5.27a, decisión 268): si ya publicó, cobró una aportación, consiguió una meta y recibió una liquidación, con las
 * mismas definiciones que «Medición». Solo cuatro sí o no sobre lo suyo; se lee tras la guardia de `listInitiatives`. Sin tablas nuevas.
 */
async function getEntityMilestones(db: KorumPrismaClient, organizationId: string) {
  const [published, paid, goalReached, paidOut] = await Promise.all([
    db.initiative.findFirst({ where: { organizationId, status: { in: [...ENTITY_PUBLISHED_STATUSES] } }, select: { id: true } }),
    db.contribution.findFirst({ where: { organizationId, status: { in: [...ENTITY_PAID_STATUSES] } }, select: { id: true } }),
    db.initiative.findFirst({ where: { organizationId, OR: [{ goalReachedAt: { not: null } }, { status: { in: [...ENTITY_REACHED_STATUSES] } }] }, select: { id: true } }),
    db.escrowPayout.findFirst({ where: { organizationId, status: 'EXECUTED' }, select: { id: true } })
  ]);
  return { published: published !== null, paid: paid !== null, goalReached: goalReached !== null, paidOut: paidOut !== null };
}

/** Comercios amigos activos: cobrados, aprobados por el centro y dentro de su vigencia. */
async function countActiveSponsors(db: KorumPrismaClient, organizationId: string, now: Date): Promise<number> {
  return db.sponsor.count({ where: { organizationId, status: { in: ['APPROVED', 'CREDIT_POOL'] }, paidAt: { not: null }, expiresAt: { gt: now } } });
}

/**
 * Cifras reales para el informe de la medalla: las campañas que contaron para la medalla en el curso vigente (`quotaPeriod`; desde el Sprint 5.18a, las campañas con
 * presupuesto liquidadas en él, las mismas que suman al contador del curso) con lo recaudado en cada una, y los comercios activos. Lo recaudado sale del contador de la iniciativa, que se actualiza en la misma transacción que el asiento.
 */
export async function getMedalImpact(db: KorumPrismaClient, actor: SessionActor, organizationId: string, now: Date) {
  await authorizeTenant(db, actor, organizationId, { roles: STAFF, action: 'panel.medal_report', targetType: 'Organization' });
  const organization = await db.organization.findUnique({ where: { id: organizationId }, select: { name: true, quotaPeriod: true, medalRank: true } });
  if (!organization) throw new ResourceNotFoundError('Entidad');
  const [achievements, activeSponsors, tiers] = await Promise.all([
    db.initiative.findMany({
      where: { organizationId, medalCountedAt: { not: null }, ...(organization.quotaPeriod ? { medalCountedPeriod: organization.quotaPeriod } : {}) },
      orderBy: { id: 'asc' },
      select: { title: true, raisedCents: true }
    }),
    countActiveSponsors(db, organizationId, now),
    loadMedalTiers(db)
  ]);
  return { organization, achievements, activeSponsors, tiers };
}
