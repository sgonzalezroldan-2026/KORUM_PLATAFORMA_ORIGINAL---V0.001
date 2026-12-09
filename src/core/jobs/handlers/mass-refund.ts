import { getAccountBalance } from '@/core/finance/ledger-balances';
import { releaseInitiativeQuotas } from '@/core/finance/quota-reservation';
import { assertVerifiedSuperadmin, revalidateActor, type VerifiedSuperadminActor } from '@/core/security/verified-actor';
import { inTransaction, type Db } from '@/lib/db';
import { refundContribution, RefundNotAllowedError } from '@/services/payments/payment-reversals';
import { refundPendingDebtPaymentExcesses, reservedDebtRefunds } from '@/services/debts/debt-payment-refunds';
import { replayWaitingDebtChargebacks } from './debt-chargeback-replay';
import { bornDebtCharges } from '@/services/payouts/charge-settlement';
import { sweepSponsorMoney } from '@/services/sponsors/sponsor-sweeps';
import { approveCancelledVoucherRefunds, executePendingPartialRefunds } from '@/services/ticketing/voucher-cancel-refunds';
import { retryDelayMs } from '../job-schedule';
import { MAX_REFUND_ATTEMPTS, partialRejectedAlertKey } from '../refund-attempts';
import type { JobHandler } from '../job-types';
import { raiseAlert, resolveAlert, resolveAlertsNotIn } from '../ops-alerts';
import { recordStatusChange } from '@/services/audit/status-change-audit';

/**
 * `MASS_REFUND`: devuelve el 100 % de lo cobrado, al medio de pago original, en lotes idempotentes (QA-OPS01, QA-P02). Recoge:
 *   - todo `REFUND_PENDING` sin devolución en curso, también los cobros tardíos que llegaron a una campaña ya cerrada;
 *   - las donaciones y entradas `COMPLETED` de iniciativas en `REFUNDING` o `CANCELLED`.
 * Los patrocinios no se devuelven aquí (se reasignan, Regla 02 §5). Un resultado desconocido no se reintenta: lo resuelve una persona.
 *
 * Una devolución **rechazada por Paycomet** se reintenta con espera creciente en múltiplos del intervalo de la tarea (10, 20, 40 y 80 min entre los 5
 * intentos, unas 2,5 horas en total; como la tarea corre cada 10 min con unos segundos de variación, una espera puede alargarse hasta el siguiente
 * hueco, nunca acortarse). Cada fallo cuenta en su alerta y con `MAX_REFUND_ATTEMPTS` se deja en la consola sin volver a intentarlo hasta que una persona
 * la reactive (`reactivateRejectedRefund`). Un fallo interno de una aportación concreta también cuenta como intento suyo (así una sola aportación
 * rota se aparta tras 5 y no hace fallar la tarea para siempre); la tarea solo falla si **ninguna** avanzó, que apunta a un problema general
 * (base de datos caída). Los fallos de configuración (IP del servidor) ocurren antes de empezar y no gastan intentos de nadie. Al quedar una iniciativa `REFUNDING` sin nada pendiente, pasa a `REFUNDED` y libera sus cupos.
 *
 * Desde el Sprint 5.14c, primero aprueba las devoluciones de las ventas de vales canceladas antes de liquidarse (decisión 69): las completas las envía este
 * mismo lote; las de lo no gastado (parciales) se envían al final (`executePendingPartialRefunds`). Una parcial reservada hace más de 2 horas también avisa.
 *
 * Desde el Sprint 5.20c2, también devuelve lo que sobró de un pago de deuda que la entidad hizo desde su panel (`refundPendingDebtPaymentExcesses`), con sus
 * propias alertas (objetivo `EntityDebtPayment`) y la misma espera entre intentos.
 */

/** La espera entre intentos de una devolución parte del intervalo de la tarea (10 min): una menor se cumpliría siempre y no esperaría nada. */
export const REFUND_RETRY_BASE_MS = 10 * 60_000;
/** Una devolución reservada hace más de esto sin resolverse se avisa: una caída entre la reserva y la llamada la deja así para siempre. */
export const STUCK_REFUND_AFTER_MS = 2 * 3_600_000;
/** Pasado este tiempo de ejecución no se empiezan más devoluciones: la función de Vercel tiene un límite y cortar una a medias deja la reserva puesta. */
export const REFUND_TIME_BUDGET_MS = 240_000;
const FETCH_FACTOR = 4;
const REFUNDABLE_TYPES = ['DONATION', 'TICKET'] as const;
/** Un patrocinio cobrado tarde (campaña ya cerrada) queda `REFUND_PENDING` y se devuelve aquí; los de una campaña fallida se reasignan, no se devuelven. */
const PENDING_REFUND_TYPES = [...REFUNDABLE_TYPES, 'SPONSORSHIP'] as const;
const rejectedKey = (contributionId: number) => `REFUND_REJECTED:${contributionId}`;

async function loadCandidates(db: Db, limit: number, excludedIds: number[]): Promise<number[]> {
  const exclude = excludedIds.length > 0 ? { id: { notIn: excludedIds } } : {};
  const pending = await db.contribution.findMany({
    where: { ...exclude, status: 'REFUND_PENDING', refundSendingAt: null, type: { in: [...PENDING_REFUND_TYPES] }, paycometOrder: { not: null } },
    orderBy: { id: 'asc' },
    take: limit,
    select: { id: true }
  });
  const room = limit - pending.length;
  if (room <= 0) return pending.map((row) => row.id);
  const approvable = await db.contribution.findMany({
    where: { ...exclude, status: 'COMPLETED', type: { in: [...REFUNDABLE_TYPES] }, initiative: { status: { in: ['REFUNDING', 'CANCELLED'] } } },
    orderBy: { id: 'asc' },
    take: room,
    select: { id: true }
  });
  return [...pending, ...approvable].map((row) => row.id);
}

async function flagStuckReservations(db: Db, now: Date): Promise<number> {
  const reserved = await db.contribution.findMany({
    where: { status: 'REFUND_PENDING', refundSendingAt: { not: null } },
    select: { id: true, organizationId: true, initiativeId: true, totalChargedCents: true, refundSendingAt: true }
  });
  // Las devoluciones de lo no gastado de unos vales (Sprint 5.14c) se reservan igual y también pueden quedarse a medias.
  const partial = await db.partialRefund.findMany({ where: { status: { in: ['PENDING', 'ON_HOLD'] }, sendingAt: { not: null } }, select: { contributionId: true, organizationId: true, initiativeId: true, amountCents: true, sendingAt: true } });
  // Y la de lo que sobró de un pago de deuda (Sprint 5.20c2).
  const debtRefunds = await reservedDebtRefunds(db);
  const rows = [
    ...reserved.map((row) => ({ key: `REFUND_STUCK:${row.id}`, id: row.id, organizationId: row.organizationId, initiativeId: row.initiativeId, amountCents: row.totalChargedCents, reservedAt: row.refundSendingAt, partial: false })),
    ...partial.map((row) => ({ key: `REFUND_STUCK:partial:${row.contributionId}`, id: row.contributionId, organizationId: row.organizationId, initiativeId: row.initiativeId, amountCents: row.amountCents, reservedAt: row.sendingAt, partial: true })),
    ...debtRefunds.map((row) => ({ ...row, initiativeId: null, partial: false, debtPayment: true }))
  ];
  const limit = now.getTime() - STUCK_REFUND_AFTER_MS;
  const stuck = rows.filter((row) => row.reservedAt !== null && row.reservedAt.getTime() < limit);
  for (const row of stuck) {
    const debtPayment = 'debtPayment' in row;
    await raiseAlert(db, { type: 'REFUND_STUCK', severity: 'CRITICAL', dedupeKey: row.key, organizationId: row.organizationId, targetType: debtPayment ? 'EntityDebtPayment' : 'Contribution', targetId: String(row.id), detail: { initiativeId: row.initiativeId, amountCents: row.amountCents, reservedAt: row.reservedAt?.toISOString() ?? null, ...(row.partial ? { partial: true } : {}), ...(debtPayment ? { debtPayment: true } : {}) } }, now);
  }
  // Las alertas de las que ya se resolvieron (la reserva se liberó o se devolvió) se cierran solas.
  await resolveAlertsNotIn(db, 'REFUND_STUCK', rows.map((row) => row.key), now);
  return stuck.length;
}

/** Cierra las alertas de rechazo de devoluciones que ya no están pendientes: se hicieron por otra vía (el panel de Paycomet, su notificación). */
async function closeSettledRejections(db: Db, now: Date): Promise<void> {
  // Solo las de aportaciones: las de un pago de deuda (`EntityDebtPayment`) las cierra su propia tarea.
  const open = await db.opsAlert.findMany({ where: { type: 'REFUND_REJECTED', status: 'OPEN', targetType: 'Contribution' }, select: { targetId: true }, take: 1_000 });
  const ids = open.flatMap((alert) => (alert.targetId ? [Number(alert.targetId)] : []));
  if (ids.length === 0) return;
  // «Sigue pendiente» incluye `COMPLETED`: una aportación cuyo reembolso ni siquiera llegó a aprobarse (fallo interno) sigue por devolver, y cerrar
  // su alerta borraría el recuento de intentos y la volvería a intentar sin fin.
  const stillPending = new Set((await db.contribution.findMany({ where: { id: { in: ids }, status: { in: ['REFUND_PENDING', 'COMPLETED'] } }, select: { id: true } })).map((row) => row.id));
  for (const id of ids) if (!stillPending.has(id)) await resolveAlert(db, rejectedKey(id), now);
}

/** Cierra las iniciativas `REFUNDING` sin nada que devolver: `REFUNDED` y cupos de vuelta. Si en su hucha queda dinero (patrocinio, Auto-Impulso), avisa. */
async function closeFinishedRefunds(db: Db, limit: number, now: Date): Promise<number> {
  const nothingToRefund = { none: { OR: [{ status: 'REFUND_PENDING' as const }, { status: 'COMPLETED' as const, type: { in: [...REFUNDABLE_TYPES] } }] } };
  const finished = await db.initiative.findMany({ where: { status: 'REFUNDING', contributions: nothingToRefund }, take: limit, select: { id: true } });
  let closed = 0;
  for (const { id } of finished) {
    const done = await inTransaction(db, async (tx) => {
      await tx.initiative.updateMany({ where: { id }, data: { ticketsHeld: { increment: 0 } } });
      const { count } = await tx.initiative.updateMany({ where: { id, status: 'REFUNDING', contributions: nothingToRefund }, data: { status: 'REFUNDED' } });
      if (count !== 1) return false;
      await releaseInitiativeQuotas(tx, id);
      const initiative = await tx.initiative.findUniqueOrThrow({ where: { id }, select: { organizationId: true } });
      await recordStatusChange(tx, { initiativeId: id, organizationId: initiative.organizationId, from: 'REFUNDING', to: 'REFUNDED', reason: 'ALL_REFUNDED' });
      await tx.auditLog.create({ data: { actorType: 'SYSTEM', organizationId: initiative.organizationId, action: 'initiative.refunded', targetType: 'Initiative', targetId: String(id), metadataJson: {} } });
      // Un patrocinio o un Auto-Impulso no se devuelven con esta tarea y siguen en la hucha: que nadie lo pierda de vista. Se avisa en la misma
      // transacción que el cierre, para que no pueda quedar cerrada sin el aviso.
      const { balanceCents } = await getAccountBalance(tx, 'INITIATIVE_ESCROW', { initiativeId: id });
      if (balanceCents > 0) {
        await raiseAlert(tx, { type: 'ESCROW_LEFTOVER', severity: 'CRITICAL', dedupeKey: `ESCROW_LEFTOVER:${id}`, organizationId: initiative.organizationId, targetType: 'Initiative', targetId: String(id), detail: { balanceCents } }, now);
      }
      return true;
    });
    if (done) closed += 1;
  }
  return closed;
}

export const massRefundHandler: JobHandler = async ({ db, now, batchSize, deps, deadline: callDeadline }) => {
  const vouchers = await approveCancelledVoucherRefunds(db, { now, batchSize, hmacSecret: deps.hmacSecret(), deadline: callDeadline });
  // Las agotadas y las que esperan su turno tras un rechazo se apartan **antes de leer** (Sprint 5.20a3, N47): si se apartaran después, muchas devoluciones antiguas
  // esperando su reintento llenarían la lectura y las de otras iniciativas, que sí toca devolver, se quedarían atrás. Solo las de devoluciones enteras: la de una
  // parcial lleva su propia clave y no aparta la devolución entera del mismo cobro (el resto de un cobro de Mi Hucha).
  const rejections = await db.opsAlert.findMany({ where: { type: 'REFUND_REJECTED', status: 'OPEN' }, select: { dedupeKey: true, targetId: true, occurrences: true, lastSeenAt: true } });
  const ownAlerts = rejections.filter((alert) => alert.targetId !== null && alert.dedupeKey === rejectedKey(Number(alert.targetId)));
  // Solo las que aún están por devolver: una alerta de un cobro que ya se devolvió por otro camino (la cierra `closeSettledRejections`) no aparta nada ni se
  // cuenta como «esperando».
  const live = new Set(
    ownAlerts.length === 0
      ? []
      : (await db.contribution.findMany({ where: { id: { in: ownAlerts.map((alert) => Number(alert.targetId)) }, status: { in: ['REFUND_PENDING', 'COMPLETED'] } }, select: { id: true } })).map((row) => row.id)
  );
  const ownRejections = ownAlerts.filter((alert) => live.has(Number(alert.targetId)));
  const exhaustedIds = ownRejections.filter((alert) => alert.occurrences >= MAX_REFUND_ATTEMPTS).map((alert) => Number(alert.targetId));
  const waitingIds = ownRejections
    .filter((alert) => alert.occurrences < MAX_REFUND_ATTEMPTS && alert.lastSeenAt.getTime() + retryDelayMs(Math.max(1, alert.occurrences), REFUND_RETRY_BASE_MS) > now.getTime())
    .map((alert) => Number(alert.targetId));
  const due = await loadCandidates(db, batchSize * FETCH_FACTOR, [...exhaustedIds, ...waitingIds]);
  const batch = due.slice(0, batchSize);

  const counts = { refunded: 0, rejected: 0, unknown: 0, inProgress: 0, notAllowed: 0, waiting: waitingIds.length, failed: 0 };
  const failures: unknown[] = [];
  const deadline = callDeadline ?? Date.now() + REFUND_TIME_BUDGET_MS;
  let started = 0;
  if (batch.length > 0) {
    // Antes de empezar: sin la IP del servidor (sandbox o live sin configurar) la tarea falla entera y no gasta intentos de ninguna devolución.
    const originalIp = await deps.refundOriginalIp();
    const provider = await deps.paymentProvider();
    for (const id of batch) {
      if (Date.now() > deadline) break;
      started += 1;
      try {
        const result = await refundContribution(db, provider, id, originalIp, now);
        if (result.outcome === 'REFUNDED' || result.outcome === 'ALREADY_REFUNDED') {
          counts.refunded += 1;
          await resolveAlert(db, rejectedKey(id), now);
        } else if (result.outcome === 'IN_PROGRESS') counts.inProgress += 1;
        else if (result.outcome === 'UNKNOWN') {
          counts.unknown += 1;
          await flagUnknown(db, id, result.code ?? 'UNKNOWN', now);
        } else {
          counts.rejected += 1;
          await flagRejected(db, id, result.code ?? 'REJECTED', now);
        }
      } catch (error) {
        // Solo un rechazo definitivo (o una aportación que no se puede devolver) cuenta como intento. Un fallo propio se relanza al final.
        if (error instanceof RefundNotAllowedError) counts.notAllowed += 1;
        else {
          counts.failed += 1;
          failures.push(error);
        }
        // Que no se pueda ni anotar el fallo (base de datos caída) no debe cortar el resto del lote.
        await flagRejected(db, id, error instanceof Error ? error.name : 'ERROR', now).catch(() => undefined);
      }
    }
  }
  // Las parciales rechazadas esperan y se agotan como las completas: las que aún esperan o ya se agotaron no ocupan el lote.
  const partialAlerts = await db.opsAlert.findMany({ where: { type: 'REFUND_REJECTED', status: 'OPEN', dedupeKey: { startsWith: partialRejectedAlertKey(0).slice(0, -1) } }, select: { targetId: true, occurrences: true, lastSeenAt: true } });
  const partialSkip = new Set(
    partialAlerts.filter((alert) => alert.occurrences >= MAX_REFUND_ATTEMPTS || alert.lastSeenAt.getTime() + retryDelayMs(Math.max(1, alert.occurrences), REFUND_RETRY_BASE_MS) > now.getTime()).flatMap((alert) => (alert.targetId ? [Number(alert.targetId)] : []))
  );
  const partial = (await db.partialRefund.count({ where: { status: 'PENDING', sendingAt: null } })) > 0 && Date.now() <= deadline
    ? await executePendingPartialRefunds(db, await deps.paymentProvider(), await deps.refundOriginalIp(), { now, batchSize, deadline, skip: partialSkip })
    : { refunded: 0, failed: 0 };
  // Lo que sobró de los pagos de deuda (Sprint 5.20c2): mismo presupuesto de tiempo, y antes de avisar de las reservas atascadas.
  const debtRefunds = Date.now() <= deadline
    ? await refundPendingDebtPaymentExcesses(db, { provider: deps.paymentProvider, originalIp: deps.refundOriginalIp }, { now, batchSize, deadline })
    : { refunded: 0, rejected: 0, unknown: 0, failed: 0, waiting: 0, hasMore: true };
  // El contracargo de un pago de deuda que esperaba la devolución de lo que sobró, ya asentada (Sprint 5.20c3c, N67): se vuelve a procesar solo.
  if (debtRefunds.refunded > 0) await replayWaitingDebtChargebacks(db, now);
  const stuck = await flagStuckReservations(db, now);
  await closeSettledRejections(db, now);
  // Antes de cerrar las devueltas: el patrocinio de comercios aprobados no se devuelve, se reasigna (Sprint 4.2d) y así su hucha queda vacía.
  const sponsors = await sweepSponsorMoney(db, now, batchSize);
  const closed = await closeFinishedRefunds(db, batchSize, now);
  // Un evento o una venta de vales que se queda sin dinero, ya sin nada por devolver: lo que la entidad paga por las devoluciones que provocó nace como deuda
  // suya, con su factura (Sprint 5.20b2, decisión 179). Las que se liquidan lo descuentan al aprobar su liquidación.
  const debtCharges = await bornDebtCharges(db, now, batchSize);
  // Si alguna avanzó, el fallo de otra es cosa suya (ya cuenta como intento de esa aportación). Si ninguna avanzó, apunta a algo general: la tarea falla y se reintenta.
  const progressed = counts.refunded + counts.rejected + counts.unknown + counts.inProgress + counts.notAllowed + debtRefunds.refunded + debtRefunds.rejected + debtRefunds.unknown;
  const firstFailure = failures[0] ?? ('firstFailure' in debtRefunds ? debtRefunds.firstFailure : undefined);
  if (firstFailure !== undefined && progressed === 0) throw firstFailure;
  return {
    processed: started + partial.refunded + debtRefunds.refunded,
    hasMore: vouchers.hasMore || debtRefunds.hasMore || due.length > started || due.length >= batchSize * FETCH_FACTOR,
    detail: { ...counts, stuck, closed, sponsorsPlaced: sponsors.placed, sponsorsPooled: sponsors.pooled, voucherRefundsApproved: vouchers.approved, partialRefunded: partial.refunded, partialRejected: partial.failed, debtCharges, debtPaymentRefunded: debtRefunds.refunded, debtPaymentRefundRejected: debtRefunds.rejected + debtRefunds.failed, debtPaymentRefundUnknown: debtRefunds.unknown }
  };
};

/**
 * Vuelve a dar a una devolución agotada sus intentos (lo decide una persona, p. ej. tras arreglar algo con Paycomet). Queda en la auditoría.
 * Solo un Super-Admin verificado puede hacerlo (`VerifiedSuperadminActor`, emitido por la capa de sesión).
 */
export async function reactivateRejectedRefund(db: Db, actor: VerifiedSuperadminActor, contributionId: number, now: Date = new Date()): Promise<boolean> {
  assertVerifiedSuperadmin(actor, 'payment.reactivate_refund', now);
  return inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'payment.reactivate_refund', now);
    const contribution = await tx.contribution.findUniqueOrThrow({ where: { id: contributionId }, select: { organizationId: true } });
    // También la de lo no gastado de unos vales (Sprint 5.14c), que lleva su propia alerta.
    const { count } = await tx.opsAlert.updateMany({ where: { dedupeKey: { in: [rejectedKey(contributionId), partialRejectedAlertKey(contributionId)] }, status: 'OPEN' }, data: { occurrences: 0, lastSeenAt: new Date(now.getTime() - 24 * 3_600_000) } });
    if (count === 0) return false;
    await tx.auditLog.create({ data: { actorType: 'USER', actorUserId: actor.userId, organizationId: contribution.organizationId, action: 'payment.refund_reactivated', targetType: 'Contribution', targetId: String(contributionId), metadataJson: {} } });
    return true;
  });
}

async function contributionScope(db: Db, id: number) {
  return db.contribution.findUniqueOrThrow({ where: { id }, select: { organizationId: true, initiativeId: true, totalChargedCents: true } });
}

async function flagRejected(db: Db, id: number, code: string, now: Date): Promise<void> {
  const row = await contributionScope(db, id);
  await raiseAlert(db, { type: 'REFUND_REJECTED', severity: 'WARNING', dedupeKey: rejectedKey(id), organizationId: row.organizationId, targetType: 'Contribution', targetId: String(id), detail: { initiativeId: row.initiativeId, amountCents: row.totalChargedCents, code } }, now);
}

async function flagUnknown(db: Db, id: number, code: string, now: Date): Promise<void> {
  const row = await contributionScope(db, id);
  await raiseAlert(db, { type: 'REFUND_STUCK', severity: 'CRITICAL', dedupeKey: `REFUND_STUCK:${id}`, organizationId: row.organizationId, targetType: 'Contribution', targetId: String(id), detail: { initiativeId: row.initiativeId, amountCents: row.totalChargedCents, code, unknown: true } }, now);
}
