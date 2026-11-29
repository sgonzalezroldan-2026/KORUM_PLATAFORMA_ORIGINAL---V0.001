import { textChangedSinceReview } from '@/core/studio/exempt-review-rules';
import type { Db } from '@/lib/db';

/**
 * Bandeja «Campañas al 0 % por revisar» de la consola (Sprint 5.18a3, decisiones 138 a 141). Quien llama ya pasó `authorizeSuperadmin`. Sin datos personales:
 * la entidad, la campaña tal como se envió (título, descripción, categoría, meta y destino declarado), el justificante (solo si lo hay) y los plazos.
 *
 * - **Por revisar:** las pendientes; primero las que traen justificante (decisión 140) y, entre ellas, las que antes vencen.
 * - **Recaudando al 0 %:** la lista de siempre (`loadExemptCampaigns`), con cómo se publicó cada una (aprobada, sola a los 5 días o sin revisión previa) y la marca
 *   «texto cambiado desde la revisión», con el antes y el después (decisión 141).
 */

export interface ExemptReviewTrayItem {
  reviewId: number;
  initiativeId: number;
  organizationId: string;
  organizationName: string;
  organizationSlug: string;
  title: string;
  description: string;
  category: string;
  goalCents: number;
  purposeType: string;
  payeeName: string;
  activityOn: string | null;
  evidenceFileId: string | null;
  submittedAt: string;
  deadlineAt: string;
  /** El candado de palabras saltó alguna vez en esta campaña (su texto pareció de equipamiento). */
  lockTriggered: boolean;
  /** Veces que KORUM ya la rechazó antes. */
  previousRejections: number;
}

const LIMIT = 100;

export async function loadExemptReviewTray(db: Db): Promise<ExemptReviewTrayItem[]> {
  const pending = await db.exemptCampaignReview.findMany({
    where: { status: 'PENDING' },
    orderBy: [{ deadlineAt: 'asc' }, { id: 'asc' }],
    take: LIMIT,
    select: {
      id: true,
      initiativeId: true,
      organizationId: true,
      title: true,
      description: true,
      category: true,
      goalCents: true,
      purposeType: true,
      payeeName: true,
      activityOn: true,
      evidenceFileId: true,
      submittedAt: true,
      deadlineAt: true,
      organization: { select: { name: true, slug: true } }
    }
  });
  if (pending.length === 0) return [];
  const ids = pending.map((review) => review.initiativeId);
  const evidenceIds = pending.map((review) => review.evidenceFileId).filter((id): id is string => id !== null);
  const [locks, rejections, liveEvidence] = await Promise.all([
    db.auditLog.findMany({ where: { action: { in: ['studio.semantic_lock_triggered', 'studio.semantic_lock_after_publish'] }, targetType: 'Initiative', targetId: { in: ids.map(String) } }, select: { targetId: true }, distinct: ['targetId'] }),
    db.exemptCampaignReview.groupBy({ by: ['initiativeId'], where: { initiativeId: { in: ids }, status: 'REJECTED' }, _count: { _all: true } }),
    // Un justificante que la purga ya borró no cuenta ni adelanta la revisión (auditoría antifraude del 5.18a3, H9).
    evidenceIds.length > 0 ? db.fileAsset.findMany({ where: { id: { in: evidenceIds }, deletedAt: null }, select: { id: true } }) : Promise.resolve([])
  ]);
  const live = new Set(liveEvidence.map((file) => file.id));
  const locked = new Set(locks.map((lock) => Number(lock.targetId)));
  const rejected = new Map(rejections.map((row) => [row.initiativeId, row._count._all]));
  const items = pending.map(
    (review): ExemptReviewTrayItem => ({
      reviewId: review.id,
      initiativeId: review.initiativeId,
      organizationId: review.organizationId,
      organizationName: review.organization.name,
      organizationSlug: review.organization.slug,
      title: review.title,
      description: review.description,
      category: review.category,
      goalCents: review.goalCents,
      purposeType: review.purposeType,
      payeeName: review.payeeName,
      activityOn: review.activityOn,
      evidenceFileId: review.evidenceFileId !== null && live.has(review.evidenceFileId) ? review.evidenceFileId : null,
      submittedAt: review.submittedAt.toISOString(),
      deadlineAt: review.deadlineAt.toISOString(),
      lockTriggered: locked.has(review.initiativeId),
      previousRejections: rejected.get(review.initiativeId) ?? 0
    })
  );
  // Primero las que traen justificante; dentro de cada grupo, las que antes vencen (el orden de la consulta).
  return [...items.filter((item) => item.evidenceFileId !== null), ...items.filter((item) => item.evidenceFileId === null)];
}

/** Lo que se sabe de la revisión de una campaña ya publicada al 0 %: cómo se publicó y si su texto ha cambiado desde entonces. */
export interface PublishedReviewFacts {
  review: 'APPROVED' | 'AUTO_APPROVED' | 'PENDING' | 'NONE';
  /** Lo que se revisó y lo que pone ahora: la descripción y, si cambió, el premio del reto. */
  textChange: { before: string; after: string; rewardBefore: string | null; rewardAfter: string | null } | null;
}

export async function loadPublishedReviewFacts(db: Db, initiatives: ReadonlyArray<{ id: number; title: string; description: string; rewardText: string | null }>): Promise<Map<number, PublishedReviewFacts>> {
  const facts = new Map<number, PublishedReviewFacts>();
  if (initiatives.length === 0) return facts;
  const reviews = await db.exemptCampaignReview.findMany({
    where: { initiativeId: { in: initiatives.map((initiative) => initiative.id) }, publishedAt: { not: null } },
    orderBy: { id: 'desc' },
    select: { initiativeId: true, status: true, title: true, description: true, rewardText: true }
  });
  const pending = new Set((await db.exemptCampaignReview.findMany({ where: { initiativeId: { in: initiatives.map((initiative) => initiative.id) }, status: 'PENDING' }, select: { initiativeId: true } })).map((row) => row.initiativeId));
  const latest = new Map<number, (typeof reviews)[number]>();
  for (const review of reviews) if (!latest.has(review.initiativeId)) latest.set(review.initiativeId, review);
  for (const initiative of initiatives) {
    const review = latest.get(initiative.id);
    if (pending.has(initiative.id)) {
      facts.set(initiative.id, { review: 'PENDING', textChange: null });
      continue;
    }
    if (!review || (review.status !== 'APPROVED' && review.status !== 'AUTO_APPROVED')) {
      facts.set(initiative.id, { review: 'NONE', textChange: null });
      continue;
    }
    const changed = textChangedSinceReview(review, initiative);
    const rewardChanged = (review.rewardText ?? '').trim() !== (initiative.rewardText ?? '').trim();
    facts.set(initiative.id, { review: review.status, textChange: changed ? { before: review.description, after: initiative.description, rewardBefore: rewardChanged ? review.rewardText : null, rewardAfter: rewardChanged ? initiative.rewardText : null } : null });
  }
  return facts;
}

/** Cuántas esperan revisión y cuántas vencen en menos de un día: la franja de la portada de la consola. */
export async function countPendingExemptReviews(db: Db, now: Date): Promise<{ pending: number; dueSoon: number }> {
  const [pending, dueSoon] = await Promise.all([
    db.exemptCampaignReview.count({ where: { status: 'PENDING' } }),
    db.exemptCampaignReview.count({ where: { status: 'PENDING', deadlineAt: { lte: new Date(now.getTime() + 86_400_000) } } })
  ]);
  return { pending, dueSoon };
}
