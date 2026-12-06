import {
  allowedOutcomes,
  chargebackDecisionSchema,
  chargebackReference,
  resolutionLines,
  type ChargebackCaseKindKey,
  type ChargebackClaimReasonKey,
  type ChargebackOutcomeKey
} from '@/core/finance/chargeback-review-rules';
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

/**
 * Contracargos en revisión en la consola (Sprint 5.19b, decisión 53). Un caso se abre solo al asentar el contracargo (`chargeback-review.ts`); aquí el Super-Admin
 * lo ve con lo que necesita para discutirlo con el banco a través de PAYCOMET (el pedido, la fecha, la campaña y el expediente de la aportación, con la lectura
 * del QR si la hay) y con las consultas de la entidad que citan su referencia. Al terminar la disputa lo cierra, con el segundo factor reciente:
 *
 * - **Ganado ante el banco:** PAYCOMET devolvió el dinero; nadie pierde nada.
 * - **Lo asume KORUM:** sin engaño ni incumplimiento de la entidad.
 * - **Se reclama a la entidad** lo que llegó a la campaña, con un motivo de la lista: queda como deuda (`ORG_CLAIMS_RECEIVABLE`), que se cobra con el 5.20c.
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
  claimedCents: number | null;
  explanation: string | null;
  resolvedAt: string | null;
}

export interface ChargebackCasesView {
  open: ChargebackCaseView[];
  /** Todos los abiertos (la lista enseña los `LIMIT` más antiguos y, además, el que se pide por su referencia). */
  openTotal: number;
  resolved: ChargebackCaseView[];
  inReviewCents: number;
  claimedCents: number;
}

export const CHARGEBACK_LIST_LIMIT = 100;

const CASE_SELECT = {
  id: true, kind: true, status: true, contributionId: true, initiativeId: true, organizationId: true, chargedCents: true, amountCents: true, claimableCents: true, fromEscrow: true, feeCents: true,
  chargedAt: true, openedAt: true, entityAskedAt: true, resultNotifiedAt: true, outcome: true, claimReason: true, claimedCents: true, explanation: true, resolvedAt: true,
  organization: { select: { name: true, archivedAt: true } },
  initiative: { select: { title: true } },
  contribution: { select: { paycometOrder: true, type: true } }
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
 * La bandeja. `focusId`: el caso que se abre desde su alerta, que se enseña aunque no esté entre los `limit` más antiguos. Las cifras de arriba salen del libro
 * mayor (la conciliación diaria comprueba que cuadran con los casos).
 */
export async function loadChargebackCases(db: Db, focusId: number | null = null, limit: number = CHARGEBACK_LIST_LIMIT): Promise<ChargebackCasesView> {
  const [oldest, openTotal, resolved, totals, focused] = await Promise.all([
    db.chargebackCase.findMany({ where: { status: 'OPEN' }, orderBy: { openedAt: 'asc' }, take: limit, select: CASE_SELECT }),
    db.chargebackCase.count({ where: { status: 'OPEN' } }),
    db.chargebackCase.findMany({ where: { status: 'RESOLVED' }, orderBy: { resolvedAt: 'desc' }, take: limit, select: CASE_SELECT }),
    chargebackLedgerTotals(db),
    focusId === null ? null : db.chargebackCase.findFirst({ where: { id: focusId, status: 'OPEN' }, select: CASE_SELECT })
  ]);
  const open = focused && !oldest.some((row) => row.id === focused.id) ? [...oldest, focused] : oldest;
  // Solo importa si ya salió el dinero de los casos en los que se podría reclamar.
  const claimable = (row: (typeof open)[number]) => row.kind === 'SETTLED' && row.claimableCents > 0;
  const [messages, deliveredOf] = await Promise.all([citedMessages(db, open), deliveredByCase(db, open.filter(claimable).map(caseOrigin))]);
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
    claimedCents: row.claimedCents,
    explanation: row.explanation,
    resolvedAt: row.resolvedAt?.toISOString() ?? null
  });
  return { open: open.map(view), openTotal, resolved: resolved.map(view), inReviewCents: totals.inReviewCents, claimedCents: totals.claimedCents };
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
  meta?: RequestMeta
): Promise<{ outcome: ChargebackOutcomeKey; claimedCents: number | null; entityNotified: boolean }> {
  assertVerifiedSuperadmin(actor, 'chargeback.resolve', now);
  const parsed = chargebackDecisionSchema.safeParse(raw);
  if (!parsed.success) throw new ChargebackDecisionError('INVALID', [...new Set(parsed.error.issues.map((issue) => String(issue.path[0] ?? 'form')))]);
  const decision = parsed.data;
  return inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'chargeback.resolve', now);
    const found = await tx.chargebackCase.findUnique({ where: { id: caseId }, select: { id: true, status: true, kind: true, chargedCents: true, amountCents: true, claimableCents: true, fromEscrow: true, contribution: { select: { type: true } }, organizationId: true, initiativeId: true, contributionId: true, organization: { select: { archivedAt: true } } } });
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
    const claimedCents = decision.outcome === 'CLAIMED_FROM_ENTITY' ? found.claimableCents : null;
    const claimReason = decision.outcome === 'CLAIMED_FROM_ENTITY' ? decision.reason : null;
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
        explanation: decision.explanation
      })) > 0;
    // Solo cierra quien llega primero: el otro ve el caso ya cerrado (la fila queda bloqueada hasta confirmar).
    const { count } = await tx.chargebackCase.updateMany({
      where: { id: caseId, status: 'OPEN' },
      data: { status: 'RESOLVED', outcome: decision.outcome, claimReason, claimedCents, explanation: decision.explanation, resolvedAt: now, resolvedById: actor.userId, resultNotifiedAt: entityNotified ? now : null }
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
      lines: resolutionLines({ outcome: decision.outcome, amountCents: found.amountCents, claimedCents: claimedCents ?? 0, organizationId: found.organizationId, fee: decision.outcome === 'WON' || found.contribution.type === 'SPONSORSHIP' ? null : await purchaseFeeNet(tx, found.contributionId) })
    });
    await syncPurchaseInvoiceInTx(tx, found.contributionId, now, { mayIssue: false });
    // Lo reclamado es una deuda de la entidad (Sprint 5.20c, decisiones 190 y 194): nace con su aviso y su plazo, y se cobra de sus liquidaciones si no la paga.
    if (claimedCents !== null && claimedCents > 0) {
      await createEntityDebtInTx(tx, { organizationId: found.organizationId, initiativeId: found.initiativeId, origin: 'CHARGEBACK_CLAIM', sourceId: caseId, amountCents: claimedCents }, now);
    }
    await resolveAlert(tx, `CHARGEBACK_IN_REVIEW:case:${caseId}`, now);
    await writeAudit(tx, {
      ...auditWho(actor, meta),
      organizationId: found.organizationId,
      action: found.claimableCents > 0 ? 'chargeback.case_resolved' : 'chargeback.case_resolved_internal',
      targetType: 'ChargebackCase',
      targetId: String(caseId),
      metadata: { outcome: decision.outcome, reason: claimReason, amountCents: found.amountCents, claimedCents, entityNotified, initiativeId: found.initiativeId, contributionId: found.contributionId }
    });
    return { outcome: decision.outcome, claimedCents, entityNotified };
  });
}
