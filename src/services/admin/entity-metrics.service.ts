import { calendarDaysBetween } from '@/core/finance/entity-debt-rules';
import { campaignReminderStage, type CampaignReminderKind } from '@/core/entity/reminder-rules';
import type { CampaignRatingName } from '@/core/measure/funnel-rules';
import { ATTENTION_LIST_MAX, bpsOf, ENTITY_PAID_STATUSES, ENTITY_PUBLISHED_STATUSES, ENTITY_REACHED_STATUSES, entityFunnel, isInactive, median, type EntityFunnelStage, type EntityProgress } from '@/core/measure/metrics-rules';
import type { Db } from '@/lib/db';

/**
 * Lo que la consola enseña de las entidades (Sprint 5.26, P19; R-28 y R-34): el embudo desde el alta hasta la primera liquidación, las campañas conseguidas, la
 * mediana de la doble firma, las respuestas de «¿Cómo ha ido?» y las dos listas de atención (entidades sin actividad en 60 días y campañas por debajo del ritmo).
 */

export interface InactiveEntityRow {
  organizationId: string;
  name: string;
  slug: string;
  /** Lo último que publicó o cobró; `null` si nunca lo hizo. */
  lastActivityAt: Date | null;
  daysSince: number;
}

export interface SlowCampaignRow {
  initiativeId: number;
  title: string;
  organizationId: string;
  organizationName: string;
  stage: CampaignReminderKind;
  raisedBps: number;
  contributions: number;
  daysLeft: number;
}

export interface FeedbackRow {
  organizationId: string;
  name: string;
  total: number;
  ratings: Record<CampaignRatingName, number>;
}

export interface EntityMetrics {
  funnel: Record<EntityFunnelStage, number>;
  campaigns: { closed: number; reached: number; reachedBps: number | null; averageContributions: number | null };
  doubleSignMedianHours: number | null;
  doubleSignSamples: number;
  activeEntities: number;
  repeatEntities: number;
  publishingEntities: number;
  feedbackTotals: Record<CampaignRatingName, number> & { skipped: number };
  /** Comercios en publicidad cuyo año venció en el periodo y cuántos renovaron (Sprint 5.27b): sale de las filas de comercios, sin tocar nada de ellos. */
  merchants: { expired: number; renewed: number; renewedBps: number | null };
  feedbackByEntity: FeedbackRow[];
  inactive: InactiveEntityRow[];
  slow: SlowCampaignRow[];
}

// Qué cuenta como publicada, conseguida y pagada se comparte con «Vuestro camino en KORUM» del panel (`metrics-rules.ts`).
const PUBLISHED_STATUSES = ENTITY_PUBLISHED_STATUSES;
const FINISHED_STATUSES = ['GOAL_REACHED', 'CLOSED', 'EXPIRED', 'REFUNDING', 'REFUNDED'] as const;
const REACHED_STATUSES = ENTITY_REACHED_STATUSES;
const PAID_STATUSES = ENTITY_PAID_STATUSES;
const ACTIVE_WINDOW_DAYS = 30;

export async function loadEntityMetrics(db: Db, since: Date | null, now: Date, listMax: number = ATTENTION_LIST_MAX): Promise<EntityMetrics> {
  const createdFilter = since ? { createdAt: { gte: since } } : {};
  const activeSince = new Date(now.getTime() - ACTIVE_WINDOW_DAYS * 86_400_000);
  const campaign = { ticketSubtype: null };

  // Un comercio de publicidad cuyo año venció en el periodo: renovó si hay una fila pagada que apunta a la suya (una renovación es una fila nueva).
  const expiredYears = { mode: 'ADVERTISING' as const, amplifiesId: null, duplicateHeldUntil: null, paidAt: { not: null }, status: { in: ['APPROVED' as const, 'CREDIT_POOL' as const] }, expiresAt: { lt: now, ...(since ? { gte: since } : {}) } };

  const [cohort, publishedBy, paidBy, goalBy, payoutBy, publishedCount, closed, reached, contributions, signatures, activePaid, feedback, fundraising, expiredMerchants, renewedMerchants] =
    await Promise.all([
      db.organization.findMany({ where: { archivedAt: null, ...createdFilter }, select: { id: true, name: true, slug: true, createdAt: true, kybSubmittedAt: true, kybStatus: true } }),
      db.initiative.groupBy({ by: ['organizationId'], where: { status: { in: [...PUBLISHED_STATUSES] } }, _count: { _all: true }, _max: { createdAt: true } }),
      db.contribution.groupBy({ by: ['organizationId'], where: { status: { in: [...PAID_STATUSES] } }, _max: { createdAt: true } }),
      db.initiative.groupBy({ by: ['organizationId'], where: { OR: [{ goalReachedAt: { not: null } }, { status: { in: [...REACHED_STATUSES] } }] }, _count: { _all: true } }),
      db.escrowPayout.groupBy({ by: ['organizationId'], where: { status: 'EXECUTED' }, _count: { _all: true } }),
      db.initiative.count({ where: { ...campaign, status: { in: [...PUBLISHED_STATUSES] }, ...createdFilter } }),
      db.initiative.count({ where: { ...campaign, status: { in: [...FINISHED_STATUSES] }, ...(since ? { closesAt: { gte: since } } : {}) } }),
      db.initiative.count({ where: { ...campaign, status: { in: [...REACHED_STATUSES] }, ...(since ? { closesAt: { gte: since } } : {}) } }),
      db.contribution.count({ where: { type: 'DONATION', walletSubscriptionId: null, status: { in: [...PAID_STATUSES] }, ...createdFilter } }),
      db.doubleCheckSignature.findMany({ where: { targetType: { in: ['ESCROW_PAYOUT', 'ACTIVITY_FUND_PAYOUT'] }, ...(since ? { signedAt: { gte: since } } : {}) }, select: { payoutId: true, fundPayoutId: true, signedAt: true } }),
      db.contribution.groupBy({ by: ['organizationId'], where: { status: { in: [...PAID_STATUSES] }, createdAt: { gte: activeSince }, organization: { archivedAt: null } } }),
      db.campaignFeedback.findMany({ where: since ? { answeredAt: { gte: since } } : {}, select: { organizationId: true, rating: true } }),
      db.initiative.findMany({
        where: { ...campaign, status: 'FUNDRAISING' },
        select: { id: true, title: true, organizationId: true, closesAt: true, quotaReservedAt: true, createdAt: true, raisedCents: true, goalCents: true, totalContributions: true, organization: { select: { name: true } } }
      }),
      db.sponsor.count({ where: expiredYears }),
      db.sponsor.count({ where: { ...expiredYears, renewals: { some: { paidAt: { not: null }, status: { in: ['APPROVED', 'CREDIT_POOL'] } } } } })
    ]);

  const has = <T extends { organizationId: string }>(rows: readonly T[]): Set<string> => new Set(rows.map((row) => row.organizationId));
  const published = has(publishedBy);
  const paid = has(paidBy);
  const goal = has(goalBy);
  const payout = has(payoutBy);
  const progress: EntityProgress[] = cohort.map((entity) => ({
    documentsSent: entity.kybSubmittedAt !== null,
    verified: entity.kybStatus === 'VERIFIED',
    published: published.has(entity.id),
    paid: paid.has(entity.id),
    goalReached: goal.has(entity.id),
    paidOut: payout.has(entity.id)
  }));

  // La doble firma: el tiempo entre la primera y la segunda firma de cada liquidación.
  const byTarget = new Map<string, number[]>();
  for (const signature of signatures) {
    const key = signature.payoutId !== null ? `p${signature.payoutId}` : signature.fundPayoutId !== null ? `f${signature.fundPayoutId}` : null;
    if (key) byTarget.set(key, [...(byTarget.get(key) ?? []), signature.signedAt.getTime()]);
  }
  const gapsHours = [...byTarget.values()].filter((times) => times.length >= 2).map((times) => (Math.max(...times) - Math.min(...times)) / 3_600_000);

  const repeat = publishedBy.filter((row) => row._count._all >= 2).length;

  const feedbackTotals = { VERY_GOOD: 0, GOOD: 0, OK: 0, BAD: 0, skipped: 0 };
  const everyone = await db.organization.findMany({ where: { archivedAt: null }, select: { id: true, name: true, slug: true, createdAt: true } });
  const nameOf = new Map(everyone.map((entity) => [entity.id, entity.name]));
  const feedbackByOrg = new Map<string, FeedbackRow>();
  for (const answer of feedback) {
    if (answer.rating === null) feedbackTotals.skipped += 1;
    else feedbackTotals[answer.rating] += 1;
    if (answer.rating === null) continue;
    const row = feedbackByOrg.get(answer.organizationId) ?? { organizationId: answer.organizationId, name: nameOf.get(answer.organizationId) ?? answer.organizationId, total: 0, ratings: { VERY_GOOD: 0, GOOD: 0, OK: 0, BAD: 0 } };
    row.total += 1;
    row.ratings[answer.rating] += 1;
    feedbackByOrg.set(answer.organizationId, row);
  }

  const lastPublishBy = new Map(publishedBy.map((row) => [row.organizationId, row._max.createdAt]));
  const lastPaidBy = new Map(paidBy.map((row) => [row.organizationId, row._max.createdAt]));
  const inactive = everyone
    .map((entity) => {
      const times = [lastPublishBy.get(entity.id), lastPaidBy.get(entity.id)].flatMap((time) => (time ? [time.getTime()] : []));
      const lastActivityAt = times.length > 0 ? new Date(Math.max(...times)) : null;
      return { entity, lastActivityAt };
    })
    .filter(({ entity, lastActivityAt }) => isInactive({ createdAt: entity.createdAt, lastActivityAt }, now))
    .map(({ entity, lastActivityAt }): InactiveEntityRow => ({
      organizationId: entity.id,
      name: entity.name,
      slug: entity.slug,
      lastActivityAt,
      daysSince: calendarDaysBetween(lastActivityAt ?? entity.createdAt, now)
    }))
    .sort((a, b) => b.daysSince - a.daysSince || a.name.localeCompare(b.name))
    .slice(0, listMax);

  const slow = fundraising
    .flatMap((initiative): SlowCampaignRow[] => {
      const stage = campaignReminderStage(
        { publishedAt: initiative.quotaReservedAt ?? initiative.createdAt, closesAt: initiative.closesAt, raisedCents: initiative.raisedCents, goalCents: initiative.goalCents },
        now
      );
      if (!stage) return [];
      return [
        {
          initiativeId: initiative.id,
          title: initiative.title,
          organizationId: initiative.organizationId,
          organizationName: initiative.organization.name,
          stage,
          raisedBps: bpsOf(initiative.raisedCents, initiative.goalCents) ?? 0,
          contributions: initiative.totalContributions,
          daysLeft: calendarDaysBetween(now, initiative.closesAt)
        }
      ];
    })
    .sort((a, b) => a.daysLeft - b.daysLeft || a.initiativeId - b.initiativeId)
    .slice(0, listMax);

  return {
    funnel: entityFunnel(progress),
    campaigns: {
      closed,
      reached,
      reachedBps: bpsOf(reached, closed),
      averageContributions: publishedCount > 0 ? Math.round((contributions / publishedCount) * 10) / 10 : null
    },
    doubleSignMedianHours: median(gapsHours),
    doubleSignSamples: gapsHours.length,
    activeEntities: activePaid.length,
    repeatEntities: repeat,
    publishingEntities: publishedBy.length,
    feedbackTotals,
    merchants: { expired: expiredMerchants, renewed: renewedMerchants, renewedBps: bpsOf(renewedMerchants, expiredMerchants) },
    feedbackByEntity: [...feedbackByOrg.values()].sort((a, b) => b.total - a.total || a.name.localeCompare(b.name)),
    inactive,
    slow
  };
}
