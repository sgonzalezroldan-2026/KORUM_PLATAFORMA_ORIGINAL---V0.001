import { canPublishBudgetCampaign } from '@/core/onboarding/for-profit-school';
import { createHash } from 'node:crypto';
import { fiscalRetainUntil, RETENTION } from '@/core/privacy/retention-policy';
import { earliestCloseOnForReview, reviewDeadlineFrom, storedExemptPurpose } from '@/core/studio/exempt-review-rules';
import { madridIsoDate, type StudioDraft } from '@/core/studio/studio-draft';
import { resolveLegalVersion } from '@/services/legal/legal-archive.service';
import { notifySigners } from '@/core/jobs/notify';
import { inTransaction, isUniqueViolation, type Db } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { ExemptionLotsConcurrencyError, lockOrganizationRow } from '@/core/finance/exemption-lots';
import { exemptSlotAvailable } from '@/core/studio/exempt-slots';
import { loadExemptSlots } from '@/repositories/exempt-slots.repository';
import { hasOverdueDebt } from '@/services/debts/entity-debts';
import { requireOwnedResource } from '@/repositories/ownership';
import { recordAudit, type SessionActor } from '@/repositories/tenant-guard';
import { requireSigner } from './kyb.service';
import { recordTariffAcceptance } from './tariff-acceptance.service';
import type { TariffTerms } from '@/core/studio/tariff-terms';

/**
 * Envío de una campaña al 0 % a la revisión del Super-Admin (Sprint 5.18a3, decisiones 138 y 140), del lado de la entidad.
 *
 * - **Qué se envía:** lo que quedó guardado en la campaña (nunca lo que traiga el navegador): título, descripción, categoría, destino declarado, a quién se
 *   pagará, la fecha de la actividad y el justificante, con su huella (`exemptFingerprint`). La campaña sigue en `BUDGETING`, sin cobrar y fuera del portal, y
 *   `exemptReviewDeadlineAt` impide editarla o publicarla desde el Estudio hasta que se decida o la entidad la retire.
 * - **Huella:** una aprobación sirve para volver a publicar la misma campaña sin otra revisión (si al aprobarla no se pudo publicar porque cambiaron las cifras
 *   o la fecha) solo si el texto, el presupuesto y el destino siguen siendo los que se revisaron.
 * - **Avisos:** quienes firman reciben el acuse con el día en que, como muy tarde, se publica (`exemptReview.submitted`).
 */

export class ExemptReviewError extends Error {
  constructor(readonly reason: 'IN_REVIEW' | 'NOT_EDITABLE' | 'NOT_PENDING' | 'NOT_PUBLISHABLE' | 'NOT_FOUND' | 'CHANGED' | 'CLOSING_TOO_SOON' | 'NO_SLOT' | 'DEBT_OVERDUE') {
    super(`Revisión de la campaña al 0 %: ${reason}.`);
    this.name = 'ExemptReviewError';
  }
}

/** Lo que entra en la huella de una campaña al 0 %. */
export const EXEMPT_FINGERPRINT_FIELDS = {
  title: true,
  description: true,
  category: true,
  stage: true,
  costMatCents: true,
  costInstCents: true,
  contingencyBps: true,
  rewardText: true,
  exemptPurposeType: true,
  exemptPayeeName: true,
  exemptActivityOn: true
} as const;

export interface ExemptFingerprintInput {
  title: string;
  description: string;
  category: string;
  stage: string;
  costMatCents: number;
  costInstCents: number;
  contingencyBps: number;
  /** Premio del reto: también es público (auditoría antifraude del 5.18a3). */
  rewardText: string | null;
  exemptPurposeType: string | null;
  exemptPayeeName: string | null;
  exemptActivityOn: string | null;
}

export function exemptFingerprint(input: ExemptFingerprintInput): string {
  const canonical = JSON.stringify([
    input.title.trim(),
    input.description.trim(),
    input.category,
    input.stage,
    input.costMatCents,
    input.costInstCents,
    input.contingencyBps,
    (input.rewardText ?? '').trim(),
    input.exemptPurposeType,
    (input.exemptPayeeName ?? '').trim(),
    input.exemptActivityOn
  ]);
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * La aprobación que vale para publicar ya: la última revisión de la campaña, aprobada (o publicada sola) y aún sin publicar, con la misma huella. Una
 * revisión posterior rechazada o retirada la deja sin efecto.
 */
export async function findReusableApproval(db: Db, initiativeId: number, fingerprint: string): Promise<{ id: number; status: 'APPROVED' | 'AUTO_APPROVED' } | null> {
  const last = await db.exemptCampaignReview.findFirst({ where: { initiativeId }, orderBy: { id: 'desc' }, select: { id: true, status: true, fingerprint: true, publishedAt: true } });
  if (!last || last.publishedAt !== null || last.fingerprint !== fingerprint) return null;
  return last.status === 'APPROVED' || last.status === 'AUTO_APPROVED' ? { id: last.id, status: last.status } : null;
}

/** La huella del borrador tal como lo guarda el Estudio (`softColumns` y `exemptColumns`): la de lo que aceptó quien firma. */
export function draftFingerprint(draft: StudioDraft): string {
  const purpose = storedExemptPurpose(draft.exemptPurpose, true);
  return exemptFingerprint({
    title: draft.title,
    description: draft.description,
    category: draft.category,
    stage: draft.stage,
    costMatCents: draft.costMatCents,
    costInstCents: draft.costInstCents,
    contingencyBps: draft.contingencyBps,
    rewardText: draft.rewardEnabled ? draft.rewardText : null,
    exemptPurposeType: purpose.exemptPurposeType,
    exemptPayeeName: purpose.exemptPayeeName,
    exemptActivityOn: purpose.exemptActivityOn
  });
}

/** Versión de las condiciones para entidades que acepta quien firma el compromiso (auditoría antifraude del 5.18a3, H10). Sin ninguna publicada (pruebas), lo dice. */
export const NO_PUBLISHED_TERMS = 'SIN_VERSION_PUBLICADA';

/** La huella de lo que hay guardado ahora en la campaña. */
export async function storedFingerprint(db: Db, initiativeId: number): Promise<string> {
  const stored = await db.initiative.findUniqueOrThrow({ where: { id: initiativeId }, select: EXEMPT_FINGERPRINT_FIELDS });
  return exemptFingerprint(stored);
}

export interface SubmittedReview {
  reviewId: number;
  deadlineAt: Date;
}

/**
 * Envía la campaña a revisión. Quien llama (`publishStudioInitiative`) ya guardó el borrador, comprobó lo que falta para publicar y que la meta es la que se
 * aceptó, y recibió el compromiso de quien firma. Aquí se bloquea la campaña y, con ella bloqueada, se comprueba que lo guardado sigue siendo lo que aceptó
 * (`expected`: su huella y su meta; si otra persona firmante guardó entre medias, no se envía), que cierra con margen para la revisión y que la entidad no
 * está suspendida ni de baja (auditoría antifraude del 5.18a3, H4). Un justificante que la purga ya borró no se envía (H9). El compromiso guarda la versión de
 * las condiciones para entidades que lo sostiene (H10). Quien firma acepta a la vez las condiciones económicas de la campaña (`terms`, Sprint 5.18, decisión 87):
 * se guardan con la revisión y valen para publicarla tras ella si las cifras siguen siendo esas.
 */
export async function submitExemptReview(
  db: KorumPrismaClient,
  signer: Extract<SessionActor, { kind: 'user' }>,
  organizationId: string,
  initiativeId: number,
  now: Date,
  expected: { fingerprint: string; goalCents: number; terms: TariffTerms }
): Promise<SubmittedReview> {
  const deadlineAt = reviewDeadlineFrom(now);
  const terms = await resolveLegalVersion(db, 'condiciones-entidades', 'es');
  const commitmentVersion = terms?.version ?? NO_PUBLISHED_TERMS;
  try {
    return await inTransaction(db, async (tx) => {
      const { count } = await tx.initiative.updateMany({ where: { id: initiativeId, organizationId, status: 'BUDGETING', exemptReviewDeadlineAt: null, raisedCents: 0 }, data: { exemptReviewDeadlineAt: deadlineAt } });
      if (count === 0) {
        const current = await tx.initiative.findFirst({ where: { id: initiativeId, organizationId }, select: { status: true, exemptReviewDeadlineAt: true } });
        throw new ExemptReviewError(current?.status === 'BUDGETING' && current.exemptReviewDeadlineAt !== null ? 'IN_REVIEW' : 'NOT_EDITABLE');
      }
      // Con la baja pedida o la entidad (o la campaña) suspendida no se publica nada nuevo (condiciones §15): tampoco se envía a revisión.
      const [leaving, suspended] = await Promise.all([
        tx.organizationExit.count({ where: { organizationId, status: { in: ['NOTICE', 'WINDING_DOWN', 'DOWNLOAD_WINDOW'] } } }),
        tx.organizationSuspension.count({ where: { organizationId, liftedAt: null, OR: [{ initiativeId: null }, { initiativeId }] } })
      ]);
      if (leaving > 0 || suspended > 0) throw new ExemptReviewError('NOT_PUBLISHABLE');
      // Con una deuda con KORUM vencida y sin desbloquear tampoco se envía a revisión (Sprint 5.20c, decisión 192).
      if (await hasOverdueDebt(tx, organizationId, now)) throw new ExemptReviewError('DEBT_OVERDUE');
      // Un colegio con ánimo de lucro no publica campañas con presupuesto (Sprint 5.22b, decisiones 42 y 51): tampoco las envía a revisión.
      const { legalForm } = await tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { legalForm: true } });
      if (!canPublishBudgetCampaign(legalForm)) throw new ExemptReviewError('NOT_PUBLISHABLE');
      // Campañas al 0 % del curso (Sprint 5.20a2, decisiones 166 y 170): se cuentan otra vez con la fila de la entidad bloqueada, así que dos envíos a la vez no
      // ocupan la misma plaza. Sin plaza, la pizarra de hoy ya no es al 0 %: la pantalla recalcula (con la comisión de su tramo, decisión 171).
      // Si la fila está ocupada (la consola guarda a la vez las tarifas de la entidad), la pantalla recalcula, como con cualquier otro cambio.
      try {
        await lockOrganizationRow(tx, organizationId);
      } catch (error) {
        if (error instanceof ExemptionLotsConcurrencyError) throw new ExemptReviewError('CHANGED');
        throw error;
      }
      if (!exemptSlotAvailable(await loadExemptSlots(tx, organizationId, now), initiativeId)) throw new ExemptReviewError('NO_SLOT');
      const stored = await tx.initiative.findUniqueOrThrow({ where: { id: initiativeId }, select: { ...EXEMPT_FINGERPRINT_FIELDS, goalCents: true, closesAt: true, exemptEvidenceFileId: true } });
      if (stored.exemptPurposeType === null || stored.exemptPayeeName === null || stored.goalCents <= 0) throw new ExemptReviewError('NOT_PUBLISHABLE');
      const fingerprint = exemptFingerprint(stored);
      if (fingerprint !== expected.fingerprint || stored.goalCents !== expected.goalCents) throw new ExemptReviewError('CHANGED');
      if (madridIsoDate(stored.closesAt) < earliestCloseOnForReview(now)) throw new ExemptReviewError('CLOSING_TOO_SOON');
      // Un justificante que la purga ya borró (borrador de más de 30 días) no cuenta ni adelanta la revisión: se suelta de la campaña.
      let evidenceFileId = stored.exemptEvidenceFileId;
      if (evidenceFileId) {
        const live = await tx.fileAsset.findFirst({ where: { id: evidenceFileId, organizationId, purpose: 'EXEMPT_EVIDENCE', deletedAt: null }, select: { retainUntil: true } });
        if (!live) {
          await tx.initiative.update({ where: { id: initiativeId }, data: { exemptEvidenceFileId: null } });
          evidenceFileId = null;
        } else {
          // Enviado, no se borra a mitad de la revisión: vale hasta 30 días después de su plazo (auditoría antifraude del 5.18a3, segunda vuelta).
          await extendEvidenceRetention(tx, evidenceFileId, organizationId, new Date(deadlineAt.getTime() + EVIDENCE_GRACE_DAYS * 86_400_000));
        }
      }
      const review = await tx.exemptCampaignReview.create({
        data: {
          initiativeId,
          organizationId,
          submittedAt: now,
          submittedById: signer.userId,
          deadlineAt,
          commitmentAcceptedAt: now,
          commitmentVersion,
          fingerprint,
          title: stored.title,
          description: stored.description,
          rewardText: stored.rewardText,
          category: stored.category,
          goalCents: stored.goalCents,
          purposeType: stored.exemptPurposeType,
          payeeName: stored.exemptPayeeName,
          activityOn: stored.exemptActivityOn,
          evidenceFileId
        },
        select: { id: true }
      });
      await recordAudit(
        tx,
        signer,
        { action: 'exempt_review.submitted', organizationId, targetType: 'Initiative', targetId: String(initiativeId), metadata: { initiativeId, reviewId: review.id, purposeType: stored.exemptPurposeType, withEvidence: evidenceFileId !== null, commitmentVersion } },
        { required: true }
      );
      // El compromiso de una campaña al 0 % (destinar lo recaudado solo a lo declarado) ya lo exigió quien llama: queda guardado con lo aceptado (decisión 150).
      await recordTariffAcceptance(tx, signer, { organizationId, initiativeId, purpose: 'REVIEW', reviewId: review.id, terms: expected.terms, now });
      await notifySigners(tx, organizationId, 'exemptReview.submitted', String(review.id), { title: stored.title, lastDay: madridIsoDate(deadlineAt), initiativeId });
      return { reviewId: review.id, deadlineAt };
    });
  } catch (error) {
    // Dos envíos a la vez: el índice de «una sola pendiente» deja pasar uno; el otro ve la campaña ya en revisión.
    if (isUniqueViolation(error)) throw new ExemptReviewError('IN_REVIEW');
    throw error;
  }
}

/** La entidad retira su campaña de la revisión para seguir editándola. Vuelve a ser un borrador normal; si la publica otra vez al 0 %, vuelve a revisión. */
export async function withdrawExemptReview(db: KorumPrismaClient, actor: SessionActor, organizationId: string, initiativeId: number, now: Date = new Date()): Promise<void> {
  const signer = await requireSigner(db, actor, organizationId, 'exempt_review.withdraw');
  if (!Number.isSafeInteger(initiativeId) || initiativeId < 1 || initiativeId > 2_147_483_647) throw new ExemptReviewError('NOT_FOUND');
  // Una campaña de otra entidad responde como una que no existe, y queda el rastro del intento.
  const owner = await db.initiative.findUnique({ where: { id: initiativeId }, select: { organizationId: true } });
  await requireOwnedResource(db, actor, { organizationId, resourceType: 'Initiative', resourceId: initiativeId, resourceLabel: 'Iniciativa', ownerOrganizationId: owner?.organizationId ?? null });
  await inTransaction(db, async (tx) => {
    const { count } = await tx.exemptCampaignReview.updateMany({ where: { initiativeId, organizationId, status: 'PENDING' }, data: { status: 'WITHDRAWN', decidedAt: now } });
    if (count === 0) throw new ExemptReviewError('NOT_PENDING');
    await tx.initiative.updateMany({ where: { id: initiativeId, organizationId }, data: { exemptReviewDeadlineAt: null } });
    await recordAudit(tx, signer, { action: 'exempt_review.withdrawn', organizationId, targetType: 'Initiative', targetId: String(initiativeId), metadata: { initiativeId } }, { required: true });
  });
}

/**
 * Al publicarse una campaña al 0 %, su justificante pasa a guardarse como el resto del expediente de la campaña (6 años desde el cierre del ejercicio). Mientras
 * no se publica conserva el plazo corto de su subida (30 días): una campaña rechazada, retirada o descartada no tiene nada que justificar (auditoría antifraude
 * del 5.18a3, H8).
 */
/** Días que se conserva un justificante enviado tras el plazo de su revisión, o tras una aprobación que no se pudo publicar (para publicarla con él). */
export const EVIDENCE_GRACE_DAYS = RETENTION.exemptEvidenceGraceDays;

/** Alarga, nunca acorta, el plazo de conservación de un justificante vivo. */
export async function extendEvidenceRetention(tx: Db, fileId: string, organizationId: string, until: Date): Promise<void> {
  await tx.fileAsset.updateMany({ where: { id: fileId, organizationId, deletedAt: null, OR: [{ retainUntil: null }, { retainUntil: { lt: until } }] }, data: { retainUntil: until } });
}

export async function retainPublishedEvidence(tx: Db, initiativeId: number, now: Date): Promise<void> {
  const { exemptEvidenceFileId, organizationId } = await tx.initiative.findUniqueOrThrow({ where: { id: initiativeId }, select: { exemptEvidenceFileId: true, organizationId: true } });
  // También el que se revisó, si la entidad lo cambió después de una aprobación que no se pudo publicar (observación de la auditoría antifraude del 5.18a3).
  const reviewed = await tx.exemptCampaignReview.findFirst({ where: { initiativeId, status: { in: ['APPROVED', 'AUTO_APPROVED'] } }, orderBy: { id: 'desc' }, select: { evidenceFileId: true } });
  const ids = [...new Set([exemptEvidenceFileId, reviewed?.evidenceFileId ?? null].filter((id): id is string => id !== null))];
  if (ids.length > 0) await tx.fileAsset.updateMany({ where: { id: { in: ids }, organizationId, deletedAt: null }, data: { retainUntil: fiscalRetainUntil(now) } });
}

/**
 * Reserva, dentro de la transacción que publica y con la fila de la campaña ya bloqueada, una aprobación sin publicar: tiene que ser la última revisión de la
 * campaña, aprobada (o publicada sola), sin usar y de la misma huella que lo guardado ahora (auditoría antifraude del 5.18a3, H2). `false`: no vale.
 */
export async function claimApprovalInTx(tx: Db, initiativeId: number, approvalId: number, now: Date): Promise<boolean> {
  const fingerprint = await storedFingerprint(tx, initiativeId);
  const latest = await tx.exemptCampaignReview.findFirst({ where: { initiativeId }, orderBy: { id: 'desc' }, select: { id: true } });
  if (latest?.id !== approvalId) return false;
  const used = await tx.exemptCampaignReview.updateMany({ where: { id: approvalId, publishedAt: null, fingerprint, status: { in: ['APPROVED', 'AUTO_APPROVED'] } }, data: { publishedAt: now, publishFailure: null } });
  return used.count === 1;
}
