import { autoDeliveryChargeRange, autoDeliveryDueAt, autoDeliveryIsDue } from '@/core/payouts/auto-delivery-rules';
import { ActivityFundError, allocateFundDebt, planFundPayout, type ActivityFundRejection, type FundPlan } from '@/core/sponsors/activity-fund-rules';
import { inTransaction, type Db } from '@/lib/db';
import { reportError } from '@/lib/error-reporting';
import { fundDebtCollection, lockOutstandingDebts } from '@/services/debts/entity-debts';
import { approveAutoFundInTx, approveSignedFundInTx, fundSignedApprovalReady } from '@/services/payments/activity-fund-approval';
import { executeFundPayout, type FundExecutionStatus } from '@/services/payments/activity-fund-payout.service';
import type { PaymentProvider } from '@/services/payments/payment-provider';
import { runAutoDeliveryQueue, type AutoDeliveryDeps, type AutoDeliveryRun } from '@/services/payouts/auto-delivery-run';
import { cancelPendingFundPayout, fundBalancesOf } from './activity-fund.service';
import { lockInitiativesInOrder } from './sponsor-money';

/**
 * Entrega automática del Fondo de actividades (Sprint 5.19a2, decisiones 36 y 148; Regla 02 §4; QA-PAY22).
 *
 * Cinco días antes de que venza la ventana de 90 días de PAYCOMET del cobro más antiguo que aún se puede repartir, la plataforma entrega **todo lo
 * disponible** del Fondo, de una vez, a la cuenta verificada de la entidad. Sin firmas, sin el destino escrito y sin que nadie la pida, y nada de eso se
 * pide después: la liquidación nace marcada como «entrega automática» (`ActivityFundPayout.autoDeliveredAt`).
 *
 * - **Todo o nada, en una sola transacción**, con el mismo orden de bloqueos que la aprobación firmada (campañas de los cobros, entidad, liquidación): se
 *   vuelve a leer el Fondo, se comprueba que le toca, se crea la liquidación con el plan de hoy y se aprueba por el mismo camino que una firmada
 *   (`activity-fund-approval.ts`). Si algo la impide, no cambia nada, se abre una alerta crítica y la tarea lo reintenta al día siguiente.
 * - **La liquidación que esperaba firmas se anula** (`AUTO_DELIVERY`) en esa misma transacción: su importe, su destino escrito y sus repartos no se
 *   pueden cambiar una vez creada, así que no se puede convertir en una entrega de todo lo disponible. Queda en el historial, con su destino, como
 *   sustituida por la entrega automática.
 * - **Lo firmado manda:** con esa liquidación bloqueada (una firma que se esté registrando termina antes y aquí ya se ve), si tiene todas las firmas que
 *   exige la entidad y son válidas, se aprueba **con ellas, en esta misma transacción**, y sale como firmada; una segunda pasada entrega después lo que no
 *   cubría, si lo hay. Solo si el Fondo ya no tiene lo que se firmó (un contracargo) o algún cobro suyo pasó sus 90 días, se anula y sigue la automática.
 * - **Lo que ya no se puede repartir** (un cobro fuera de su ventana o deshecho) no entra y no adelanta la entrega de lo demás: lo sigue viendo la consola
 *   con su alerta `ACTIVITY_FUND_WINDOW`.
 * - **La deuda con KORUM se descuenta primero** (Sprint 5.20c2b, decisiones 205 y 207), con los mismos umbrales que una liquidación de campaña y dentro de
 *   lo que nace: el importe, lo descontado y su reparto por cobros, del más antiguo al más nuevo. Si se lo lleva todo, la plataforma la cierra sin enviar
 *   nada. Con la entidad suspendida solo por una deuda vencida, se descuenta todo lo que quepa y sale solo si eso levanta la suspensión.
 */

export type FundAutoDelivery =
  /** No le toca: no hay nada disponible, o su cobro más antiguo no ha llegado al día 85. */
  | { status: 'NOT_DUE' }
  /** Le toca y algo la impide: no ha salido nada. */
  | { status: 'BLOCKED'; reason: ActivityFundRejection; dueAt: Date }
  /** Aprobada; el envío a PAYCOMET terminó (`EXECUTED`) o lo reanuda la tarea diaria. `automatic: false` si tenía sus firmas completas y salió como firmada. */
  | { status: FundExecutionStatus; payoutId: number; replacedPayoutId: number | null; automatic: boolean };

class FundAutoDeliveryBlockedError extends Error {
  constructor(
    readonly reason: ActivityFundRejection,
    readonly dueAt: Date
  ) {
    super(`La entrega automática del Fondo no puede salir: ${reason}.`);
  }
}

/** El Fondo cambió entre la lectura y el bloqueo (entró el dinero de un comercio de otra campaña): se repite con las filas correctas bloqueadas. */
class FundMovedError extends Error {}

/** Las alertas de las campañas comparten tipo y llevan otro prefijo: cada tarea abre y cierra solo las suyas. */
export const FUND_ALERT_PREFIX = 'AUTO_DELIVERY_BLOCKED:fund:';

const dueAtOf = (plan: FundPlan): Date | null => autoDeliveryDueAt(plan.splits.map((split) => ({ chargedAt: split.chargedAt, availableCents: split.amountCents })));

/** Campañas de unos cobros: las filas que bloquean los contracargos y el paso de la bolsa al Fondo. */
async function originsOf(db: Db, contributionIds: readonly number[]): Promise<number[]> {
  if (contributionIds.length === 0) return [];
  const rows = await db.contribution.findMany({ where: { id: { in: [...contributionIds] } }, select: { initiativeId: true } });
  return [...new Set(rows.map((row) => row.initiativeId))];
}

type Approved = { payoutId: number; replacedPayoutId: number | null; automatic: boolean };

/**
 * Lo firmado manda: si la liquidación que esperaba ya tiene todas sus firmas válidas, se aprueba con ellas. `false` si no las tiene, o si ya no se puede
 * aprobar tal como se firmó porque el Fondo cambió o un cobro suyo venció (la aprobación lo comprueba antes de escribir nada): entonces sus firmas no valen
 * para lo que hay y sigue la entrega automática. Cualquier otro motivo es un bloqueo de verdad y se propaga.
 */
async function approveWithItsSignatures(tx: Db, payoutId: number, deps: AutoDeliveryDeps, now: Date): Promise<boolean> {
  if (!(await fundSignedApprovalReady(tx, payoutId, deps.secret))) return false;
  try {
    return (await approveSignedFundInTx(tx, payoutId, deps.secret, now)).approved;
  } catch (error) {
    if (error instanceof ActivityFundError && (error.reason === 'FUND_CHANGED' || error.reason === 'WINDOW_EXPIRED' || error.reason === 'DEBT_CHANGED')) return false;
    throw error;
  }
}

async function approveInOneTransaction(db: Db, organizationId: string, deps: AutoDeliveryDeps, now: Date): Promise<Approved | null> {
  // Las campañas que hay que bloquear: las de los cobros con dinero en el Fondo y las de los repartos de la liquidación que espera firmas.
  const waiting = await db.activityFundSplit.findMany({ where: { payout: { organizationId, status: 'PENDING_DOUBLE_CHECK' } }, select: { contributionId: true } });
  const origins = await originsOf(db, [...(await fundBalancesOf(db, organizationId)).map((entry) => entry.contributionId), ...waiting.map((split) => split.contributionId)]);
  return inTransaction(db, async (tx) => {
    await lockInitiativesInOrder(tx, origins, now);
    // El mismo orden que una liquidación de campaña: campañas, deudas, entidad.
    await lockOutstandingDebts(tx, organizationId, now);
    await tx.organization.update({ where: { id: organizationId }, data: { updatedAt: now } });
    const plan = planFundPayout(await fundBalancesOf(tx, organizationId), now);
    const dueAt = dueAtOf(plan);
    if (plan.amountCents <= 0 || !autoDeliveryIsDue(dueAt, now)) return null;
    // Y la de la liquidación que espera firmas, frente a una firma: quien firma bloquea esa misma fila (`lockTarget`).
    const found = await tx.activityFundPayout.findFirst({ where: { organizationId, status: 'PENDING_DOUBLE_CHECK' }, select: { id: true } });
    const pending = found ? await tx.activityFundPayout.update({ where: { id: found.id }, data: { amountCents: { increment: 0 } }, select: { id: true, splits: { select: { contributionId: true } } } }) : null;
    const involved = await originsOf(tx, [...plan.splits.map((split) => split.contributionId), ...(pending?.splits.map((split) => split.contributionId) ?? [])]);
    if (involved.some((id) => !origins.includes(id))) throw new FundMovedError();

    try {
      if (pending) {
        if (await approveWithItsSignatures(tx, pending.id, deps, now)) return { payoutId: pending.id, replacedPayoutId: null, automatic: false };
        await cancelPendingFundPayout(tx, pending.id, 'AUTO_DELIVERY', now);
      }
      // Lo que se descuenta de la deuda, con las deudas ya bloqueadas: la aprobación lo vuelve a calcular y tiene que dar lo mismo.
      const debt = await fundDebtCollection(tx, organizationId, plan.amountCents, now);
      const splits = allocateFundDebt(plan.splits, debt.collectedCents);
      const created = await tx.activityFundPayout.create({
        data: {
          organizationId,
          amountCents: plan.amountCents,
          debtCollectedCents: debt.collectedCents,
          closedByDebtAt: debt.collectedCents === plan.amountCents ? now : null,
          // Sin destino escrito ni quién la pidió: es lo que la distingue, y la base de datos no admite una mezcla.
          purpose: null,
          requestedById: null,
          autoDeliveredAt: now,
          createdAt: now,
          splits: { create: splits.map((split) => ({ sponsorId: split.sponsorId, contributionId: split.contributionId, amountCents: split.amountCents, debtCents: split.debtCents, createdAt: now })) }
        },
        select: { id: true }
      });
      if (pending) await tx.auditLog.create({ data: { actorType: 'SYSTEM', organizationId, action: 'activity_fund.payout_cancelled', targetType: 'ActivityFundPayout', targetId: String(pending.id), metadataJson: { reason: 'AUTO_DELIVERY', replacedByPayoutId: created.id } } });
      const { approved } = await approveAutoFundInTx(tx, created.id, now, pending?.id ?? null);
      if (!approved) throw new ActivityFundError('WRONG_STATUS');
      return { payoutId: created.id, replacedPayoutId: pending?.id ?? null, automatic: true };
    } catch (error) {
      // Lanzar deshace la transacción entera: la liquidación que esperaba firmas queda como estaba, con sus enlaces.
      if (error instanceof ActivityFundError) throw new FundAutoDeliveryBlockedError(error.reason, dueAt);
      throw error;
    }
  });
}

/** La transacción de arriba, repetida (hasta tres veces) si el Fondo se movió entre la lectura y el bloqueo. */
async function approveWithMoveRetry(db: Db, organizationId: string, deps: AutoDeliveryDeps, now: Date): Promise<Approved | null> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await approveInOneTransaction(db, organizationId, deps, now);
    } catch (error) {
      if (!(error instanceof FundMovedError) || attempt >= 2) throw error;
    }
  }
}

/** Envía una liquidación ya aprobada. Si no termina (suspendida en ese instante, un fallo de PAYCOMET o de la base), queda aprobada y lo reanuda la tarea diaria. */
async function sendApproved(db: Db, provider: PaymentProvider, payoutId: number, now: Date, stopAt?: number): Promise<FundExecutionStatus> {
  try {
    return (await executeFundPayout(db, provider, payoutId, now, stopAt)).status;
  } catch (error) {
    if (!(error instanceof ActivityFundError)) reportError(error, { stage: 'activity-fund-auto-delivery-send', payoutId });
    return 'FAILED';
  }
}

/**
 * Entrega automática del Fondo de **una** entidad, si le toca. Aprueba en una transacción y después envía los repartos a PAYCOMET como en una liquidación
 * firmada (un envío sin terminar no es un bloqueo: lo reanuda `resumeFundPayouts`). Si la que esperaba firmas salió como firmada, una segunda pasada entrega
 * lo que no cubría.
 */
export async function deliverFundAutomatically(db: Db, provider: PaymentProvider, organizationId: string, deps: AutoDeliveryDeps, now: Date = new Date(), stopAt?: number): Promise<FundAutoDelivery> {
  let last: FundAutoDelivery = { status: 'NOT_DUE' };
  for (let pass = 0; pass < 2; pass += 1) {
    let approved: Approved | null;
    try {
      approved = await approveWithMoveRetry(db, organizationId, deps, now);
    } catch (error) {
      if (error instanceof FundAutoDeliveryBlockedError) return { status: 'BLOCKED', reason: error.reason, dueAt: error.dueAt };
      throw error;
    }
    if (!approved) break;
    last = { status: await sendApproved(db, provider, approved.payoutId, now, stopAt), ...approved };
    // Sin tiempo no se empieza la segunda vuelta: lo que la firmada no cubría sale en la pasada siguiente.
    if (approved.automatic || (stopAt !== undefined && Date.now() > stopAt)) break;
  }
  return last;
}

/**
 * Las entidades a cuyo Fondo puede tocarle hoy, en una sola consulta: las que tienen apuntes en el Fondo de un comercio cuyo cobro está entre su día 85 y
 * su día 90. Un cobro de más de 90 días ya no se puede repartir (`planFundPayout` lo deja fuera), así que no hace que toque nada: sin ese límite la lista
 * crecería cada año con todas las entidades que alguna vez tuvieron Fondo (auditoría financiera del sprint).
 */
export async function fundAutoDeliveryCandidates(db: Db, now: Date): Promise<string[]> {
  const rows = await db.escrowLedgerEntry.groupBy({
    by: ['organizationId'],
    where: { account: 'ORG_ACTIVITY_FUND', organizationId: { not: null }, sponsor: { contribution: { status: 'COMPLETED', createdAt: autoDeliveryChargeRange(now) } } },
    orderBy: { organizationId: 'asc' }
  });
  return rows.flatMap((row) => (row.organizationId === null ? [] : [row.organizationId]));
}

/**
 * Tarea diaria (`CREDIT_POOL_EXPIRY`): todos los Fondos con algo disponible cuyo cobro más antiguo ha llegado a su día 85. El orden, el tiempo tasado y las
 * alertas, en `runAutoDeliveryQueue`.
 */
export async function runFundAutoDeliveries(db: Db, provider: () => Promise<PaymentProvider>, deps: AutoDeliveryDeps, now: Date, options: { stopAt?: number } = {}): Promise<AutoDeliveryRun> {
  const candidates = await fundAutoDeliveryCandidates(db, now);
  // Filtro barato, sin bloquear nada: la comprobación de verdad se repite dentro de la transacción. También tiene el tiempo tasado: las que no dé tiempo a
  // mirar pasan sin filtrar y la pasada las deja para la siguiente, sin cerrar ninguna alerta.
  const due: Array<{ organizationId: string; dueAt: Date | null }> = [];
  for (const organizationId of candidates) {
    if (options.stopAt !== undefined && Date.now() > options.stopAt) {
      due.push({ organizationId, dueAt: null });
      continue;
    }
    const plan = planFundPayout(await fundBalancesOf(db, organizationId), now);
    const dueAt = dueAtOf(plan);
    if (plan.amountCents > 0 && autoDeliveryIsDue(dueAt, now)) due.push({ organizationId, dueAt });
  }
  return runAutoDeliveryQueue(db, now, {
    items: due,
    alertPrefix: FUND_ALERT_PREFIX,
    idOf: (fund) => fund.organizationId,
    organizationIdOf: (fund) => fund.organizationId,
    dueOf: (fund) => fund.dueAt,
    targetType: 'Organization',
    stage: 'activity-fund-auto-delivery',
    provider,
    deliver: (paymentProvider, fund) => deliverFundAutomatically(db, paymentProvider, fund.organizationId, deps, now, options.stopAt),
    stopAt: options.stopAt
  });
}
