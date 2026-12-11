import { invalidRuleFields } from '@/core/admin/global-rules';
import {
  allowedKorumReasons,
  allowedOutcomes,
  chargebackClaimDebtCents,
  chargebackClaimFee,
  chargebackDecisionSchema,
  chargebackReference,
  resolutionLines,
  type ChargebackCaseKindKey,
  type ChargebackClaimReasonKey,
  type ChargebackKorumReasonKey,
  type ChargebackOutcomeKey
} from '@/core/finance/chargeback-review-rules';
import { evidenceDueDate, reviewRequestDeadline } from '@/core/finance/chargeback-case-review-rules';
import { inFavorFigures, reviewPendingCents, type ChargebackReviewOutcomeKey } from '@/core/finance/chargeback-case-review-rules';
import { postJournal } from '@/core/finance/ledger.service';
import { resolveAlert } from '@/core/jobs/ops-alerts';
import { notifySigners } from '@/core/jobs/notify';
import { assertVerifiedSuperadmin, revalidateActor, type VerifiedSuperadminActor } from '@/core/security/verified-actor';
import { inTransaction, type Db } from '@/lib/db';
import type { RequestMeta } from '@/repositories/tenant-guard';
import { writeAudit } from '@/services/audit/audit.service';
import { purchaseFeeNet, syncPurchaseInvoiceInTx } from '@/services/invoicing/purchase-invoices';
import { caseOrigin, chargebackLedgerTotals, deliveredByCase, isDelivered } from './chargeback-delivery';
import { auditWho } from './global-rules.service';
import { createEntityDebtInTx } from '@/services/debts/entity-debts';
import { reviewRequestsOf, type ReviewRequestView } from './chargeback-review-requests';
import { issueChargebackFeeInvoiceInTx } from '@/services/invoicing/chargeback-fee-invoice';
import type { InvoicingContext } from '@/services/payments/sponsor-fee-invoice';

/**
 * Contracargos en revisión en la consola (Sprint 5.19b, decisión 53). Un caso se abre solo al asentar el contracargo (`chargeback-review.ts`); aquí el Super-Admin
 * lo ve con lo que necesita para discutirlo con el banco a través de PAYCOMET (el pedido, la fecha, la campaña y el expediente de la aportación, con la lectura
 * del QR si la hay) y con las consultas de la entidad que citan su referencia. Al terminar la disputa lo cierra, con el segundo factor reciente:
 *
 * - **Ganado ante el banco:** PAYCOMET devolvió el dinero; nadie pierde nada.
 * - **Lo asume KORUM** (Sprint 5.20c3d, decisión 224): por un fallo técnico o de gestión suyo, o porque no se le puede reclamar a la entidad; con su motivo.
 * - **Se reclama a la entidad** lo que llegó a la campaña, con un motivo de la lista (perdido ante el banco, normalmente), más la tasa de PAYCOMET del caso con su
 *   IVA encima y su factura (decisión 225): queda como deuda (`ORG_CLAIMS_RECEIVABLE`), que se cobra con el 5.20c.
 *
 * La entidad recibe el resultado con su motivo y la explicación, si se le pidió información al abrirlo. Dos cierres a la vez no cierran dos veces.
 */

export type ChargebackDecisionRejection = 'INVALID' | 'NOT_FOUND' | 'NOT_OPEN' | 'OUTCOME_NOT_ALLOWED';

export class ChargebackDecisionError extends Error {
  readonly reason: ChargebackDecisionRejection;
  readonly fields: string[];

  constructor(reason: ChargebackDecisionRejection, fields: string[] = []) {
    super(`No se puede cerrar el caso de contracargo: ${reason}`);
    this.name = 'ChargebackDecisionError';
    this.reason = reason;
    this.fields = fields;
  }
}

export interface ChargebackCaseView {
  id: number;
  reference: string;
  kind: ChargebackCaseKindKey;
  status: 'OPEN' | 'RESOLVED';
  organizationId: string;
  organizationName: string;
  initiativeId: number;
  initiativeTitle: string;
  /** Pedido de PAYCOMET del cobro: lo que hace falta para buscarlo allí y pedir su expediente. Sin datos de quien pagó. */
  paycometOrder: string | null;
  contributionId: number;
  chargedAt: string;
  openedAt: string;
  amountCents: number;
  claimableCents: number;
  feeCents: number;
  /** Si se pidió información a quienes firman al abrirlo (salió algún email). */
  entityAsked: boolean;
  /** Si se envió el resultado a quienes firman al cerrarlo (salió algún email). */
  resultNotified: boolean;
  /** Algo se le podría reclamar, pero su liquidación aún no se ha enviado: reclamarlo espera (auditoría financiera del sprint). */
  claimWaitsPayout: boolean;
  /** La entidad ya está cerrada y algo de ese dinero le llegó: no se le puede reclamar desde la plataforma (Sprint 5.20c3b, decisión 217). */
  entityClosed: boolean;
  /** Consultas que la entidad ha escrito a KORUM citando la referencia del caso. */
  entityMessages: number;
  allowedOutcomes: ChargebackOutcomeKey[];
  outcome: ChargebackOutcomeKey | null;
  claimReason: ChargebackClaimReasonKey | null;
  /** Por qué lo asumió KORUM (desde el Sprint 5.20c3d). */
  korumReason: ChargebackKorumReasonKey | null;
  /** Los motivos de «lo asume KORUM» que encajan hoy con un caso abierto (decisión 224). */
  allowedKorumReasons: ChargebackKorumReasonKey[];
  claimedCents: number | null;
  /** La tasa de PAYCOMET reclamada con el caso y su IVA (decisión 225); `null` en los cerrados antes del Sprint 5.20c3d. */
  claimFeeCents: number | null;
  claimFeeVatCents: number | null;
  /** Hasta cuándo la entidad tenía para enviar lo que acredita el pago (5 días naturales desde que se abrió, decisión 226), en ISO. */
  evidenceDueDate: string;
  explanation: string | null;
  resolvedAt: string | null;
  /** La revisión del caso, si la entidad la pidió y el Super-Admin la decidió (Sprint 5.20c3c, N35): una sola por caso. */
  review: ChargebackReviewView | null;
  /** Se puede volver a revisar: cerrado reclamándolo a la entidad, con su deuda, sin revisar y con la entidad aún abierta (una cerrada se revisa fuera). */
  reviewable: boolean;
  /** Lo que movería hoy una revisión a favor: lo que se perdona y lo que KORUM le transferiría (lo ya pagado). Solo si se puede revisar. */
  reviewPreview: { forgivenCents: number; returnCents: number } | null;
  /** Cerrado reclamándolo a una entidad que ya está cerrada: si pide una revisión, se hace fuera de la plataforma. */
  reviewOutside: boolean;
  /** Los mensajes de la entidad que piden la revisión a tiempo (decisión 226): solo en los que se pueden revisar. */
  reviewRequests: ReviewRequestView[];
  /** Último día para pedir la revisión (15 días naturales desde el cierre), en ISO; solo en los que se pueden revisar. */
  reviewDeadline: string | null;
}

export interface ChargebackReviewView {
  id: number;
  outcome: ChargebackReviewOutcomeKey;
  explanation: string;
  reviewedAt: string;
  forgivenCents: number;
  returnCents: number;
  /** Lo que el banco de la entidad le devolvió de un pago de esa deuda antes de la transferencia. */
  offsetCents: number;
  /** Lo que KORUM aún tiene que transferirle (0 si ya se hizo o si no había nada). */
  pendingCents: number;
  returnedAt: string | null;
  returnReference: string | null;
  entityNotified: boolean;
}

export interface ChargebackCasesView {
  open: ChargebackCaseView[];
  /** Todos los abiertos (la lista enseña los `LIMIT` más antiguos y, además, el que se pide por su referencia). */
  openTotal: number;
  /** Una página de los cerrados, de los más recientes a los más antiguos (N106), y el que se pide por su referencia. */
  resolved: ChargebackCaseView[];
  /** La página de los cerrados que se enseña (0, la de los más recientes) y si hay otra más antigua. */
  resolvedPage: number;
  resolvedHasMore: boolean;
  inReviewCents: number;
  claimedCents: number;
}

export const CHARGEBACK_LIST_LIMIT = 100;
/** Casos cerrados por página (N106): crecen sin parar y la consola los lee por partes. */
export const RESOLVED_PAGE_SIZE = 20;
/** La última página que se puede pedir: más allá no se lee nada (2.000 casos cerrados hacia atrás). */
export const RESOLVED_MAX_PAGE = 99;

/** ¿Hay casos cerrados más antiguos que enseñar? Se leen uno más que la página para saberlo; en la última que se enseña (la 100), no: esa dirección volvería a la misma. */
export const hasOlderResolved = (page: number, fetched: number): boolean => page < RESOLVED_MAX_PAGE && fetched > RESOLVED_PAGE_SIZE;

const CASE_SELECT = {
  id: true, kind: true, status: true, contributionId: true, initiativeId: true, organizationId: true, chargedCents: true, amountCents: true, claimableCents: true, fromEscrow: true, feeCents: true,
  chargedAt: true, openedAt: true, entityAskedAt: true, resultNotifiedAt: true, outcome: true, claimReason: true, korumReason: true, claimedCents: true, claimFeeCents: true, claimFeeVatCents: true,
  explanation: true, resolvedAt: true,
  organization: { select: { name: true, archivedAt: true } },
  initiative: { select: { title: true } },
  contribution: { select: { paycometOrder: true, type: true } },
  entityDebt: { select: { origin: true, originalCents: true, outstandingCents: true, movements: { select: { kind: true, amountCents: true } } } },
  review: { select: { id: true, outcome: true, explanation: true, reviewedAt: true, forgivenCents: true, returnCents: true, returnOffsetCents: true, returnedAt: true, returnReference: true, notifiedAt: true } }
} as const;

/** Una referencia de caso citada en un texto («CB-12», no «CB-123» ni «XCB-12»). */
const CITED_REFERENCE = /(?:^|[^0-9A-Za-z])CB-(\d{1,10})(?![0-9])/gi;

/**
 * Cuántas consultas de la entidad citan la referencia de cada caso: una sola lectura de las que mencionan alguna referencia, de las entidades con casos en la lista,
 * y una sola pasada por ellas (cada consulta cuenta una vez por caso, y solo si el caso es de su entidad).
 */
async function citedMessages(db: Db, cases: ReadonlyArray<{ id: number; organizationId: string }>): Promise<Map<number, number>> {
  const counts = new Map<number, number>();
  if (cases.length === 0) return counts;
  const owner = new Map(cases.map((row) => [row.id, row.organizationId]));
  const tickets = await db.supportTicket.findMany({
    where: { organizationId: { in: [...new Set(owner.values())] }, fromOrganization: true, OR: [{ subject: { contains: 'CB-', mode: 'insensitive' } }, { message: { contains: 'CB-', mode: 'insensitive' } }] },
    select: { organizationId: true, subject: true, message: true }
  });
  for (const ticket of tickets) {
    const cited = new Set([...`${ticket.subject}\n${ticket.message}`.matchAll(CITED_REFERENCE)].map((match) => Number(match[1])));
    for (const id of cited) if (owner.get(id) === ticket.organizationId) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

/**
 * La bandeja. `focusId`: el caso que se abre desde su alerta, que se enseña aunque no esté entre los `limit` más antiguos. Los cerrados, por páginas de
 * `RESOLVED_PAGE_SIZE` (N106; `resolvedPage` 0 es la de los más recientes). Las cifras de arriba salen del libro mayor (la conciliación diaria comprueba que
 * cuadran con los casos).
 */
export async function loadChargebackCases(db: Db, focusId: number | null = null, limit: number = CHARGEBACK_LIST_LIMIT, resolvedPage: number = 0): Promise<ChargebackCasesView> {
  const asked = Number.isSafeInteger(resolvedPage) ? Math.min(Math.max(resolvedPage, 0), RESOLVED_MAX_PAGE) : 0;
  // Una página pasada del final (un enlace viejo, `?cerrados=10` con 12 cerrados) enseña la última que tiene casos, no una lista vacía.
  const page = asked === 0 ? 0 : Math.min(asked, Math.max(0, Math.ceil((await db.chargebackCase.count({ where: { status: 'RESOLVED' } })) / RESOLVED_PAGE_SIZE) - 1));
  const [oldest, openTotal, resolved, totals, focused] = await Promise.all([
    db.chargebackCase.findMany({ where: { status: 'OPEN' }, orderBy: { openedAt: 'asc' }, take: limit, select: CASE_SELECT }),
    db.chargebackCase.count({ where: { status: 'OPEN' } }),
    // Uno más que la página, para saber si hay otra; el orden, con el id para que dos cerrados a la vez no salten de página.
    db.chargebackCase.findMany({ where: { status: 'RESOLVED' }, orderBy: [{ resolvedAt: 'desc' }, { id: 'desc' }], skip: page * RESOLVED_PAGE_SIZE, take: RESOLVED_PAGE_SIZE + 1, select: CASE_SELECT }),
    chargebackLedgerTotals(db),
    // El caso que se abre desde su alerta: uno abierto o, desde el Sprint 5.20c3c, uno cerrado con su transferencia pendiente.
    focusId === null ? null : db.chargebackCase.findFirst({ where: { id: focusId }, select: CASE_SELECT })
  ]);
  const open = focused && focused.status === 'OPEN' && !oldest.some((row) => row.id === focused.id) ? [...oldest, focused] : oldest;
  const resolvedHasMore = hasOlderResolved(page, resolved.length);
  const pageRows = resolved.slice(0, RESOLVED_PAGE_SIZE);
  const closed = focused && focused.status === 'RESOLVED' && !pageRows.some((row) => row.id === focused.id) ? [...pageRows, focused] : pageRows;
  // Solo importa si ya salió el dinero de los casos en los que se podría reclamar.
  const claimable = (row: (typeof open)[number]) => row.kind === 'SETTLED' && row.claimableCents > 0;
  const reviewableRow = (row: (typeof open)[number]) => claimedWithDebt(row) && row.review === null && row.organization.archivedAt === null;
  const [messages, deliveredOf, reviewRequests] = await Promise.all([
    citedMessages(db, open),
    deliveredByCase(db, open.filter(claimable).map(caseOrigin)),
    reviewRequestsOf(db, closed.filter(reviewableRow))
  ]);
  const delivered = (row: (typeof open)[number]) => row.status === 'OPEN' && claimable(row) && deliveredOf(caseOrigin(row));
  const view = (row: (typeof open)[number]): ChargebackCaseView => ({
    id: row.id,
    reference: chargebackReference(row.id),
    kind: row.kind,
    status: row.status,
    organizationId: row.organizationId,
    organizationName: row.organization.name,
    initiativeId: row.initiativeId,
    initiativeTitle: row.initiative.title,
    paycometOrder: row.contribution.paycometOrder,
    contributionId: row.contributionId,
    chargedAt: row.chargedAt.toISOString(),
    openedAt: row.openedAt.toISOString(),
    amountCents: row.amountCents,
    claimableCents: row.claimableCents,
    feeCents: row.feeCents,
    entityAsked: row.entityAskedAt !== null,
    resultNotified: row.resultNotifiedAt !== null,
    claimWaitsPayout: row.status === 'OPEN' && claimable(row) && row.organization.archivedAt === null && !delivered(row),
    entityClosed: row.status === 'OPEN' && claimable(row) && row.organization.archivedAt !== null,
    entityMessages: messages.get(row.id) ?? 0,
    allowedOutcomes: allowedOutcomes(row.kind, row.claimableCents, row.amountCents === row.chargedCents, delivered(row), row.organization.archivedAt !== null),
    outcome: row.outcome,
    claimReason: row.claimReason,
    korumReason: row.korumReason,
    allowedKorumReasons: row.status === 'OPEN' ? allowedKorumReasons(row.kind, row.claimableCents, row.organization.archivedAt !== null) : [],
    claimedCents: row.claimedCents,
    claimFeeCents: row.claimFeeCents,
    claimFeeVatCents: row.claimFeeVatCents,
    evidenceDueDate: evidenceDueDate(row.openedAt),
    explanation: row.explanation,
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
    review: row.review
      ? {
          id: row.review.id,
          outcome: row.review.outcome,
          explanation: row.review.explanation,
          reviewedAt: row.review.reviewedAt.toISOString(),
          forgivenCents: row.review.forgivenCents,
          returnCents: row.review.returnCents,
          offsetCents: row.review.returnOffsetCents,
          pendingCents: reviewPendingCents(row.review),
          returnedAt: row.review.returnedAt?.toISOString() ?? null,
          returnReference: row.review.returnReference,
          entityNotified: row.review.notifiedAt !== null
        }
      : null,
    reviewable: reviewableRow(row),
    reviewPreview: reviewableRow(row) && row.entityDebt ? previewOf(row.entityDebt) : null,
    reviewOutside: claimedWithDebt(row) && row.review === null && row.organization.archivedAt !== null,
    reviewRequests: reviewRequests.requests.get(row.id) ?? [],
    reviewDeadline: reviewRequests.deadlines.get(row.id) ?? null
  });
  return { open: open.map(view), openTotal, resolved: closed.map(view), resolvedPage: page, resolvedHasMore, inReviewCents: totals.inReviewCents, claimedCents: totals.claimedCents };
}

/** Un caso cerrado reclamándolo a la entidad y del que nació su deuda: el único que se puede volver a revisar (N35). */
const claimedWithDebt = (row: { status: string; outcome: string | null; entityDebt: { origin: string } | null }) =>
  row.status === 'RESOLVED' && row.outcome === 'CLAIMED_FROM_ENTITY' && row.entityDebt !== null && row.entityDebt.origin === 'CHARGEBACK_CLAIM';

/** Lo que movería una revisión a favor, o `null` si la deuda no cuadra con sus movimientos (no debería pasar: la conciliación lo vigila). */
function previewOf(debt: Parameters<typeof inFavorFigures>[0] & { movements: Parameters<typeof inFavorFigures>[1] }): { forgivenCents: number; returnCents: number } | null {
  try {
    return inFavorFigures(debt, debt.movements);
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}


/** Casos abiertos, para el aviso del cuadro de mandos de la consola. */
export const countOpenChargebackCases = (db: Db): Promise<number> => db.chargebackCase.count({ where: { status: 'OPEN' } });

/** Cierra un caso abierto. Devuelve el resultado guardado. */
export async function resolveChargebackCase(
  db: Db,
  actor: VerifiedSuperadminActor,
  caseId: number,
  raw: unknown,
  now: Date = new Date(),
  meta?: RequestMeta,
  options: { invoicing?: InvoicingContext } = {}
): Promise<{ outcome: ChargebackOutcomeKey; claimedCents: number | null; entityNotified: boolean }> {
  assertVerifiedSuperadmin(actor, 'chargeback.resolve', now);
  const parsed = chargebackDecisionSchema.safeParse(raw);
  if (!parsed.success) throw new ChargebackDecisionError('INVALID', invalidRuleFields(parsed.error));
  const decision = parsed.data;
  return inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'chargeback.resolve', now);
    const found = await tx.chargebackCase.findUnique({
      where: { id: caseId },
      select: { id: true, status: true, kind: true, chargedCents: true, amountCents: true, claimableCents: true, fromEscrow: true, feeCents: true, contribution: { select: { type: true } }, organizationId: true, initiativeId: true, contributionId: true, organization: { select: { archivedAt: true } }, initiative: { select: { title: true } } }
    });
    if (!found) throw new ChargebackDecisionError('NOT_FOUND');
    if (found.status !== 'OPEN') throw new ChargebackDecisionError('NOT_OPEN');
    // Reclamar solo lo que ya salió hacia la entidad: si su liquidación aún se está enviando (o falló), espera. Solo hace falta mirarlo al reclamar.
    const delivered = decision.outcome === 'CLAIMED_FROM_ENTITY' && (await isDelivered(tx, caseOrigin(found)));
    // Una entidad ya cerrada no recibe reclamaciones desde la plataforma (decisión 217): su panel ya no existe y no podría pagarla ni discutirla. Al reclamar, con
    // la fila de la entidad bloqueada como la bloquea su cierre: un cierre a la vez o termina antes (y aquí se ve) o espera a que nazca la deuda (y no cierra).
    let closed = found.organization.archivedAt !== null;
    if (decision.outcome === 'CLAIMED_FROM_ENTITY') {
      await tx.organization.updateMany({ where: { id: found.organizationId }, data: { updatedAt: now } });
      closed = (await tx.organization.findUniqueOrThrow({ where: { id: found.organizationId }, select: { archivedAt: true } })).archivedAt !== null;
    }
    if (!allowedOutcomes(found.kind, found.claimableCents, found.amountCents === found.chargedCents, delivered, closed).includes(decision.outcome)) throw new ChargebackDecisionError('OUTCOME_NOT_ALLOWED', ['outcome']);
    // Lo asume KORUM solo con un motivo que encaje (decisión 224): si algo se le puede reclamar a la entidad, solo un fallo de KORUM lo evita.
    const korumReason = decision.outcome === 'ASSUMED_BY_KORUM' ? decision.korumReason : null;
    if (korumReason !== null && !allowedKorumReasons(found.kind, found.claimableCents, closed).includes(korumReason)) throw new ChargebackDecisionError('OUTCOME_NOT_ALLOWED', ['korumReason']);
    const claimedCents = decision.outcome === 'CLAIMED_FROM_ENTITY' ? found.claimableCents : null;
    const claimReason = decision.outcome === 'CLAIMED_FROM_ENTITY' ? decision.reason : null;
    // Reclamado, la entidad paga además la tasa de PAYCOMET de este contracargo con su IVA encima (decisión 225), la del caso (la que KORUM ya pagó).
    const claimFee = decision.outcome === 'CLAIMED_FROM_ENTITY' ? chargebackClaimFee(found.feeCents) : null;
    // La entidad solo recibe el resultado si el caso le afecta (algo de ese dinero le llegó); consta que se le avisó solo si salió algún email. Se escribe antes
    // de cerrar para guardarlo con el cierre: si otro cierre llega primero, todo se deshace con la transacción.
    const entityNotified =
      found.claimableCents > 0 &&
      (await notifySigners(tx, found.organizationId, 'chargeback.caseResolved', `case:${caseId}`, {
        caseId,
        initiativeId: found.initiativeId,
        contributionId: found.contributionId,
        outcome: decision.outcome,
        amountCents: found.claimableCents,
        ...(claimReason ? { reason: claimReason } : {}),
        ...(korumReason ? { korumReason } : {}),
        ...(claimFee && claimFee.feeCents > 0 ? { feeCents: claimFee.feeCents, feeVatCents: claimFee.vatCents } : {}),
        ...(claimedCents !== null && claimFee ? { totalCents: chargebackClaimDebtCents(claimedCents, claimFee), reviewDeadline: reviewRequestDeadline(now) } : {}),
        explanation: decision.explanation
      })) > 0;
    // Solo cierra quien llega primero: el otro ve el caso ya cerrado (la fila queda bloqueada hasta confirmar).
    const { count } = await tx.chargebackCase.updateMany({
      where: { id: caseId, status: 'OPEN' },
      data: {
        status: 'RESOLVED',
        outcome: decision.outcome,
        claimReason,
        korumReason,
        claimedCents,
        claimFeeCents: claimFee?.feeCents ?? null,
        claimFeeVatCents: claimFee?.vatCents ?? null,
        explanation: decision.explanation,
        resolvedAt: now,
        resolvedById: actor.userId,
        resultNotifiedAt: entityNotified ? now : null
      }
    });
    if (count !== 1) throw new ChargebackDecisionError('NOT_OPEN');
    await postJournal(tx, {
      idempotencyKey: `chargeback:resolution:${caseId}`,
      kind: 'CHARGEBACK_RESOLUTION',
      description: `Cierre del caso de contracargo ${chargebackReference(caseId)}: ${decision.outcome}`,
      organizationId: found.organizationId,
      initiativeId: found.initiativeId,
      contributionId: found.contributionId,
      occurredAt: now,
      createdById: actor.userId,
      // La gestión de una compra perdida deja de ser ingreso con su cuota (N41); la de un comercio solo se anula si el banco indica fraude (decisión 182, en su alerta).
      lines: resolutionLines({
        outcome: decision.outcome,
        amountCents: found.amountCents,
        claimedCents: claimedCents ?? 0,
        organizationId: found.organizationId,
        fee: decision.outcome === 'WON' || found.contribution.type === 'SPONSORSHIP' ? null : await purchaseFeeNet(tx, found.contributionId),
        claimFee
      })
    });
    await syncPurchaseInvoiceInTx(tx, found.contributionId, now, { mayIssue: false });
    // Lo reclamado es una deuda de la entidad (Sprint 5.20c, decisiones 190 y 194): nace con su aviso y su plazo, y se cobra de sus liquidaciones si no la paga.
    // La deuda suma la tasa con su IVA (decisión 225), con su factura completa ligada a la deuda, que nunca la frena.
    let invoice: 'ISSUED' | 'PENDING' | 'NONE' = 'NONE';
    if (claimedCents !== null && claimedCents > 0 && claimFee) {
      const debt = await createEntityDebtInTx(tx, { organizationId: found.organizationId, initiativeId: found.initiativeId, origin: 'CHARGEBACK_CLAIM', sourceId: caseId, amountCents: chargebackClaimDebtCents(claimedCents, claimFee) }, now);
      if (debt) invoice = await issueChargebackFeeInvoiceInTx(tx, { debtId: debt.id, caseId, organizationId: found.organizationId, initiativeTitle: found.initiative.title, feeCents: claimFee.feeCents, invoicing: options.invoicing }, now);
    }
    await resolveAlert(tx, `CHARGEBACK_IN_REVIEW:case:${caseId}`, now);
    await writeAudit(tx, {
      ...auditWho(actor, meta),
      organizationId: found.organizationId,
      action: found.claimableCents > 0 ? 'chargeback.case_resolved' : 'chargeback.case_resolved_internal',
      targetType: 'ChargebackCase',
      targetId: String(caseId),
      metadata: {
        outcome: decision.outcome,
        reason: claimReason,
        korumReason,
        amountCents: found.amountCents,
        claimedCents,
        claimFeeCents: claimFee?.feeCents ?? null,
        claimFeeVatCents: claimFee?.vatCents ?? null,
        invoice,
        entityNotified,
        initiativeId: found.initiativeId,
        contributionId: found.contributionId
      }
    });
    return { outcome: decision.outcome, claimedCents, entityNotified };
  });
}
