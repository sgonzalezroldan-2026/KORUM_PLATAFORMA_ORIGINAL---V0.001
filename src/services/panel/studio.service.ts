import { academicYearFor } from '@/core/finance/academic-year';
import { CampaignDurationError, EntityDebtOverdueError, InitiativeNotPublishableError, PublishGoalChangedError, publishInitiative } from '@/core/finance/campaign-window';
import { InsufficientQuotaError, QuotaConcurrencyError } from '@/core/finance/quota-reservation';
import { allocateWalletId, quarterOf } from '@/core/ideas/idea-conversion';
import { computeStudioBoard, evaluateStudioLock, publishBlockers, saveProblems, type PublishBlocker, type StudioBoard, type StudioContext } from '@/core/studio/studio-board';
import { endOfDayInMadrid, studioDraftSchema, TICKETING_CATEGORY, type StudioDraft } from '@/core/studio/studio-draft';
import { GoalAboveCapError, publishInputSchema, TariffChangedError } from './studio-publish-input';
import { goalAboveCap } from '@/core/studio/goal-cap';
import { inTransaction, type Db } from '@/lib/db';
import { exemptColumns, pricingColumns, softColumns } from './studio-columns';
import { StudioError } from './studio-error';
import { needsExemptReview } from '@/core/studio/exempt-review-rules';
import { claimApprovalInTx, draftFingerprint, ExemptReviewError, findReusableApproval, retainPublishedEvidence, storedFingerprint, submitExemptReview } from './exempt-review.service';
import type { KorumPrismaClient } from '@/lib/prisma';
import { MAX_OPEN_DRAFTS, loadFreshStudioContext, loadGoalCapCents, loadTariffRates, publishedVoucherOf } from '@/repositories/studio.repository';
import { tariffRatesKey, tariffTermsOf, termsMismatch } from '@/core/studio/tariff-terms';
import { keepReplacedText, PUBLIC_TEXT_SELECT } from './initiative-text-versions';
import { applyTariffAcceptance, recordTariffAcceptance } from './tariff-acceptance.service';
import { requireOwnedResource } from '@/repositories/ownership';
import { assertNotSuspended, recordAudit, type SessionActor } from '@/repositories/tenant-guard';
import { grantReferralExemptionSafely } from '@/services/entity/referral-exemption.service';
import { requireSigner } from './kyb.service';

/**
 * Guardar y publicar desde el Estudio (Sprint 4.3: `saveInitiativeFromStudio` del prototipo). Las dos personas firmantes, con el segundo factor.
 *
 * - **Nada del navegador entra en una cuenta:** el borrador solo trae lo que escribió la entidad; la meta, la comisión, el exento, la beca y la pasarela
 *   los calcula el servidor con el motor TCO y las reglas y cupos de la base de datos (Regla 02 §2). Quien publica manda además la meta que vio
 *   (`expectedGoalCents`): si los cupos cambiaron entretanto, no se publica una cifra distinta de la que se aceptó.
 * - **Qué se puede editar:** en `BUDGETING`, todo. En `FUNDRAISING` solo lo que no mueve dinero (descripción, reto, placa, desglose público): el presupuesto,
 *   el precio, el aforo y la fecha ya los usan las aportaciones y la reserva de cupos. En cualquier otro estado, nada.
 * - **Rastro:** cada guardado deja `studio.initiative_saved`; una categoría al 0 % deja `studio.exempt_category_saved` (el candado semántico es un filtro
 *   de buena fe y el Super-Admin las revisa) y, si el texto lo ha activado, `studio.semantic_lock_triggered`. Todo se escribe en la
 *   misma transacción que el guardado y es obligatorio.
 */

export { StudioError, type StudioErrorReason } from './studio-error';

export interface SavedStudioDraft {
  initiativeId: number;
  status: 'BUDGETING' | 'FUNDRAISING' | 'OTHER';
  goalCents: number;
  created: boolean;
}

export interface PublishOutcome {
  initiativeId: number;
  published: boolean;
  /** Campaña al 0 % enviada a la revisión del Super-Admin (Sprint 5.18a3): no cobra hasta que se publique; como muy tarde, el día de `reviewDeadlineAt`. */
  reviewDeadlineAt?: Date;
}

function parseDraft(raw: unknown): StudioDraft {
  const parsed = studioDraftSchema.safeParse(raw);
  if (!parsed.success) throw new StudioError('INVALID_INPUT', [...new Set(parsed.error.issues.map((issue) => issue.path.join('.')))]);
  return parsed.data;
}

/** 404 uniforme (y rastro del sondeo) si la campaña no es de esta entidad. */
export async function assertOwnedInitiative(db: KorumPrismaClient, actor: SessionActor, organizationId: string, initiativeId: number): Promise<void> {
  const owner = await db.initiative.findUnique({ where: { id: initiativeId }, select: { organizationId: true } });
  await requireOwnedResource(db, actor, { organizationId, resourceType: 'Initiative', resourceId: initiativeId, resourceLabel: 'Iniciativa', ownerOrganizationId: owner?.organizationId ?? null });
}

async function persistDraft(
  db: Db,
  signer: Extract<SessionActor, { kind: 'user' }>,
  organizationId: string,
  draft: StudioDraft,
  context: StudioContext,
  board: StudioBoard,
  now: Date,
  /** `publishing`: la escritura de lo aceptado dentro de la publicación (el destino de una campaña sin plaza al 0 % no llega a lo publicado). */
  options: { audit?: boolean; publishing?: boolean } = {}
): Promise<SavedStudioDraft> {
  const audit = options.audit !== false;
  const closesAt = endOfDayInMadrid(draft.closesOn);
  if (!closesAt) throw new StudioError('PROBLEMS', ['CLOSING_INVALID']);
  const category = draft.format === 'TICKETING' ? TICKETING_CATEGORY : draft.category;

  return inTransaction(db, async (tx) => {
    let initiativeId = draft.initiativeId;
    let status: SavedStudioDraft['status'] = 'BUDGETING';
    let created = false;
    let softGoalCents: number | null = null;
    let exemptTextChanged = false;

    if (initiativeId === null) {
      // Cada campaña es permanente (su hucha y sus enlaces no se borran): un tope de borradores abiertos evita llenar la entidad de basura.
      // La fila de la entidad se bloquea antes de contar: dos creaciones a la vez no pasan las dos con 19 abiertos.
      await tx.organization.updateMany({ where: { id: organizationId }, data: { updatedAt: now } });
      const openDrafts = await tx.initiative.count({ where: { organizationId, status: 'BUDGETING' } });
      if (openDrafts >= MAX_OPEN_DRAFTS) throw new StudioError('TOO_MANY_DRAFTS');
      const initiative = await tx.initiative.create({
        data: {
          walletEscrowId: await allocateWalletId(tx),
          organizationId,
          academicYear: academicYearFor(now),
          title: draft.title,
          category,
          stage: draft.stage,
          status: 'BUDGETING',
          stepIndex: 3,
          closesAt,
          quarter: quarterOf(closesAt),
          format: draft.format,
          ...softColumns(draft),
          ...pricingColumns(draft, board, context),
          ...exemptColumns(draft, board, { publishing: options.publishing === true }),
          createdAt: now
        },
        select: { id: true }
      });
      initiativeId = initiative.id;
      created = true;
    } else {
      // `BUDGETING` primero: la fila queda bloqueada mientras se escribe y una publicación a la vez no se cruza con este guardado. Una campaña en revisión
      // (Sprint 5.18a3) no se edita: el Super-Admin está mirando lo que se envió; la entidad la retira primero si quiere cambiarla.
      const { count } = await tx.initiative.updateMany({
        where: { id: initiativeId, organizationId, status: 'BUDGETING', exemptReviewDeadlineAt: null },
        data: { title: draft.title, category, stage: draft.stage, closesAt, quarter: quarterOf(closesAt), format: draft.format, ...softColumns(draft), ...pricingColumns(draft, board, context), ...exemptColumns(draft, board, { publishing: options.publishing === true }) }
      });
      if (count === 0) {
        // Con la campaña recaudando, el guardado de arriba no tocó nada: se bloquea su fila antes de leerla, para que dos guardados a la vez de las dos personas firmantes
        // vayan uno detrás de otro y el texto que se sustituye sea el de verdad (auditoría financiera del 5.18, L-096).
        await tx.initiative.updateMany({ where: { id: initiativeId, organizationId, status: 'FUNDRAISING' }, data: { updatedAt: now } });
        const current = await tx.initiative.findFirst({
          where: { id: initiativeId, organizationId },
          select: { ...PUBLIC_TEXT_SELECT, status: true, format: true, ticketSubtype: true, category: true, title: true, goalCents: true, bracketFeeCents: true, bracketRateAppliedBps: true, exemptReviewDeadlineAt: true }
        });
        if (current?.status === 'BUDGETING' && current.exemptReviewDeadlineAt !== null) throw new StudioError('IN_REVIEW', [], initiativeId);
        // Un evento no se convierte en una venta de vales (ni al revés) una vez publicado: lo vendido es de un tipo concreto.
        const sameKind = current !== null && current.format === draft.format && (current.format !== 'TICKETING' || (current.ticketSubtype ?? 'EVENT') === draft.ticketSubtype);
        if (!current || current.status !== 'FUNDRAISING' || !sameKind) throw new StudioError('NOT_EDITABLE', [], initiativeId);
        // Una campaña que se publicó al 0 % no puede cambiar su texto a uno de equipamiento: el candado se pasó con el texto de entonces.
        if (current.format === 'BUDGET' && current.bracketFeeCents === 0 && current.bracketRateAppliedBps === 0 && evaluateStudioLock(context, { category: current.category, title: current.title, description: draft.description }).blocked) {
          // El rastro lo escribe quien llama, fuera de esta transacción: el error la deshace y se llevaría la fila con ella.
          throw new StudioError('SEMANTIC_LOCK', [], initiativeId);
        }
        // Lo que ya se ve en la ficha se guarda antes de cambiarlo (Sprint 5.18, `L-096`): una reclamación o un contracargo pueden necesitar lo que leyó quien aportó.
        const soft = softColumns(draft);
        await keepReplacedText(tx, signer, { organizationId, initiativeId, before: current, after: soft, now });
        await tx.initiative.updateMany({ where: { id: initiativeId, organizationId, status: 'FUNDRAISING' }, data: soft });
        status = 'FUNDRAISING';
        softGoalCents = current.goalCents;
        // Campaña al 0 % que cambia su descripción con la campaña recaudando (decisión 141): no se para, pero queda el rastro y la consola la marca como
        // «texto cambiado desde la revisión», con el antes y el después.
        exemptTextChanged =
          current.format === 'BUDGET' &&
          (current.description.trim() !== draft.description.trim() || (current.rewardText ?? '').trim() !== (softColumns(draft).rewardText ?? '').trim()) &&
          (await tx.exemptCampaignReview.count({ where: { initiativeId, publishedAt: { not: null } } })) > 0;
      }
    }

    // Con la campaña recaudando solo se guardó lo que no mueve dinero: se registra la meta que sigue valiendo, no la que saldría hoy.
    const goalCents = softGoalCents ?? board.goalCents;
    if (!audit) return { initiativeId, status, goalCents, created };
    const metadata = { initiativeId, format: draft.format, created, goalCents, ...(status === 'BUDGETING' ? {} : { softOnly: true }) };
    await recordAudit(tx, signer, { action: 'studio.initiative_saved', organizationId, targetType: 'Initiative', targetId: String(initiativeId), metadata }, { required: true });
    if (exemptTextChanged) {
      await recordAudit(tx, signer, { action: 'exempt_review.text_changed', organizationId, targetType: 'Initiative', targetId: String(initiativeId), metadata: { initiativeId, descriptionLength: draft.description.length } }, { required: true });
    }
    if (status === 'BUDGETING' && board.kind === 'BUDGET' && board.categoryExempt) {
      await recordAudit(tx, signer, { action: 'studio.exempt_category_saved', organizationId, targetType: 'Initiative', targetId: String(initiativeId), metadata: { initiativeId, category } }, { required: true });
    }
    if (status === 'BUDGETING' && board.kind === 'BUDGET' && board.lock.blocked) {
      await recordAudit(tx, signer, { action: 'studio.semantic_lock_triggered', organizationId, targetType: 'Initiative', targetId: String(initiativeId), metadata: { initiativeId, category, term: board.lock.term } });
    }
    return { initiativeId, status, goalCents, created };
  });
}

/** Como `persistDraft`, pero deja rastro de un texto que activa el candado en una campaña ya publicada al 0 % (el Super-Admin lo revisa). */
async function persistDraftAudited(db: KorumPrismaClient, signer: Extract<SessionActor, { kind: 'user' }>, organizationId: string, draft: StudioDraft, context: StudioContext, board: StudioBoard, now: Date): Promise<SavedStudioDraft> {
  try {
    return await persistDraft(db, signer, organizationId, draft, context, board, now);
  } catch (error) {
    if (error instanceof StudioError && error.reason === 'SEMANTIC_LOCK' && draft.initiativeId !== null) {
      await recordAudit(db, signer, { action: 'studio.semantic_lock_after_publish', organizationId, targetType: 'Initiative', targetId: String(draft.initiativeId), metadata: { initiativeId: draft.initiativeId, category: draft.category } });
    }
    throw error;
  }
}

/** Guarda el borrador (crea la campaña o actualiza la de `initiativeId`). No publica. */
export async function saveStudioDraft(db: KorumPrismaClient, actor: SessionActor, organizationId: string, raw: unknown, now: Date = new Date()): Promise<SavedStudioDraft> {
  const signer = await requireSigner(db, actor, organizationId, 'studio.save');
  const draft = parseDraft(raw);
  if (draft.initiativeId !== null) {
    await assertOwnedInitiative(db, actor, organizationId, draft.initiativeId);
    // Una campaña suspendida no se cambia (Sprint 5.10d; la entidad entera ya la para la guardia de `requireSigner`).
    await assertNotSuspended(db, signer, organizationId, { action: 'studio.save', initiativeId: draft.initiativeId, targetType: 'Initiative', targetId: String(draft.initiativeId) });
  }
  const context = await loadFreshStudioContext(db, organizationId, now);
  const problems = saveProblems(context, draft, now, await publishedVoucherOf(db, organizationId, draft.initiativeId));
  if (problems.length > 0) throw new StudioError('PROBLEMS', problems);
  return persistDraftAudited(db, signer, organizationId, draft, context, computeStudioBoard(context, draft), now);
}

/**
 * Guarda y publica (`BUDGETING` → `FUNDRAISING`). El borrador se guarda aunque falte algo para publicar, para no perder lo escrito; entonces responde
 * `BLOCKED` con la lista de lo que falta. Repetir la llamada con la campaña ya publicada no hace nada más que guardar lo permitido.
 */
export async function publishStudioInitiative(db: KorumPrismaClient, actor: SessionActor, organizationId: string, raw: unknown, now: Date = new Date()): Promise<PublishOutcome> {
  const signer = await requireSigner(db, actor, organizationId, 'studio.publish');
  const parsed = publishInputSchema.safeParse(raw);
  if (!parsed.success) throw new StudioError('INVALID_INPUT', [...new Set(parsed.error.issues.map((issue) => issue.path.join('.')))]);
  const { draft, expectedGoalCents, expectedTerms, exemptCommitment, purposeCommitment } = parsed.data;
  if (draft.initiativeId !== null) {
    await assertOwnedInitiative(db, actor, organizationId, draft.initiativeId);
    await assertNotSuspended(db, signer, organizationId, { action: 'studio.publish', initiativeId: draft.initiativeId, targetType: 'Initiative', targetId: String(draft.initiativeId) });
  }

  const context = await loadFreshStudioContext(db, organizationId, now);
  const problems = saveProblems(context, draft, now, await publishedVoucherOf(db, organizationId, draft.initiativeId));
  if (problems.length > 0) throw new StudioError('PROBLEMS', problems);
  const board = computeStudioBoard(context, draft);
  const saved = await persistDraftAudited(db, signer, organizationId, draft, context, board, now);
  if (saved.status !== 'BUDGETING') return { initiativeId: saved.initiativeId, published: false };

  // Campaña al 0 % (Sprint 5.18a3, decisión 138): pasa por la revisión del Super-Admin, salvo que ya tenga una aprobación sin publicar de este mismo texto,
  // presupuesto y destino (al aprobarla no se pudo publicar porque cambiaron las cifras o la fecha).
  const reviewed = needsExemptReview(draft, board);
  const approval = reviewed ? await findReusableApproval(db, saved.initiativeId, await storedFingerprint(db, saved.initiativeId)) : null;
  const blockers: PublishBlocker[] = publishBlockers(context, draft, board, now, { reviewDone: approval !== null });
  if (blockers.length > 0) throw new StudioError('BLOCKED', blockers, saved.initiativeId);
  // Las condiciones económicas que aceptó quien firma tienen que ser las de ahora (decisión 87): si el Super-Admin cambió las tarifas, o los cupos de la entidad
  // cambiaron, mientras se preparaba, no se publica; la pantalla recalcula y pide aceptar lo nuevo.
  const terms = tariffTermsOf(context, draft, board);
  const mismatch = termsMismatch(expectedTerms, terms);
  if (mismatch) throw new StudioError(mismatch, [], saved.initiativeId);
  if (board.goalCents !== expectedGoalCents) throw new StudioError('STALE_BOARD', [], saved.initiativeId);
  if (reviewed && approval === null) {
    if (exemptCommitment !== true) throw new StudioError('BLOCKED', ['EXEMPT_COMMITMENT_MISSING'], saved.initiativeId);
    try {
      // Lo que se envía tiene que ser lo que aceptó quien firma: su huella y su meta se comprueban con la campaña bloqueada (auditoría antifraude del 5.18a3, H4).
      const review = await submitExemptReview(db, signer, organizationId, saved.initiativeId, now, { fingerprint: draftFingerprint(draft), goalCents: board.goalCents, terms });
      return { initiativeId: saved.initiativeId, published: false, reviewDeadlineAt: review.deadlineAt };
    } catch (error) {
      if (error instanceof ExemptReviewError) {
        if (error.reason === 'IN_REVIEW') throw new StudioError('IN_REVIEW', [], saved.initiativeId);
        if (error.reason === 'CHANGED' || error.reason === 'NO_SLOT') throw new StudioError('STALE_BOARD', [], saved.initiativeId);
        if (error.reason === 'CLOSING_TOO_SOON') throw new StudioError('BLOCKED', ['CLOSING_TOO_SOON_FOR_REVIEW'], saved.initiativeId);
        if (error.reason === 'DEBT_OVERDUE') throw new StudioError('BLOCKED', ['ENTITY_DEBT_OVERDUE'], saved.initiativeId);
        throw new StudioError('NOT_PUBLISHABLE', [], saved.initiativeId);
      }
      throw error;
    }
  }

  // Quien publica se compromete a destinar lo recaudado solo a lo que describe la campaña, el evento o la venta (decisión 150): sin su casilla no se publica.
  if (purposeCommitment !== true) throw new StudioError('BLOCKED', ['PURPOSE_COMMITMENT_MISSING'], saved.initiativeId);

  try {
    // Lo aceptado se vuelve a escribir y se publica en una sola transacción: la fila queda bloqueada desde el primer momento, así que un guardado de la otra
    // persona firmante no puede cambiar el formato, la taquilla o el texto entre la comprobación y la publicación. Si algo falla, el borrador de arriba sigue guardado.
    const accepted: StudioDraft = { ...draft, initiativeId: saved.initiativeId };
    const result = await inTransaction(db, async (tx) => {
      await persistDraft(tx, signer, organizationId, accepted, context, board, now, { audit: false, publishing: true });
      // Con una aprobación anterior (auditoría antifraude del 5.18a3, H2): con la fila ya bloqueada, lo guardado tiene que ser lo que se revisó y la aprobación,
      // la última revisión y sin usar. Se reserva antes de publicar: dos publicaciones a la vez no la usan las dos, y otro texto no la aprovecha.
      if (approval) {
        if (!(await claimApprovalInTx(tx, saved.initiativeId, approval.id, now))) throw new PublishGoalChangedError(saved.initiativeId);
      } else if (needsExemptReview(accepted, board)) {
        throw new InitiativeNotPublishableError(saved.initiativeId, 'una campaña al 0 % se publica tras su revisión');
      }
      const published = await publishInitiative(tx, saved.initiativeId, now, { expectedGoalCents: board.goalCents, actorUserId: signer.userId });
      if (approval && !published.published) throw new InitiativeNotPublishableError(saved.initiativeId, 'ha cambiado de estado mientras se publicaba');
      // Publicar reservó los cupos y, con ello, tomó la fila de la entidad: si el motor de reglas del Super-Admin o la ficha 360º cambiaron a la vez sus tarifas, ya
      // están confirmadas y se ven aquí. Con otras tarifas que las de la pizarra aceptada no se publica: el cambio vale al momento para lo que se publique desde
      // entonces (decisión 87; antes, solo los gastos de gestión digital, auditoría financiera del 5.3, M3).
      if (published.published && tariffRatesKey(await loadTariffRates(tx, organizationId)) !== tariffRatesKey(context)) throw new TariffChangedError(saved.initiativeId);
      // La meta máxima, también releída con la fila bloqueada (Sprint 5.18b, decisión 146): si el Super-Admin la bajó mientras tanto, no se publica por encima.
      if (published.published && goalAboveCap(board.goalCents, await loadGoalCapCents(tx, organizationId))) throw new GoalAboveCapError(saved.initiativeId);
      if (published.published) {
        await recordAudit(tx, signer, { action: 'studio.initiative_published', organizationId, targetType: 'Initiative', targetId: String(saved.initiativeId), metadata: { initiativeId: saved.initiativeId, format: draft.format, goalCents: board.goalCents } }, { required: true });
        // Lo que aceptó quien firma, guardado y aplicado: la campaña lo conserva hasta el final y quienes firman lo reciben por email.
        const acceptance = await recordTariffAcceptance(tx, signer, { organizationId, initiativeId: saved.initiativeId, purpose: 'PUBLISH', terms, now });
        await applyTariffAcceptance(tx, { acceptanceId: acceptance.id, organizationId, initiativeId: saved.initiativeId, title: draft.title, terms, acceptedAt: acceptance.acceptedAt, now });
        // Publicada con su aprobación: la revisión queda cumplida y, si la aprobó el Super-Admin (no si se publicó sola), la campaña lleva el sello.
        if (approval) {
          await retainPublishedEvidence(tx, saved.initiativeId, now);
          if (approval.status === 'APPROVED') await tx.initiative.update({ where: { id: saved.initiativeId }, data: { exemptApprovedAt: now } });
          await recordAudit(tx, signer, { action: 'exempt_review.published', organizationId, targetType: 'Initiative', targetId: String(saved.initiativeId), metadata: { initiativeId: saved.initiativeId, reviewId: approval.id, automatic: approval.status === 'AUTO_APPROVED', goalCents: board.goalCents } }, { required: true });
        }
      }
      return published;
    });
    // La primera iniciativa publicada de una entidad recomendada da su exención a la que la recomendó (Sprint 5.25e): después de confirmar y sin poder deshacer nada.
    if (result.published) await grantReferralExemptionSafely(db, organizationId, now);
    return { initiativeId: saved.initiativeId, published: result.published };
  } catch (error) {
    if (error instanceof InsufficientQuotaError || error instanceof QuotaConcurrencyError) throw new StudioError('QUOTA', [], saved.initiativeId);
    if (error instanceof PublishGoalChangedError) throw new StudioError('STALE_BOARD', [], saved.initiativeId);
    if (error instanceof TariffChangedError) throw new StudioError('TARIFF_CHANGED', [], saved.initiativeId);
    if (error instanceof GoalAboveCapError) throw new StudioError('BLOCKED', ['GOAL_ABOVE_CAP'], saved.initiativeId);
    if (error instanceof CampaignDurationError) throw new StudioError('BLOCKED', ['CLOSING_TOO_LATE'], saved.initiativeId);
    if (error instanceof EntityDebtOverdueError) throw new StudioError('BLOCKED', ['ENTITY_DEBT_OVERDUE'], saved.initiativeId);
    if (error instanceof InitiativeNotPublishableError) throw new StudioError('NOT_PUBLISHABLE', [error.message], saved.initiativeId);
    throw error;
  }
}

export { discardStudioDraft } from './studio-discard.service';
