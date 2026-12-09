import {
  chargebackReviewLines,
  chargebackReviewSchema,
  inFavorFigures,
  reviewPendingCents,
  reviewReturnAlertKey,
  reviewReturnLines,
  reviewReturnSchema,
  type ChargebackReviewOutcomeKey
} from '@/core/finance/chargeback-case-review-rules';
import { chargebackReference } from '@/core/finance/chargeback-review-rules';
import { debtReference } from '@/core/finance/entity-debt-rules';
import { postJournal } from '@/core/finance/ledger.service';
import { raiseAlert, resolveAlert } from '@/core/jobs/ops-alerts';
import { assertVerifiedSuperadmin, revalidateActor, type VerifiedSuperadminActor } from '@/core/security/verified-actor';
import { inTransaction, type Db } from '@/lib/db';
import type { RequestMeta } from '@/repositories/tenant-guard';
import { writeAudit } from '@/services/audit/audit.service';
import { queueCaseReviewedNotice, queueReviewReturnSentNotice } from '@/services/debts/debt-notices';
import { clearFullDeductionIfSettledInTx } from '@/services/debts/debt-standing';
import { auditWho } from './global-rules.service';
import { ibanHint } from './org-360-data';

/**
 * Volver a revisar un contracargo ya cerrado que se reclamó a la entidad (Sprint 5.20c3c, N35; condiciones para entidades §7.4). La entidad lo pide por el buzón
 * prioritario citando la referencia del caso; el Super-Admin lo decide en «Contracargos», con su segundo factor reciente y una explicación que recibe la entidad,
 * **una sola vez por caso** y sin reabrirlo:
 *
 * - **Se mantiene:** la reclamación sigue como estaba.
 * - **A favor de la entidad:** se perdona lo que queda de la deuda y se le devuelve lo que ya pagó de ella, por transferencia de KORUM a su cuenta verificada; la
 *   consola la tiene a la vista (alerta `CHARGEBACK_REVIEW_RETURN_PENDING`) hasta que el Super-Admin la marca hecha, con su segundo factor y la referencia.
 *
 * Una entidad ya cerrada se revisa fuera de la plataforma (la base de datos tampoco lo deja). Los dos pasos avisan a quienes firman y al email general.
 */

export type ChargebackReviewRejection = 'INVALID' | 'NOT_FOUND' | 'NOT_CLAIMED' | 'ALREADY_REVIEWED' | 'ENTITY_CLOSED' | 'NOTHING_TO_RETURN' | 'ALREADY_RETURNED' | 'STALE' | 'ACCOUNT_NOT_VERIFIED';

export class ChargebackReviewError extends Error {
  constructor(
    readonly reason: ChargebackReviewRejection,
    readonly fields: string[] = []
  ) {
    super(`No se puede revisar el contracargo: ${reason}.`);
    this.name = 'ChargebackReviewError';
  }
}

export interface ChargebackReviewResult {
  reviewId: number;
  outcome: ChargebackReviewOutcomeKey;
  forgivenCents: number;
  returnCents: number;
  entityNotified: boolean;
}

const fieldsOf = (issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey> }>) => [...new Set(issues.map((issue) => String(issue.path[0] ?? 'form')))];

/** Bloquea la deuda del caso antes de leer nada: una liquidación que la descuenta, un pago desde el panel, su contracargo o la transferencia esperan su turno. */
async function lockDebt(tx: Db, debtId: number, now: Date): Promise<void> {
  await tx.entityDebt.updateMany({ where: { id: debtId }, data: { updatedAt: now } });
}

/** Revisa un caso cerrado que se reclamó a la entidad. */
export async function reviewChargebackCase(db: Db, actor: VerifiedSuperadminActor, caseId: number, raw: unknown, now: Date = new Date(), meta?: RequestMeta): Promise<ChargebackReviewResult> {
  assertVerifiedSuperadmin(actor, 'chargeback.review', now);
  const parsed = chargebackReviewSchema.safeParse(raw);
  if (!parsed.success) throw new ChargebackReviewError('INVALID', fieldsOf(parsed.error.issues));
  const decision = parsed.data;
  return inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'chargeback.review', now);
    const found = await tx.chargebackCase.findUnique({ where: { id: caseId }, select: { id: true, status: true, outcome: true, organizationId: true, initiativeId: true, contributionId: true } });
    if (!found) throw new ChargebackReviewError('NOT_FOUND');
    const debtRow = found.status === 'RESOLVED' && found.outcome === 'CLAIMED_FROM_ENTITY' ? await tx.entityDebt.findFirst({ where: { chargebackCaseId: caseId, origin: 'CHARGEBACK_CLAIM' }, select: { id: true } }) : null;
    if (!debtRow) throw new ChargebackReviewError('NOT_CLAIMED');
    // La deuda y después la entidad, en el orden en que las bloquean una liquidación y el contracargo de un pago de deuda: una baja que cierra la entidad a la
    // vez o termina antes (y aquí se ve) o espera a que esto acabe.
    await lockDebt(tx, debtRow.id, now);
    await tx.organization.updateMany({ where: { id: found.organizationId }, data: { updatedAt: now } });
    const organization = await tx.organization.findUniqueOrThrow({ where: { id: found.organizationId }, select: { archivedAt: true } });
    if (organization.archivedAt !== null) throw new ChargebackReviewError('ENTITY_CLOSED');
    if ((await tx.chargebackCaseReview.count({ where: { caseId } })) > 0) throw new ChargebackReviewError('ALREADY_REVIEWED');
    const debt = await tx.entityDebt.findUniqueOrThrow({ where: { id: debtRow.id }, select: { id: true, organizationId: true, initiativeId: true, originalCents: true, outstandingCents: true, movements: { select: { kind: true, amountCents: true } } } });
    const figures = decision.outcome === 'IN_FAVOR' ? inFavorFigures(debt, debt.movements) : { forgivenCents: 0, returnCents: 0 };
    let journalId: number | null = null;
    if (figures.forgivenCents + figures.returnCents > 0) {
      const { journal } = await postJournal(tx, {
        idempotencyKey: `chargeback:review:${caseId}`,
        kind: 'CHARGEBACK_REVIEW',
        description: `Revisión a favor de la entidad del contracargo ${chargebackReference(caseId)} (deuda ${debtReference(debt.id)})`,
        organizationId: debt.organizationId,
        initiativeId: debt.initiativeId,
        occurredAt: now,
        createdById: actor.userId,
        lines: chargebackReviewLines({ organizationId: debt.organizationId, ...figures })
      });
      journalId = journal.id;
    }
    let fullDeductionOff = false;
    if (figures.forgivenCents > 0 && journalId !== null) {
      await tx.entityDebtMovement.create({
        data: { debtId: debt.id, organizationId: debt.organizationId, kind: 'FORGIVEN', amountCents: figures.forgivenCents, journalId, reason: 'CASE_REVIEW', explanation: decision.explanation, actorUserId: actor.userId, createdAt: now }
      });
      // Si con esto la entidad ya no debe nada, «Descontad toda la deuda» se quita sola (decisión 202), como al rebajar una deuda.
      fullDeductionOff = await clearFullDeductionIfSettledInTx(tx, debt.organizationId);
    }
    const review = await tx.chargebackCaseReview.create({
      data: {
        caseId,
        organizationId: debt.organizationId,
        debtId: debt.id,
        outcome: decision.outcome,
        explanation: decision.explanation,
        reviewedById: actor.userId,
        reviewedAt: now,
        forgivenCents: figures.forgivenCents,
        returnCents: figures.returnCents,
        journalId
      },
      select: { id: true }
    });
    if (figures.returnCents > 0) {
      await raiseAlert(
        tx,
        {
          type: 'CHARGEBACK_REVIEW_RETURN_PENDING',
          severity: 'WARNING',
          dedupeKey: reviewReturnAlertKey(review.id),
          organizationId: debt.organizationId,
          targetType: 'ChargebackCaseReview',
          targetId: String(review.id),
          detail: { reviewId: review.id, caseId, debtId: debt.id, returnCents: figures.returnCents, pendingCents: figures.returnCents }
        },
        now
      );
    }
    const { outstandingCents } = await tx.entityDebt.findUniqueOrThrow({ where: { id: debt.id }, select: { outstandingCents: true } });
    const entityNotified =
      (await queueCaseReviewedNotice(tx, { reviewId: review.id, caseId, debtId: debt.id, organizationId: debt.organizationId, initiativeId: debt.initiativeId }, { outcome: decision.outcome, explanation: decision.explanation, ...figures, outstandingCents, fullDeductionOff })) > 0;
    if (entityNotified) await tx.chargebackCaseReview.update({ where: { id: review.id }, data: { notifiedAt: now } });
    await writeAudit(tx, {
      ...auditWho(actor, meta),
      organizationId: debt.organizationId,
      action: 'chargeback.case_reviewed',
      targetType: 'ChargebackCase',
      targetId: String(caseId),
      metadata: { reviewId: review.id, outcome: decision.outcome, debtId: debt.id, initiativeId: debt.initiativeId, forgivenCents: figures.forgivenCents, returnCents: figures.returnCents, outstandingCents, journalId, entityNotified, explanation: decision.explanation }
    });
    return { reviewId: review.id, outcome: decision.outcome, ...figures, entityNotified };
  });
}

/** Marca hecha la transferencia de KORUM a la entidad por lo que quedaba por devolver de una revisión a su favor. */
export async function markReviewReturnTransferred(
  db: Db,
  actor: VerifiedSuperadminActor,
  reviewId: number,
  raw: unknown,
  now: Date = new Date(),
  meta?: RequestMeta
): Promise<{ transferredCents: number; entityNotified: boolean }> {
  assertVerifiedSuperadmin(actor, 'chargeback.review_return', now);
  const parsed = reviewReturnSchema.safeParse(raw);
  if (!parsed.success) throw new ChargebackReviewError('INVALID', fieldsOf(parsed.error.issues));
  const input = parsed.data;
  return inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'chargeback.review_return', now);
    const head = await tx.chargebackCaseReview.findUnique({ where: { id: reviewId }, select: { debtId: true } });
    if (!head) throw new ChargebackReviewError('NOT_FOUND');
    // Con la deuda bloqueada, como la bloquea el contracargo de un pago de esa deuda: lo que el banco le devuelve no se cruza con la transferencia.
    await lockDebt(tx, head.debtId, now);
    const review = await tx.chargebackCaseReview.findUniqueOrThrow({
      where: { id: reviewId },
      select: { id: true, caseId: true, debtId: true, organizationId: true, outcome: true, returnCents: true, returnOffsetCents: true, returnedAt: true, debt: { select: { initiativeId: true } } }
    });
    if (review.returnedAt !== null) throw new ChargebackReviewError('ALREADY_RETURNED');
    const pendingCents = review.outcome === 'IN_FAVOR' ? reviewPendingCents(review) : 0;
    if (pendingCents === 0) throw new ChargebackReviewError('NOTHING_TO_RETURN');
    if (input.expectedPendingCents !== pendingCents) throw new ChargebackReviewError('STALE', ['expectedPendingCents']);
    // Solo a la cuenta verificada: si la entidad ha vuelto a enviar sus documentos (otra cuenta), se espera a verificarlos, como en las liquidaciones.
    const { kybStatus } = await tx.organization.findUniqueOrThrow({ where: { id: review.organizationId }, select: { kybStatus: true } });
    if (kybStatus !== 'VERIFIED') throw new ChargebackReviewError('ACCOUNT_NOT_VERIFIED');
    const { journal } = await postJournal(tx, {
      idempotencyKey: `chargeback:review-return:${review.id}`,
      kind: 'CHARGEBACK_REVIEW_RETURN',
      description: `Transferencia de KORUM a la entidad por la revisión del contracargo ${chargebackReference(review.caseId)}`,
      organizationId: review.organizationId,
      initiativeId: review.debt.initiativeId,
      occurredAt: now,
      createdById: actor.userId,
      lines: reviewReturnLines(review.organizationId, pendingCents)
    });
    const { count } = await tx.chargebackCaseReview.updateMany({
      where: { id: review.id, returnedAt: null },
      data: { returnedAt: now, returnedById: actor.userId, returnReference: input.reference, returnJournalId: journal.id }
    });
    if (count !== 1) throw new ChargebackReviewError('ALREADY_RETURNED');
    await resolveAlert(tx, reviewReturnAlertKey(review.id), now);
    const entityNotified =
      (await queueReviewReturnSentNotice(tx, { reviewId: review.id, caseId: review.caseId, debtId: review.debtId, organizationId: review.organizationId, initiativeId: review.debt.initiativeId }, { amountCents: pendingCents, returnCents: review.returnCents, offsetCents: review.returnOffsetCents, reference: input.reference })) > 0;
    await writeAudit(tx, {
      ...auditWho(actor, meta),
      organizationId: review.organizationId,
      action: 'chargeback.review_return_sent',
      targetType: 'ChargebackCaseReview',
      targetId: String(review.id),
      metadata: { caseId: review.caseId, debtId: review.debtId, transferredCents: pendingCents, offsetCents: review.returnOffsetCents, reference: input.reference, journalId: journal.id, entityNotified }
    });
    return { transferredCents: pendingCents, entityNotified };
  });
}

/** Una transferencia que KORUM debe a una entidad tras revisar un contracargo a su favor, para la consola. */
export interface PendingReviewReturnView {
  reviewId: number;
  caseId: number;
  reference: string;
  debtReference: string;
  organizationId: string;
  organizationName: string;
  initiativeTitle: string;
  reviewedAt: string;
  returnCents: number;
  offsetCents: number;
  pendingCents: number;
  /** La cuenta de la entidad a medias, para reconocerla: la entera está en sus documentos. */
  ibanHint: string | null;
  /** Si sus documentos (y con ellos la cuenta) están verificados: sin eso no se transfiere. */
  accountVerified: boolean;
}

/** Las transferencias pendientes, de la más antigua a la más nueva. Todas: son pocas y cada una es dinero que KORUM debe. */
export async function loadPendingReviewReturns(db: Db): Promise<PendingReviewReturnView[]> {
  const rows = await db.chargebackCaseReview.findMany({
    where: { outcome: 'IN_FAVOR', returnedAt: null, returnCents: { gt: 0 } },
    orderBy: { reviewedAt: 'asc' },
    select: {
      id: true,
      caseId: true,
      debtId: true,
      reviewedAt: true,
      returnCents: true,
      returnOffsetCents: true,
      returnedAt: true,
      organizationId: true,
      organization: { select: { name: true, iban: true, kybStatus: true } },
      case: { select: { initiative: { select: { title: true } } } }
    }
  });
  return rows
    .map((row) => ({
      reviewId: row.id,
      caseId: row.caseId,
      reference: chargebackReference(row.caseId),
      debtReference: debtReference(row.debtId),
      organizationId: row.organizationId,
      organizationName: row.organization.name,
      initiativeTitle: row.case.initiative.title,
      reviewedAt: row.reviewedAt.toISOString(),
      returnCents: row.returnCents,
      offsetCents: row.returnOffsetCents,
      pendingCents: reviewPendingCents(row),
      ibanHint: ibanHint(row.organization.iban),
      accountVerified: row.organization.kybStatus === 'VERIFIED'
    }))
    .filter((row) => row.pendingCents > 0);
}
