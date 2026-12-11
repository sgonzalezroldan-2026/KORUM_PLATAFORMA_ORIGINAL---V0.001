import { invalidRuleFields } from '@/core/admin/global-rules';
import { notifySigners } from '@/core/jobs/notify';
import { assertVerifiedSuperadmin, revalidateActor, type VerifiedSuperadminActor } from '@/core/security/verified-actor';
import { exemptDecisionSchema, type ExemptRejectReason } from '@/core/studio/exempt-review-rules';
import { inTransaction, type Db } from '@/lib/db';
import { publishReviewedCampaign, type ReviewPublishOutcome } from '@/services/panel/exempt-review-publish';

/**
 * Decisión del Super-Admin sobre una campaña al 0 % en revisión (Sprint 5.18a3, decisiones 138 y 139), y la publicación sola a los 5 días.
 *
 * - **Aprobar:** con el Super-Admin verificado (TOTP de hace menos de 10 minutos), una nota opcional y auditoría. La campaña se publica en el acto, con el sello
 *   «Causa solidaria revisada por KORUM», y quienes firman reciben el aviso (`exemptReview.approved`).
 * - **Rechazar:** con un motivo de la lista cerrada y un texto que lo explica (al menos 10 caracteres), que llega a quienes firman por email
 *   (`exemptReview.rejected`) y se ve en el Estudio. La campaña vuelve a ser un borrador: si se corrige y se publica otra vez al 0 %, vuelve a revisión.
 * - **Sin respuesta en 5 días** (`publishDueExemptReviews`, desde la tarea diaria `CAMPAIGN_EXPIRY`): se publica sola, sin sello.
 *
 * Cada decisión cambia el estado con una escritura condicional (`PENDING` → …): dos personas a la vez, o un doble clic, solo decide una.
 */

export type ExemptReviewRejection = 'INVALID' | 'NOT_FOUND' | 'NOT_PENDING' | 'EXPIRED';

export class ExemptReviewDecisionError extends Error {
  constructor(
    readonly reason: ExemptReviewRejection,
    readonly fields: string[] = []
  ) {
    super(`No se puede decidir la revisión de la campaña: ${reason}.`);
    this.name = 'ExemptReviewDecisionError';
  }
}

export type ExemptDecisionResult = { decision: 'APPROVED'; outcome: ReviewPublishOutcome } | { decision: 'REJECTED'; reason: ExemptRejectReason };

export async function decideExemptReview(db: Db, actor: VerifiedSuperadminActor, reviewId: number, raw: unknown, now: Date = new Date()): Promise<ExemptDecisionResult> {
  assertVerifiedSuperadmin(actor, 'exempt_review.decide', now);
  if (!Number.isSafeInteger(reviewId) || reviewId < 1 || reviewId > 2_147_483_647) throw new ExemptReviewDecisionError('NOT_FOUND');
  const parsed = exemptDecisionSchema.safeParse(raw);
  if (!parsed.success) throw new ExemptReviewDecisionError('INVALID', invalidRuleFields(parsed.error));
  const input = parsed.data;

  await inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'exempt_review.decide', now);
    const note = input.note && input.note.trim() !== '' ? input.note.trim() : null;
    const data =
      input.decision === 'APPROVE'
        ? { status: 'APPROVED' as const, decidedAt: now, decidedById: actor.userId, decisionNote: note }
        : { status: 'REJECTED' as const, decidedAt: now, decidedById: actor.userId, rejectReason: input.reason, decisionNote: note };
    // Solo dentro de su plazo: pasados los 5 días ya no decide nadie, se publica sola (auditoría antifraude del 5.18a3, H3).
    const { count } = await tx.exemptCampaignReview.updateMany({ where: { id: reviewId, status: 'PENDING', deadlineAt: { gt: now } }, data });
    if (count === 0) {
      const exists = await tx.exemptCampaignReview.findUnique({ where: { id: reviewId }, select: { status: true } });
      throw new ExemptReviewDecisionError(!exists ? 'NOT_FOUND' : exists.status === 'PENDING' ? 'EXPIRED' : 'NOT_PENDING');
    }
    const review = await tx.exemptCampaignReview.findUniqueOrThrow({ where: { id: reviewId }, select: { initiativeId: true, organizationId: true, title: true } });
    // Rechazada, la entidad ya puede corregirla. Aprobada, sigue bloqueada hasta que se publique (o se anote por qué no pudo): ningún guardado se cuela entre medias (H1).
    if (input.decision === 'REJECT') await tx.initiative.updateMany({ where: { id: review.initiativeId, organizationId: review.organizationId }, data: { exemptReviewDeadlineAt: null } });
    await tx.auditLog.create({
      data: {
        actorType: 'USER',
        actorUserId: actor.userId,
        organizationId: review.organizationId,
        action: input.decision === 'APPROVE' ? 'exempt_review.approved' : 'exempt_review.rejected',
        targetType: 'Initiative',
        targetId: String(review.initiativeId),
        metadataJson: { reviewId, ...(input.decision === 'REJECT' ? { reason: input.reason } : {}), noteLength: note?.length ?? 0 }
      }
    });
    if (input.decision === 'REJECT') {
      await notifySigners(tx, review.organizationId, 'exemptReview.rejected', String(reviewId), { title: review.title, reason: input.reason, note: note ?? '', initiativeId: review.initiativeId });
    }
  });

  if (input.decision === 'REJECT') return { decision: 'REJECTED', reason: input.reason };
  return { decision: 'APPROVED', outcome: await publishReviewedCampaign(db, reviewId, now, actor.userId) };
}

/** Una aprobación cuya publicación se cortó (el proceso se paró entre la decisión y la publicación) se reintenta pasados estos minutos. */
const STUCK_APPROVAL_MINUTES = 10;

export interface DueReviewsResult {
  autoApproved: number;
  published: number;
  failed: number;
  hasMore: boolean;
  /** El primer error inesperado: una campaña que falla no frena a las demás, y la tarea falla al final. */
  failure: unknown;
}

/**
 * Publica sola, sin sello, cada campaña cuya revisión lleva sus 5 días sin respuesta (decisión 138), y reintenta las aprobaciones que quedaron sin publicar
 * ni motivo. Idempotente: una revisión ya decidida no se toca y una ya publicada no se publica dos veces.
 */
export async function publishDueExemptReviews(db: Db, now: Date, batchSize: number, deadline?: number): Promise<DueReviewsResult> {
  const result: DueReviewsResult = { autoApproved: 0, published: 0, failed: 0, hasMore: false, failure: null };
  const attempt = async (id: number) => {
    try {
      const outcome = await publishReviewedCampaign(db, id, now, null);
      if (outcome.published) result.published += 1;
      else if (outcome.failure) result.failed += 1;
    } catch (error) {
      result.failure ??= error;
    }
  };
  const due = await db.exemptCampaignReview.findMany({ where: { status: 'PENDING', deadlineAt: { lte: now } }, orderBy: { id: 'asc' }, take: batchSize, select: { id: true } });
  const stuck = await db.exemptCampaignReview.findMany({
    where: { status: { in: ['APPROVED', 'AUTO_APPROVED'] }, publishedAt: null, publishFailure: null, decidedAt: { lte: new Date(now.getTime() - STUCK_APPROVAL_MINUTES * 60_000) } },
    orderBy: { id: 'asc' },
    take: batchSize,
    select: { id: true }
  });
  result.hasMore = due.length === batchSize || stuck.length === batchSize;
  for (const { id } of due) {
    if (deadline !== undefined && Date.now() > deadline) return { ...result, hasMore: true };
    const approved = await inTransaction(db, async (tx) => {
      const { count } = await tx.exemptCampaignReview.updateMany({ where: { id, status: 'PENDING', deadlineAt: { lte: now } }, data: { status: 'AUTO_APPROVED', decidedAt: now } });
      if (count === 0) return false;
      // La campaña sigue bloqueada: la suelta la publicación, en su propia transacción (H1).
      const review = await tx.exemptCampaignReview.findUniqueOrThrow({ where: { id }, select: { initiativeId: true, organizationId: true } });
      await tx.auditLog.create({ data: { actorType: 'SYSTEM', organizationId: review.organizationId, action: 'exempt_review.auto_approved', targetType: 'Initiative', targetId: String(review.initiativeId), metadataJson: { reviewId: id } } });
      return true;
    });
    if (!approved) continue;
    result.autoApproved += 1;
    await attempt(id);
  }
  for (const { id } of stuck) {
    if (deadline !== undefined && Date.now() > deadline) return { ...result, hasMore: true };
    await attempt(id);
  }
  return result;
}
