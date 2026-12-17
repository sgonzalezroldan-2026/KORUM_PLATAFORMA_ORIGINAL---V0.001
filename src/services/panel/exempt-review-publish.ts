import { CampaignDurationError, EntityDebtOverdueError, InitiativeNotPublishableError, PublishGoalChangedError, publishInitiative } from '@/core/finance/campaign-window';
import { InsufficientQuotaError, QuotaConcurrencyError } from '@/core/finance/quota-reservation';
import { notifySigners } from '@/core/jobs/notify';
import { needsExemptReview } from '@/core/studio/exempt-review-rules';
import { computeStudioBoard, publishBlockers, saveProblems } from '@/core/studio/studio-board';
import { draftFromStoredInitiative } from '@/core/studio/stored-draft';
import { inTransaction, type Db } from '@/lib/db';
import { loadFreshStudioContext, loadGoalCapCents, loadTariffRates } from '@/repositories/studio.repository';
import { goalAboveCap } from '@/core/studio/goal-cap';
import { GoalAboveCapError } from './studio-publish-input';
import { tariffRatesKey, tariffTermsOf, termsFingerprint } from '@/core/studio/tariff-terms';
import { acceptanceOfReview, applyTariffAcceptance } from './tariff-acceptance.service';
import { EVIDENCE_GRACE_DAYS, exemptFingerprint, EXEMPT_FINGERPRINT_FIELDS, extendEvidenceRetention, retainPublishedEvidence } from './exempt-review.service';
import { grantReferralExemptionSafely } from '@/services/entity/referral-exemption.service';
import { pricingColumns } from './studio-columns';

/**
 * Publicar una campaña al 0 % que ya pasó la revisión (Sprint 5.18a3, decisión 138): la aprobó el Super-Admin (con sello) o pasaron los 5 días sin
 * respuesta (sin sello). La pizarra se recalcula con lo que la entidad dejó guardado y las reglas y cupos de hoy, igual que al publicar desde el Estudio, y se
 * publica solo si la meta sigue siendo la que se envió. Si algo cambió (la fecha de cierre ya pasó, la meta saldría distinta, la entidad está suspendida…),
 * la aprobación se conserva, la campaña sigue en el Estudio y quienes firman reciben el motivo: al publicarla otra vez con el mismo texto no vuelve a revisión.
 * En los dos casos sale un único aviso a quienes firman (`exemptReview.approved`).
 *
 * **Sin ventana para cambiar lo revisado (auditoría antifraude del 5.18a3, H1):** la decisión no suelta la campaña; sigue bloqueada (`exemptReviewDeadlineAt`)
 * hasta esta publicación, que la suelta en la misma transacción en que publica o en la que anota por qué no pudo. Dentro, con la fila ya bloqueada, se vuelve a
 * comprobar la huella de lo guardado.
 *
 * **Con las condiciones aceptadas (Sprint 5.18, decisión 87):** quien firma aceptó las condiciones económicas al enviarla; se publica solo si las de hoy son las
 * mismas cifras (si el Super-Admin cambió las tarifas en esos días, `FIGURES_CHANGED`: la entidad la publica desde el Estudio y acepta las nuevas, sin otra
 * revisión) y esa aceptación queda como la aplicada.
 */

export type ReviewPublishFailure =
  | 'CHANGED'
  | 'FIGURES_CHANGED'
  | 'CLOSING_PAST'
  | 'CLOSING_TOO_LATE'
  | 'QUOTA'
  | 'KYB'
  | 'ENTITY_LEAVING'
  | 'ENTITY_DEBT_OVERDUE'
  | 'GOAL_ABOVE_CAP'
  | 'NOT_PUBLISHABLE';

export interface ReviewPublishOutcome {
  published: boolean;
  failure: ReviewPublishFailure | null;
}

const STORED_SELECT = {
  ...EXEMPT_FINGERPRINT_FIELDS,
  id: true,
  organizationId: true,
  status: true,
  format: true,
  closesAt: true,
  goalCents: true,
  showPublicBreakdown: true,
  plaqueEnabled: true,
  rewardEnabled: true,
  rewardText: true,
  targetFamiliesPerCourse: true,
  ticketSubtype: true,
  ticketPriceCents: true,
  ticketMax: true,
  ticketFeeMode: true,
  ticketVenue: true,
  voucherValidUntil: true,
  voucherNoProductEnabled: true,
  voucherTargetCount: true,
  exemptReviewDeadlineAt: true
} as const;

function failureOf(blocker: string): ReviewPublishFailure {
  if (blocker === 'CLOSING_PAST' || blocker === 'CLOSING_INVALID') return 'CLOSING_PAST';
  if (blocker === 'CLOSING_TOO_LATE') return 'CLOSING_TOO_LATE';
  if (blocker === 'KYB') return 'KYB';
  if (blocker === 'ENTITY_LEAVING') return 'ENTITY_LEAVING';
  if (blocker === 'ENTITY_DEBT_OVERDUE') return 'ENTITY_DEBT_OVERDUE';
  if (blocker === 'GOAL_ABOVE_CAP') return 'GOAL_ABOVE_CAP';
  return 'NOT_PUBLISHABLE';
}

/**
 * Publica la campaña de una revisión aprobada (`APPROVED` o `AUTO_APPROVED`) y aún sin publicar. Idempotente: una revisión ya publicada, o una campaña que
 * ya no está en el Estudio, no hace nada. `actorUserId`: el Super-Admin que la aprobó, o `null` si se publica sola.
 */
export async function publishReviewedCampaign(db: Db, reviewId: number, now: Date, actorUserId: string | null): Promise<ReviewPublishOutcome> {
  const review = await db.exemptCampaignReview.findUnique({ where: { id: reviewId }, select: { id: true, initiativeId: true, organizationId: true, status: true, fingerprint: true, publishedAt: true, decisionNote: true } });
  if (!review || (review.status !== 'APPROVED' && review.status !== 'AUTO_APPROVED') || review.publishedAt !== null) return { published: false, failure: null };
  const automatic = review.status === 'AUTO_APPROVED';
  const initiative = await db.initiative.findUniqueOrThrow({ where: { id: review.initiativeId }, select: STORED_SELECT });
  if (initiative.status !== 'BUDGETING') return { published: false, failure: null };

  let failure: ReviewPublishFailure | null = null;
  if (initiative.exemptReviewDeadlineAt === null || exemptFingerprint(initiative) !== review.fingerprint) failure = 'CHANGED';
  const context = await loadFreshStudioContext(db, initiative.organizationId, now);
  const draft = draftFromStoredInitiative(initiative, { firstReward: initiative.rewardText ?? '' });
  const board = computeStudioBoard(context, draft);
  const accepted = await acceptanceOfReview(db, review.id);
  if (failure === null) {
    const problems = saveProblems(context, draft, now);
    const blockers = publishBlockers(context, draft, board, now, { reviewDone: true });
    if (problems[0]) failure = failureOf(problems[0]);
    else if (blockers[0]) failure = failureOf(blockers[0]);
    else if (!needsExemptReview(draft, board) || board.goalCents !== initiative.goalCents) failure = 'FIGURES_CHANGED';
    // Sin condiciones aceptadas, o con otras cifras que las aceptadas, no se publica: la entidad acepta las de hoy desde el Estudio.
    else if (accepted === null || termsFingerprint(tariffTermsOf(context, draft, board)) !== accepted.fingerprint) failure = 'FIGURES_CHANGED';
  }

  if (failure === null && accepted !== null) {
    try {
      const published = await inTransaction(db, async (tx) => {
        // La campaña sigue siendo un borrador sin revisión en curso: sus cifras se escriben con las reglas de hoy (la meta es la misma) y se publica en el acto.
        const { count } = await tx.initiative.updateMany({ where: { id: initiative.id, status: 'BUDGETING', exemptReviewDeadlineAt: { not: null } }, data: { ...pricingColumns(draft, board, context), exemptReviewDeadlineAt: null } });
        if (count === 0) return false;
        const locked = await tx.initiative.findUniqueOrThrow({ where: { id: initiative.id }, select: EXEMPT_FINGERPRINT_FIELDS });
        if (exemptFingerprint(locked) !== review.fingerprint) throw new PublishGoalChangedError(initiative.id);
        const result = await publishInitiative(tx, initiative.id, now, { expectedGoalCents: board.goalCents, ...(actorUserId ? { actorUserId } : {}) });
        if (!result.published) return false;
        // Las tarifas, releídas con la fila de la entidad ya bloqueada: si el Super-Admin las cambió mientras tanto, no se publica con las de antes.
        if (tariffRatesKey(await loadTariffRates(tx, initiative.organizationId)) !== tariffRatesKey(context)) throw new PublishGoalChangedError(initiative.id);
        // La meta máxima, releída igual (Sprint 5.18b, decisión 146): si el Super-Admin la bajó durante la revisión, no se publica por encima de ella.
        if (goalAboveCap(board.goalCents, await loadGoalCapCents(tx, initiative.organizationId))) throw new GoalAboveCapError(initiative.id);
        await applyTariffAcceptance(tx, { acceptanceId: accepted.id, organizationId: initiative.organizationId, initiativeId: initiative.id, title: initiative.title, terms: accepted.terms, acceptedAt: accepted.acceptedAt, now });
        const marked = await tx.exemptCampaignReview.updateMany({ where: { id: review.id, publishedAt: null }, data: { publishedAt: now, publishFailure: null } });
        if (marked.count === 0) throw new InitiativeNotPublishableError(initiative.id, 'la revisión ya se había publicado');
        if (!automatic) await tx.initiative.update({ where: { id: initiative.id }, data: { exemptApprovedAt: now } });
        await retainPublishedEvidence(tx, initiative.id, now);
        await tx.auditLog.create({
          data: {
            actorType: actorUserId ? 'USER' : 'SYSTEM',
            actorUserId,
            organizationId: initiative.organizationId,
            action: 'exempt_review.published',
            targetType: 'Initiative',
            targetId: String(initiative.id),
            metadataJson: { initiativeId: initiative.id, reviewId: review.id, automatic, goalCents: board.goalCents }
          }
        });
        await notifySigners(tx, initiative.organizationId, 'exemptReview.approved', `${review.id}:published`, { title: initiative.title, automatic, published: true, initiativeId: initiative.id, note: review.decisionNote ?? '' });
        return true;
      });
      if (published) {
        await grantReferralExemptionSafely(db, initiative.organizationId, now);
        return { published: true, failure: null };
      }
      failure = 'NOT_PUBLISHABLE';
    } catch (error) {
      if (error instanceof InsufficientQuotaError || error instanceof QuotaConcurrencyError) failure = 'QUOTA';
      else if (error instanceof PublishGoalChangedError) failure = 'FIGURES_CHANGED';
      else if (error instanceof GoalAboveCapError) failure = 'GOAL_ABOVE_CAP';
      else if (error instanceof CampaignDurationError) failure = 'CLOSING_TOO_LATE';
      else if (error instanceof EntityDebtOverdueError) failure = 'ENTITY_DEBT_OVERDUE';
      else if (error instanceof InitiativeNotPublishableError) failure = 'NOT_PUBLISHABLE';
      else throw error;
    }
  }

  await inTransaction(db, async (tx) => {
    const { count } = await tx.exemptCampaignReview.updateMany({ where: { id: review.id, publishedAt: null, publishFailure: null }, data: { publishFailure: failure } });
    if (count === 0) return;
    // Sin publicar, la campaña vuelve a ser un borrador que la entidad puede corregir; con el mismo texto, la aprobación le sigue valiendo.
    await tx.initiative.updateMany({ where: { id: initiative.id, status: 'BUDGETING' }, data: { exemptReviewDeadlineAt: null } });
    // La aprobación sigue valiendo para publicarla con el mismo texto: su justificante se guarda otros 30 días para que llegue con ella.
    const { exemptEvidenceFileId } = await tx.initiative.findUniqueOrThrow({ where: { id: initiative.id }, select: { exemptEvidenceFileId: true } });
    if (exemptEvidenceFileId) await extendEvidenceRetention(tx, exemptEvidenceFileId, initiative.organizationId, new Date(now.getTime() + EVIDENCE_GRACE_DAYS * 86_400_000));
    await tx.auditLog.create({
      data: {
        actorType: actorUserId ? 'USER' : 'SYSTEM',
        actorUserId,
        organizationId: initiative.organizationId,
        action: 'exempt_review.publish_failed',
        targetType: 'Initiative',
        targetId: String(initiative.id),
        metadataJson: { initiativeId: initiative.id, reviewId: review.id, automatic, failure }
      }
    });
    await notifySigners(tx, initiative.organizationId, 'exemptReview.approved', `${review.id}:failed`, { title: initiative.title, automatic, published: false, failure, initiativeId: initiative.id, note: review.decisionNote ?? '' });
  });
  return { published: false, failure };
}
