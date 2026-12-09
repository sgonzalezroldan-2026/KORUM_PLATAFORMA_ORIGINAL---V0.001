import {
  chargebackReviewLines,
  chargebackReviewSchema,
  citesCase,
  inFavorFigures,
  requestInTime,
  reviewReturnDueDate,
  reviewReturnSeverity,
  reviewPendingCents,
  reviewReturnAlertKey,
  reviewReturnLines,
  reviewReturnSchema,
  type ChargebackReviewOutcomeKey
} from '@/core/finance/chargeback-case-review-rules';
import { chargebackReference } from '@/core/finance/chargeback-review-rules';
import { debtReference, forgivenInvoiceLines, forgivenLines, type RectifiableLine } from '@/core/finance/entity-debt-rules';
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
import { debtInvoiceOf } from './entity-debts-admin.service';
import { unissuedChargebackFeeRemaining } from '@/services/invoicing/chargeback-fee-invoice';
import { entityBreachPendingKey } from '@/services/invoicing/entity-breach-invoice';
import { RectificationNotAllowedError, rectifyByDifference } from '@/services/invoicing/invoice.service';
import type { InvoicingContext } from '@/services/payments/sponsor-fee-invoice';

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
 *
 * **Desde el Sprint 5.20c3d:** la revisión se liga al mensaje del buzón prioritario con el que la entidad la pidió, que cita la referencia del caso y llegó en los
 * 15 días naturales desde el cierre (decisión 226; la base también lo comprueba); a favor, la tasa de PAYCOMET reclamada que quede sin rectificar se deshace con su
 * rectificativa (decisión 225) y la transferencia lleva su fecha límite, 10 días hábiles (decisión 227).
 */

export type ChargebackReviewRejection =
  | 'INVALID'
  | 'NOT_FOUND'
  | 'NOT_CLAIMED'
  | 'ALREADY_REVIEWED'
  | 'ENTITY_CLOSED'
  | 'NOTHING_TO_RETURN'
  | 'ALREADY_RETURNED'
  | 'STALE'
  | 'ACCOUNT_NOT_VERIFIED'
  | 'REQUEST_NOT_FOUND'
  | 'REQUEST_LATE'
  | 'INVOICE_UNAVAILABLE';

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

/**
 * Revisa un caso cerrado que se reclamó a la entidad. `invoicing`: el emisor de las facturas, leído antes de abrir la transacción; sin él, una revisión a favor de
 * un caso con la tasa de PAYCOMET facturada no se puede hacer (su rectificativa no saldría).
 */
export async function reviewChargebackCase(
  db: Db,
  actor: VerifiedSuperadminActor,
  caseId: number,
  raw: unknown,
  now: Date = new Date(),
  meta?: RequestMeta,
  options: { invoicing?: InvoicingContext } = {}
): Promise<ChargebackReviewResult> {
  assertVerifiedSuperadmin(actor, 'chargeback.review', now);
  const parsed = chargebackReviewSchema.safeParse(raw);
  if (!parsed.success) throw new ChargebackReviewError('INVALID', fieldsOf(parsed.error.issues));
  const decision = parsed.data;
  return inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'chargeback.review', now);
    const found = await tx.chargebackCase.findUnique({
      where: { id: caseId },
      select: { id: true, status: true, outcome: true, organizationId: true, initiativeId: true, contributionId: true, resolvedAt: true, claimFeeCents: true, initiative: { select: { title: true } } }
    });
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
    // El mensaje con el que la entidad la pidió (decisión 226): suyo, a KORUM, citando la referencia del caso y dentro de los 15 días desde el cierre.
    const request = await tx.supportTicket.findFirst({ where: { id: decision.requestTicketId, organizationId: found.organizationId, fromOrganization: true, target: 'SUPERADMIN' }, select: { subject: true, message: true, createdAt: true } });
    if (!request || !citesCase(`${request.subject}\n${request.message}`, caseId)) throw new ChargebackReviewError('REQUEST_NOT_FOUND', ['requestTicketId']);
    if (found.resolvedAt === null || !requestInTime(found.resolvedAt, request.createdAt)) throw new ChargebackReviewError('REQUEST_LATE', ['requestTicketId']);
    const debt = await tx.entityDebt.findUniqueOrThrow({ where: { id: debtRow.id }, select: { id: true, organizationId: true, initiativeId: true, originalCents: true, outstandingCents: true, movements: { select: { kind: true, amountCents: true } } } });
    const figures = decision.outcome === 'IN_FAVOR' ? inFavorFigures(debt, debt.movements) : { forgivenCents: 0, returnCents: 0 };
    // A favor, la tasa de PAYCOMET que se reclamó con el caso (decisión 225) deja de ser ingreso de KORUM **entera**, en lo que quede sin rectificar, con su
    // rectificativa: la entidad no la debía, aunque KORUM ya hubiera dejado de reclamar parte de la deuda. Si su factura aún no se ha emitido (pendiente de los
    // datos del emisor o del CIF de la entidad), el libro la deshace igual y el reintento factura solo lo que quede: la factura nunca frena el dinero.
    let feeReversed: RectifiableLine[] = [];
    let rectificationNumber: string | null = null;
    const claimFeeCents = found.claimFeeCents ?? 0;
    if (decision.outcome === 'IN_FAVOR' && claimFeeCents > 0) {
      const issued = (await tx.invoice.count({ where: { entityDebtId: debt.id, invoiceType: 'F1' } })) > 0;
      const invoice = issued ? await debtInvoiceOf(tx, { entityDebtId: debt.id }) : null;
      // Lo que queda de la tasa según el libro (un libro con más tasa deshecha que reclamada se rechaza, no rompe).
      const ledgerRemaining = async () => {
        try {
          return await unissuedChargebackFeeRemaining(tx, debt.id, claimFeeCents);
        } catch (error) {
          if (error instanceof RangeError) throw new ChargebackReviewError('INVOICE_UNAVAILABLE');
          throw error;
        }
      };
      // Con la factura emitida hace falta para rectificarla, salvo que ya no quede nada de la tasa por rectificar.
      if (issued && (!invoice || !options.invoicing) && (await ledgerRemaining()).some((line) => line.totalAmountCents > 0)) throw new ChargebackReviewError('INVOICE_UNAVAILABLE');
      const remaining = invoice && options.invoicing ? invoice.remaining : issued ? [] : await ledgerRemaining();
      const share = remaining.reduce((sum, line) => sum + Math.max(0, line.totalAmountCents), 0);
      if (share > 0) feeReversed = forgivenLines(remaining, share);
      // Sin factura emitida, la tasa se deshace entera: ya no hay nada que facturar y su alerta se cierra.
      if (!issued) await resolveAlert(tx, entityBreachPendingKey(debt.id), now);
      if (invoice && options.invoicing && feeReversed.length > 0) {
        try {
          const rectified = await rectifyByDifference(
            tx,
            {
              invoiceId: invoice.id,
              issuerTaxId: options.invoicing.issuerTaxId,
              issuerName: options.invoicing.issuerName,
              keyring: options.invoicing.keyring,
              concept: `Revisión a favor de la entidad del contracargo ${chargebackReference(caseId)} · «${found.initiative.title}»`,
              idempotencyKey: `invoice:chargeback-review:${caseId}`,
              lines: forgivenInvoiceLines(feeReversed)
            },
            now
          );
          rectificationNumber = rectified.invoiceNumber;
        } catch (error) {
          if (error instanceof RectificationNotAllowedError) throw new ChargebackReviewError('INVOICE_UNAVAILABLE');
          throw error;
        }
      }
    }
    let journalId: number | null = null;
    if (figures.forgivenCents + figures.returnCents > 0 || feeReversed.length > 0) {
      const { journal } = await postJournal(tx, {
        idempotencyKey: `chargeback:review:${caseId}`,
        kind: 'CHARGEBACK_REVIEW',
        description: `Revisión a favor de la entidad del contracargo ${chargebackReference(caseId)} (deuda ${debtReference(debt.id)})`,
        organizationId: debt.organizationId,
        initiativeId: debt.initiativeId,
        occurredAt: now,
        createdById: actor.userId,
        lines: chargebackReviewLines({ organizationId: debt.organizationId, ...figures, feeReversed })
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
        journalId,
        requestTicketId: decision.requestTicketId
      },
      select: { id: true }
    });
    if (figures.returnCents > 0) {
      await raiseAlert(
        tx,
        {
          type: 'CHARGEBACK_REVIEW_RETURN_PENDING',
          // 10 días hábiles (decisión 227): pasa a crítica cuando quedan 2 o menos (la tarea diaria la sube).
          severity: reviewReturnSeverity(now, now),
          dedupeKey: reviewReturnAlertKey(review.id),
          organizationId: debt.organizationId,
          targetType: 'ChargebackCaseReview',
          targetId: String(review.id),
          detail: { reviewId: review.id, caseId, debtId: debt.id, returnCents: figures.returnCents, pendingCents: figures.returnCents, dueDate: reviewReturnDueDate(now) }
        },
        now
      );
    }
    const { outstandingCents } = await tx.entityDebt.findUniqueOrThrow({ where: { id: debt.id }, select: { outstandingCents: true } });
    const entityNotified =
      (await queueCaseReviewedNotice(tx, { reviewId: review.id, caseId, debtId: debt.id, organizationId: debt.organizationId, initiativeId: debt.initiativeId }, {
        outcome: decision.outcome,
        explanation: decision.explanation,
        ...figures,
        outstandingCents,
        fullDeductionOff,
        ...(figures.returnCents > 0 ? { returnDueDate: reviewReturnDueDate(now) } : {}),
        feeReversedCents: feeReversed.reduce((sum, line) => sum + line.totalAmountCents, 0)
      })) > 0;
    if (entityNotified) await tx.chargebackCaseReview.update({ where: { id: review.id }, data: { notifiedAt: now } });
    await writeAudit(tx, {
      ...auditWho(actor, meta),
      organizationId: debt.organizationId,
      action: 'chargeback.case_reviewed',
      targetType: 'ChargebackCase',
      targetId: String(caseId),
      metadata: {
        reviewId: review.id,
        outcome: decision.outcome,
        debtId: debt.id,
        initiativeId: debt.initiativeId,
        requestTicketId: decision.requestTicketId,
        forgivenCents: figures.forgivenCents,
        returnCents: figures.returnCents,
        feeReversedCents: feeReversed.reduce((sum, line) => sum + line.totalAmountCents, 0),
        rectification: rectificationNumber,
        returnDueDate: figures.returnCents > 0 ? reviewReturnDueDate(now) : null,
        outstandingCents,
        journalId,
        entityNotified,
        explanation: decision.explanation
      }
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
  /** El último día para transferirla (decisión 227): 10 días hábiles desde la revisión, en ISO. */
  dueDate: string;
  /** Crítica: quedan 2 días hábiles o menos, o ya venció. */
  urgent: boolean;
  returnCents: number;
  offsetCents: number;
  pendingCents: number;
  /** La cuenta de la entidad a medias, para reconocerla: la entera está en sus documentos. */
  ibanHint: string | null;
  /** Si sus documentos (y con ellos la cuenta) están verificados: sin eso no se transfiere. */
  accountVerified: boolean;
}

/** Las transferencias pendientes, de la más antigua a la más nueva. Todas: son pocas y cada una es dinero que KORUM debe. */
export async function loadPendingReviewReturns(db: Db, now: Date = new Date()): Promise<PendingReviewReturnView[]> {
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
      dueDate: reviewReturnDueDate(row.reviewedAt),
      urgent: reviewReturnSeverity(row.reviewedAt, now) === 'CRITICAL',
      returnCents: row.returnCents,
      offsetCents: row.returnOffsetCents,
      pendingCents: reviewPendingCents(row),
      ibanHint: ibanHint(row.organization.iban),
      accountVerified: row.organization.kybStatus === 'VERIFIED'
    }))
    .filter((row) => row.pendingCents > 0);
}
