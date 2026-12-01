import { HELD_REFUND_ALERT_PREFIX, heldRefundActions, heldRefundOfAlert, partialRefundReviewSchema, type HeldRefundBlock, type PartialRefundReviewOutcome } from '@/core/finance/partial-refund-review-rules';
import { assertVerifiedSuperadmin, revalidateActor, type VerifiedSuperadminActor } from '@/core/security/verified-actor';
import { inTransaction, QUEUED_TRANSACTION, type Db } from '@/lib/db';
import type { RequestMeta } from '@/repositories/tenant-guard';
import { writeAudit } from '@/services/audit/audit.service';
import { heldRefundStateFor, noticeMatchesCharge } from '@/services/payments/held-refund-state';
import { reviewHeldRefundInTx } from '@/services/payments/partial-refund-review';
import type { PaymentEventOptions } from '@/services/payments/payment-events.service';
import { isSettled } from '@/services/payments/payment-reversals';
import { auditWho } from './global-rules.service';

/**
 * Devoluciones parciales retenidas en la consola (Sprint 5.19c, N27, decisión 156), en la página de «Contracargos». Se enseña cada una con lo que hace falta para
 * revisarla con PAYCOMET (el pedido, la campaña, qué se iba a devolver y los avisos que esperan) y lo que se puede hacer con ella; resolverla pide el segundo factor
 * reciente y una nota. También se enseñan, sin acción, las ya devueltas con su alerta abierta (el banco pudo retirar el cobro entero).
 *
 * Auditoría en dos filas, como los contracargos del 5.19b: `payment.partial_refund_reviewed`, que la entidad ve en su registro (qué se decidió, el importe y la
 * campaña: cambian su campaña y su liquidación), solo en las de vales, y `payment.partial_refund_reviewed_internal`, solo de KORUM, con la nota, siempre.
 */

export interface HeldNoticeView {
  kind: 'CHARGEBACK' | 'REFUND' | 'OTHER';
  amountCents: number | null;
  /** Por el cobro entero en euros: se puede asentar por el camino de siempre. */
  matches: boolean;
  receivedAt: string;
}

export interface HeldRefundView {
  contributionId: number;
  paycometOrder: string | null;
  organizationName: string;
  initiativeId: number;
  initiativeTitle: string;
  reason: string;
  status: 'PENDING' | 'ON_HOLD' | 'REFUNDED' | 'CANCELLED';
  vouchers: number;
  amountCents: number;
  escrowCents: number;
  chargedCents: number;
  createdAt: string;
  notices: HeldNoticeView[];
  outcomes: PartialRefundReviewOutcome[];
  blocks: Partial<Record<PartialRefundReviewOutcome, HeldRefundBlock>>;
  none: HeldRefundBlock | null;
}

const HELD_REFUND_LIST_LIMIT = 100;

const noticeKind = (kind: string | undefined): HeldNoticeView['kind'] => (kind === 'CHARGEBACK' ? 'CHARGEBACK' : kind === 'REFUND_COMPLETED' ? 'REFUND' : 'OTHER');

const ROW_SELECT = {
  contributionId: true, initiativeId: true, reason: true, status: true, vouchers: true, amountCents: true, escrowCents: true, sendingAt: true, createdAt: true,
  organization: { select: { name: true } },
  initiative: { select: { title: true, payout: { select: { status: true } } } },
  contribution: { select: { paycometOrder: true, totalChargedCents: true, status: true } }
} as const;

/** Las retenidas (las más antiguas primero) y las ya devueltas cuya alerta sigue abierta. */
export async function loadHeldRefunds(db: Db): Promise<HeldRefundView[]> {
  const limit = HELD_REFUND_LIST_LIMIT;
  const alerts = await db.opsAlert.findMany({ where: { status: 'OPEN', dedupeKey: { startsWith: HELD_REFUND_ALERT_PREFIX } }, orderBy: { firstSeenAt: 'asc' }, take: limit, select: { dedupeKey: true } });
  const alerted = alerts.map((alert) => heldRefundOfAlert(alert.dedupeKey)).filter((id): id is number => id !== null);
  const rows = await db.partialRefund.findMany({ where: { OR: [{ status: 'ON_HOLD' }, { contributionId: { in: alerted }, status: 'REFUNDED' }] }, orderBy: { createdAt: 'asc' }, take: limit, select: ROW_SELECT });
  const views: HeldRefundView[] = [];
  // Una detrás de otra: son pocas (una retenida es una excepción) y cada una mira los avisos de su pedido.
  for (const row of rows) {
    const { state, notices: found } = await heldRefundStateFor(db, row, isSettled(row.initiative.payout?.status));
    const notices = [...found.pending, ...found.inFlight];
    const actions = heldRefundActions(state);
    views.push({
      contributionId: row.contributionId,
      paycometOrder: row.contribution.paycometOrder,
      organizationName: row.organization.name,
      initiativeId: row.initiativeId,
      initiativeTitle: row.initiative.title,
      reason: row.reason,
      status: row.status,
      vouchers: row.vouchers,
      amountCents: row.amountCents,
      escrowCents: row.escrowCents,
      chargedCents: row.contribution.totalChargedCents,
      createdAt: row.createdAt.toISOString(),
      notices: notices.map((notice) => ({ kind: noticeKind(notice.notification?.kind), amountCents: notice.notification?.amountCents ?? null, matches: noticeMatchesCharge(notice, row.contribution.totalChargedCents), receivedAt: notice.receivedAt.toISOString() })),
      ...actions
    });
  }
  return views;
}

/** ¿Se resuelve en la consola la retenida de este cobro? Su alerta solo se cierra al liberarla o anularla; la que no tiene salida aquí, con el botón de siempre. */
export async function heldRefundIsResolvable(db: Db, contributionId: number): Promise<boolean> {
  const row = await db.partialRefund.findFirst({ where: { contributionId, status: 'ON_HOLD' }, select: ROW_SELECT });
  if (!row) return false;
  return heldRefundActions((await heldRefundStateFor(db, row, isSettled(row.initiative.payout?.status))).state).outcomes.length > 0;
}

export class HeldRefundReviewInputError extends Error {
  constructor() {
    super('La revisión de la devolución retenida no es válida.');
    this.name = 'HeldRefundReviewInputError';
  }
}

/** Libera o anula una devolución retenida. Devuelve la salida y cuántos avisos de PAYCOMET se asentaron. */
export async function reviewHeldRefund(
  db: Db,
  actor: VerifiedSuperadminActor,
  contributionId: number,
  raw: unknown,
  now: Date = new Date(),
  meta?: RequestMeta,
  events?: PaymentEventOptions
): Promise<{ outcome: PartialRefundReviewOutcome; noticesSettled: number }> {
  assertVerifiedSuperadmin(actor, 'payment.review_held_refund', now);
  const parsed = partialRefundReviewSchema.safeParse(raw);
  if (!parsed.success) throw new HeldRefundReviewInputError();
  const { outcome, note } = parsed.data;
  // Espera a la campaña como el webhook: en plena venta, otras compras la tienen bloqueada a ratos.
  return inTransaction(
    db,
    async (tx) => {
      await revalidateActor(tx, actor, 'payment.review_held_refund', now);
      const result = await reviewHeldRefundInTx(tx, contributionId, outcome, now, { createdById: actor.userId, events });
      const facts = { outcome, reason: result.reason, amountCents: result.amountCents, noticesSettled: result.noticesSettled, initiativeId: result.initiativeId };
      const who = { ...auditWho(actor, meta), organizationId: result.organizationId, targetType: 'Contribution', targetId: String(contributionId) };
      // La entidad ve la de unos vales (cambia su campaña y su liquidación); la de la gestión de Mi Hucha no le afecta y contaría que una familia se dio de baja.
      if (result.escrowCents > 0) await writeAudit(tx, { ...who, action: 'payment.partial_refund_reviewed', metadata: facts });
      await writeAudit(tx, { ...who, action: 'payment.partial_refund_reviewed_internal', metadata: { ...facts, note } });
      return { outcome, noticesSettled: result.noticesSettled };
    },
    QUEUED_TRANSACTION
  );
}

