import { retryDelayMs } from '@/core/jobs/job-schedule';
import { raiseAlert, resolveAlert } from '@/core/jobs/ops-alerts';
import { MAX_REFUND_ATTEMPTS } from '@/core/jobs/refund-attempts';
import { assertVerifiedSuperadmin, revalidateActor, type VerifiedSuperadminActor } from '@/core/security/verified-actor';
import { inTransaction, type Db } from '@/lib/db';
import { PaymentProviderError, type PaymentProvider } from '@/services/payments/payment-provider';
import { chargebackRefundNotMadeInTx, settleDebtPaymentRefundInTx } from './debt-payment-events';
import { panelPaymentAction, type PanelPaymentEvent } from './panel-payment-shared';

/**
 * Devolución de lo que sobró de un pago de deuda (Sprint 5.20c2): si otro pago, una liquidación o una rebaja se cruzaron, la entidad nunca paga más de lo que
 * debe y lo que sobra vuelve entero al mismo medio de pago. Mismo camino que la devolución de un cobro (`executePendingRefund` y la tarea `MASS_REFUND`): se
 * reserva antes de pedirla a PAYCOMET y se asienta al confirmarse. Un rechazo se reintenta con la misma espera creciente y, tras `MAX_REFUND_ATTEMPTS`, queda en
 * la consola; si no se sabe si se hizo (se cortó la conexión), no se reintenta a ciegas: lo resuelve el Super-Admin tras mirarlo en PAYCOMET.
 */

export type DebtRefundOutcome = 'REFUNDED' | 'NOTHING_TO_REFUND' | 'IN_PROGRESS' | 'REJECTED' | 'UNKNOWN';

/** Alertas propias de las devoluciones de pagos de deuda: su objetivo es el pago (`EntityDebtPayment`), nunca una aportación. */
export const debtRefundRejectedKey = (paymentId: number): string => `REFUND_REJECTED:debt-payment:${paymentId}`;
export const debtRefundStuckKey = (paymentId: number): string => `REFUND_STUCK:debt-payment:${paymentId}`;
const REJECTED_PREFIX = 'REFUND_REJECTED:debt-payment:';
const TARGET_TYPE = 'EntityDebtPayment';

/** Lo que sobra y aún se debe devolver: cobrado, con algo de más, sin devolver y sin un contracargo que lo haya retirado. */
const refundable = { status: 'COMPLETED' as const, excessCents: { gt: 0 }, excessRefundedAt: null, excessCancelledAt: null };
/**
 * La devolución ya pedida cuando llegó un contracargo: ya no se vuelve a pedir, pero PAYCOMET pudo hacerla. Sigue reservada hasta saberlo (su respuesta, su
 * aviso o el Super-Admin tras mirarlo), y mientras tanto cuenta como devolución atascada.
 */
const sentBeforeChargeback = { status: 'CHARGEBACK' as const, excessCents: { gt: 0 }, excessRefundedAt: null, excessCancelledAt: { not: null }, refundSendingAt: { not: null } };

export class DebtRefundNotAllowedError extends Error {
  constructor(paymentId: number, reason: string) {
    super(`La devolución del pago desde el panel ${paymentId} no se puede resolver: ${reason}.`);
    this.name = 'DebtRefundNotAllowedError';
  }
}

interface RefundResult {
  outcome: DebtRefundOutcome;
  code?: string;
}

async function requestRefund(db: Db, provider: PaymentProvider, paymentId: number, originalIp: string, now: Date): Promise<RefundResult> {
  const payment = await db.entityDebtPayment.findUniqueOrThrow({ where: { id: paymentId } });
  if (payment.status !== 'COMPLETED' || payment.excessCents <= 0 || payment.excessRefundedAt !== null || payment.excessCancelledAt !== null || !payment.paycometAuthCode) return { outcome: 'NOTHING_TO_REFUND' };
  const claim = await db.entityDebtPayment.updateMany({ where: { id: paymentId, ...refundable, refundSendingAt: null }, data: { refundSendingAt: now } });
  if (claim.count === 0) return { outcome: 'IN_PROGRESS' };
  const audit = (event: PanelPaymentEvent, code: string) =>
    db.auditLog.create({ data: { actorType: 'SYSTEM', organizationId: payment.organizationId, action: panelPaymentAction(payment.purpose, event), targetType: TARGET_TYPE, targetId: String(paymentId), metadataJson: { code, excessCents: payment.excessCents } } });
  try {
    await provider.refund({ order: payment.paycometOrder, authCode: payment.paycometAuthCode, amountCents: payment.excessCents, originalIp });
  } catch (error) {
    if (!(error instanceof PaymentProviderError)) throw error;
    if (error.outcomeUnknown) {
      // La reserva se queda puesta: hasta que una persona lo mire en PAYCOMET no se vuelve a pedir.
      await audit('refund_unknown', error.code);
      return { outcome: 'UNKNOWN', code: error.code };
    }
    await inTransaction(db, async (tx) => {
      const { count } = await tx.entityDebtPayment.updateMany({ where: { id: paymentId, excessRefundedAt: null, refundSendingAt: { not: null } }, data: { refundSendingAt: null } });
      // Si mientras se pedía llegó un contracargo, ya no se vuelve a pedir y su alerta deja de estar en rojo por ella.
      if (count === 1 && (await tx.entityDebtPayment.findUniqueOrThrow({ where: { id: paymentId }, select: { status: true } })).status === 'CHARGEBACK') await chargebackRefundNotMadeInTx(tx, paymentId);
    });
    await audit('refund_rejected', error.code);
    return { outcome: 'REJECTED', code: error.code };
  }
  await inTransaction(db, async (tx) => {
    await tx.entityDebtPayment.updateMany({ where: { id: paymentId }, data: { updatedAt: now } });
    await settleDebtPaymentRefundInTx(tx, paymentId, now);
  });
  return { outcome: 'REFUNDED' };
}

/** Pide a PAYCOMET la devolución de lo que sobró de un pago. La usa el simulador al momento; la tarea `MASS_REFUND`, con sus alertas. */
export async function refundDebtPaymentExcess(db: Db, provider: PaymentProvider, paymentId: number, originalIp: string, now: Date = new Date()): Promise<DebtRefundOutcome> {
  return (await requestRefund(db, provider, paymentId, originalIp, now)).outcome;
}

async function alertScope(db: Db, paymentId: number) {
  return db.entityDebtPayment.findUniqueOrThrow({ where: { id: paymentId }, select: { organizationId: true, paycometOrder: true, excessCents: true } });
}

async function flagRejected(db: Db, paymentId: number, code: string, now: Date): Promise<void> {
  const row = await alertScope(db, paymentId);
  await raiseAlert(db, { type: 'REFUND_REJECTED', severity: 'WARNING', dedupeKey: debtRefundRejectedKey(paymentId), organizationId: row.organizationId, targetType: TARGET_TYPE, targetId: String(paymentId), detail: { amountCents: row.excessCents, code, debtPayment: true } }, now);
}

async function flagUnknown(db: Db, paymentId: number, code: string, now: Date): Promise<void> {
  const row = await alertScope(db, paymentId);
  await raiseAlert(db, { type: 'REFUND_STUCK', severity: 'CRITICAL', dedupeKey: debtRefundStuckKey(paymentId), organizationId: row.organizationId, targetType: TARGET_TYPE, targetId: String(paymentId), detail: { amountCents: row.excessCents, code, unknown: true, debtPayment: true } }, now);
}

export interface DebtRefundRun {
  refunded: number;
  rejected: number;
  unknown: number;
  failed: number;
  waiting: number;
  hasMore: boolean;
  /** El primer fallo propio (no de PAYCOMET): la tarea lo relanza al final si nada avanzó, como con los cobros. */
  firstFailure?: unknown;
}

/**
 * Lo que sobra de los pagos de deuda aún sin devolver, por lotes: lo llama la tarea `MASS_REFUND`. Las rechazadas esperan su turno (10, 20, 40 y 80 min) y se apartan
 * tras `MAX_REFUND_ATTEMPTS` hasta que una persona cierre su alerta. Un fallo interno de un pago cuenta como intento suyo y no frena a los demás. La IP y el
 * proveedor solo se piden si hay algo que devolver.
 */
export async function refundPendingDebtPaymentExcesses(
  db: Db,
  deps: { provider: () => Promise<PaymentProvider>; originalIp: () => Promise<string> },
  options: { now: Date; batchSize: number; deadline: number }
): Promise<DebtRefundRun> {
  const { now, batchSize } = options;
  const run: DebtRefundRun = { refunded: 0, rejected: 0, unknown: 0, failed: 0, waiting: 0, hasMore: false };
  const rejections = await db.opsAlert.findMany({ where: { type: 'REFUND_REJECTED', status: 'OPEN', dedupeKey: { startsWith: REJECTED_PREFIX } }, select: { dedupeKey: true, targetId: true, occurrences: true, lastSeenAt: true } });
  const own = rejections.filter((alert) => alert.targetId !== null && alert.dedupeKey === debtRefundRejectedKey(Number(alert.targetId)));
  const live = new Set(
    own.length === 0 ? [] : (await db.entityDebtPayment.findMany({ where: { id: { in: own.map((alert) => Number(alert.targetId)) }, ...refundable }, select: { id: true } })).map((row) => row.id)
  );
  // Las que ya se devolvieron por otro camino (el aviso de PAYCOMET) o que un contracargo retiró: su alerta se cierra sola.
  for (const alert of own) if (!live.has(Number(alert.targetId))) await resolveAlert(db, alert.dedupeKey, now);
  const skip: number[] = [];
  for (const alert of own) {
    if (!live.has(Number(alert.targetId))) continue;
    const exhausted = alert.occurrences >= MAX_REFUND_ATTEMPTS;
    const waiting = alert.lastSeenAt.getTime() + retryDelayMs(Math.max(1, alert.occurrences), 10 * 60_000) > now.getTime();
    if (exhausted || waiting) skip.push(Number(alert.targetId));
    if (!exhausted && waiting) run.waiting += 1;
  }
  const due = await db.entityDebtPayment.findMany({
    where: { ...refundable, refundSendingAt: null, ...(skip.length > 0 ? { id: { notIn: skip } } : {}) },
    orderBy: { id: 'asc' },
    take: batchSize + 1,
    select: { id: true }
  });
  if (due.length === 0) return run;
  const provider = await deps.provider();
  const originalIp = await deps.originalIp();
  let started = 0;
  for (const { id } of due.slice(0, batchSize)) {
    if (Date.now() > options.deadline) break;
    started += 1;
    try {
      const result = await requestRefund(db, provider, id, originalIp, now);
      if (result.outcome === 'REFUNDED') {
        run.refunded += 1;
        await resolveAlert(db, debtRefundRejectedKey(id), now);
      } else if (result.outcome === 'UNKNOWN') {
        run.unknown += 1;
        await flagUnknown(db, id, result.code ?? 'UNKNOWN', now);
      } else if (result.outcome === 'REJECTED') {
        run.rejected += 1;
        await flagRejected(db, id, result.code ?? 'REJECTED', now);
      }
    } catch (error) {
      run.failed += 1;
      run.firstFailure ??= error;
      const code = error instanceof Error ? error.name : 'ERROR';
      // Si la reserva sigue puesta, el fallo pudo llegar con la petición ya hecha (o con PAYCOMET ya respondiendo): no se sabe si se devolvió, no se vuelve a
      // pedir y lo mira el Super-Admin, como una conexión cortada. Sin reserva, no llegó a pedirse: cuenta como un intento y se reintenta con su espera.
      const reserved = await db.entityDebtPayment.count({ where: { id, excessRefundedAt: null, refundSendingAt: { not: null } } }).catch(() => 1);
      // Que no se pueda ni anotar el fallo (base de datos caída) no debe cortar el resto del lote.
      await (reserved > 0 ? flagUnknown(db, id, code, now) : flagRejected(db, id, code, now)).catch(() => undefined);
    }
  }
  run.hasMore = due.length > started;
  return run;
}

/** Las devoluciones de pagos de deuda reservadas y sin respuesta, para que la tarea las avise como las de los cobros (`REFUND_STUCK`) y no cierre sus alertas. */
export async function reservedDebtRefunds(db: Db): Promise<{ key: string; id: number; organizationId: string; amountCents: number; reservedAt: Date | null }[]> {
  const rows = await db.entityDebtPayment.findMany({
    where: { OR: [{ ...refundable, refundSendingAt: { not: null } }, sentBeforeChargeback] },
    select: { id: true, organizationId: true, excessCents: true, refundSendingAt: true }
  });
  return rows.map((row) => ({ key: debtRefundStuckKey(row.id), id: row.id, organizationId: row.organizationId, amountCents: row.excessCents, reservedAt: row.refundSendingAt }));
}

/**
 * El Super-Admin ha mirado en PAYCOMET una devolución de un pago de deuda que se quedó sin respuesta: `refunded: true` la asienta como devuelta (sin más prueba que
 * esa persona); `false` libera la reserva y la tarea la vuelve a pedir. Si entretanto llegó un contracargo, `true` la asienta como pérdida de KORUM (salió dos
 * veces) y `false` solo libera la reserva: ya no se vuelve a pedir. Solo un Super-Admin verificado y con la alerta abierta; queda en la auditoría.
 */
export async function resolveStuckDebtRefund(db: Db, actor: VerifiedSuperadminActor, paymentId: number, refunded: boolean, now: Date = new Date()): Promise<void> {
  assertVerifiedSuperadmin(actor, 'payment.resolve_unknown_refund', now);
  await inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'payment.resolve_unknown_refund', now);
    const open = await tx.opsAlert.findFirst({ where: { dedupeKey: debtRefundStuckKey(paymentId), status: 'OPEN' }, select: { id: true } });
    if (!open) throw new DebtRefundNotAllowedError(paymentId, 'no tiene una alerta de devolución atascada abierta');
    const { count } = await tx.entityDebtPayment.updateMany({ where: { id: paymentId }, data: { updatedAt: now } });
    const payment = count === 1 ? await tx.entityDebtPayment.findUniqueOrThrow({ where: { id: paymentId }, select: { organizationId: true, status: true, excessCents: true, excessRefundedAt: true, excessCancelledAt: true, refundSendingAt: true } }) : null;
    const pending = payment !== null && payment.excessRefundedAt === null && payment.refundSendingAt !== null;
    const beforeChargeback = pending && payment.status === 'COMPLETED' && payment.excessCancelledAt === null;
    const afterChargeback = pending && payment.status === 'CHARGEBACK' && payment.excessCancelledAt !== null;
    if (!payment || (!beforeChargeback && !afterChargeback)) throw new DebtRefundNotAllowedError(paymentId, 'no tiene una devolución de resultado desconocido');
    if (refunded) await settleDebtPaymentRefundInTx(tx, paymentId, now);
    else {
      await tx.entityDebtPayment.update({ where: { id: paymentId }, data: { refundSendingAt: null } });
      if (afterChargeback) await chargebackRefundNotMadeInTx(tx, paymentId);
    }
    await tx.auditLog.create({ data: { actorType: 'USER', actorUserId: actor.userId, organizationId: payment.organizationId, action: 'payment.refund_resolved', targetType: TARGET_TYPE, targetId: String(paymentId), metadataJson: { refunded, debtPayment: true, afterChargeback } } });
    await resolveAlert(tx, debtRefundStuckKey(paymentId), now);
  });
}
