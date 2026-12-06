import { findFundBlockingSuspension } from '@/repositories/entity-standing';
import { notifySigners } from '@/core/jobs/notify';
import { FULLY_SIGNED_WHERE } from '@/core/payouts/campaign-payout-rules';
import { ActivityFundError, fundPayoutIdSchema, withinSplitWindow } from '@/core/sponsors/activity-fund-rules';
import { inTransaction, type Db } from '@/lib/db';
import { reportError } from '@/lib/error-reporting';
import type { KorumPrismaClient } from '@/lib/prisma';
import type { SessionActor } from '@/repositories/tenant-guard';
import { authorizeFundAction, cancelStaleFundPayout, closeFundPayoutByDebt, isStaleFundRejection, parseFundPayload, reserveFundAttempt } from '@/services/sponsors/activity-fund.service';
import { approveSignedFundInTx, FundSignaturesRejectedError } from './activity-fund-approval';
import { recordFundSplitDone } from './activity-fund-splits';
import { PaymentProviderError, type PaymentProvider } from './payment-provider';

/**
 * Liquidación del Fondo de actividades (Sprint 4.2f) a la cuenta de la entidad, con doble firma, como una liquidación de campaña (skill de pagos §8):
 * se aprueba en una transacción que vuelve a comprobar las firmas, la entidad y que cada comercio sigue teniendo su parte en el Fondo; después se envía
 * cada reparto desde el cobro original de su comercio, registrado antes de enviarlo para reanudar sin repetir. Uno de resultado desconocido queda en
 * `SENDING` hasta que el Super-Admin comprueba qué pasó (`resolveUnknownFundSplit`).
 *
 * La aprobación en sí vive en `activity-fund-approval.ts` (Sprint 5.19a2): la comparten esta, con sus firmas, y la entrega automática, sin ellas
 * (`activity-fund-auto-delivery.ts`). El envío de abajo es el mismo para las dos.
 */

export { splitUsageOf } from './activity-fund-approval';

/**
 * Aprueba la liquidación con sus dos firmas: mueve cada parte del Fondo a lo debido a la entidad (y a sus deudas con KORUM, Sprint 5.20c2b) y fija la cuenta
 * destino. Si el Fondo ya no tiene lo que se firmó (un contracargo de un comercio, `FUND_CHANGED`), algún cobro ya pasó su ventana de 90 días
 * (`WINDOW_EXPIRED`) o la deuda que se descontaría ya no es la que se firmó (`DEBT_CHANGED`), se anula, para que la entidad la pida de nuevo con lo que haya.
 * Devuelve `approved: false` si ya no esperaba la doble firma (otra ejecución la aprobó o se retiró).
 */
export async function approveFundPayout(db: Db, payoutId: number, signatureSecret: string, now: Date = new Date()): Promise<{ approved: boolean }> {
  try {
    return await inTransaction(db, (tx) => approveSignedFundInTx(tx, payoutId, signatureSecret, now));
  } catch (error) {
    // La transacción de la aprobación se deshace entera: el rastro de unas firmas rechazadas se escribe aparte, como en `approvePayout`.
    // Una vez por liquidación: la tarea diaria vuelve a intentarlo y no debe llenar la auditoría con el mismo rechazo (reauditoría financiera del 4.2f).
    const alreadyAudited = error instanceof FundSignaturesRejectedError && (await db.auditLog.count({ where: { action: 'activity_fund.signatures_rejected', targetType: 'ActivityFundPayout', targetId: String(payoutId) } })) > 0;
    if (error instanceof FundSignaturesRejectedError && error.reasons.length > 0 && !alreadyAudited) {
      await db.auditLog.create({ data: { actorType: 'SYSTEM', organizationId: error.organizationId, action: 'activity_fund.signatures_rejected', targetType: 'ActivityFundPayout', targetId: String(payoutId), metadataJson: { reasons: error.reasons } } });
    }
    if (error instanceof ActivityFundError && isStaleFundRejection(error.reason)) await cancelStaleFundPayout(db, payoutId, error.reason, now);
    throw error;
  }
}

export type FundExecutionStatus = 'EXECUTED' | 'FAILED' | 'NEEDS_REVIEW';
const DAY_LIMIT_MESSAGE = 'Fuera de la ventana de 90 días';

/**
 * Envía los repartos pendientes de una liquidación aprobada. Se puede repetir: lo hecho no se envía otra vez. Un reparto cuyo cobro ya no vale
 * (contracargado o fuera de la ventana) no se envía y queda para revisión del Super-Admin: reintentar no lo arreglaría.
 */
export async function executeFundPayout(db: Db, provider: PaymentProvider, payoutId: number, now: Date = new Date(), stopAt?: number): Promise<{ status: FundExecutionStatus; doneCents: number }> {
  const payout = await db.activityFundPayout.findUniqueOrThrow({
    where: { id: payoutId },
    select: { id: true, organizationId: true, status: true, amountCents: true, debtCollectedCents: true, destinationSplitId: true, autoDeliveredAt: true, organization: { select: { kybStatus: true, archivedAt: true } } }
  });
  if (payout.status === 'EXECUTED') return { status: 'EXECUTED', doneCents: payout.amountCents };
  if (payout.status === 'PENDING_DOUBLE_CHECK' || payout.status === 'CANCELLED') throw new ActivityFundError('WRONG_STATUS');
  if (payout.organization.kybStatus !== 'VERIFIED' || payout.organization.archivedAt) throw new ActivityFundError('KYB_NOT_VERIFIED');
  if (await findFundBlockingSuspension(db, payout.organizationId)) throw new ActivityFundError('ENTITY_SUSPENDED');
  const destination = payout.destinationSplitId;
  if (!destination) throw new ActivityFundError('DESTINATION_ACCOUNT_MISSING');

  await db.activityFundPayout.updateMany({ where: { id: payoutId, status: { in: ['APPROVED', 'FAILED'] } }, data: { status: 'PROCESSING' } });
  const splits = await db.activityFundSplit.findMany({ where: { payoutId }, orderBy: { id: 'asc' }, include: { contribution: { select: { paycometOrder: true, paycometAuthCode: true, createdAt: true, status: true } } } });
  let blocked = false;
  for (const split of splits) {
    // Uno que la deuda se lleva entero ya quedó hecho al aprobar (Sprint 5.20c2b): no se envía.
    if (split.status === 'DONE' || split.status === 'SENDING' || split.debtCents >= split.amountCents) continue;
    const { contribution } = split;
    const expired = !withinSplitWindow(contribution.createdAt, now);
    if (expired || contribution.status !== 'COMPLETED' || !contribution.paycometOrder || !contribution.paycometAuthCode) {
      await db.activityFundSplit.updateMany({ where: { id: split.id, status: { in: ['PENDING', 'FAILED'] } }, data: { status: 'FAILED', errorMessage: expired ? DAY_LIMIT_MESSAGE : `El cobro está en estado ${contribution.status}` } });
      blocked = true;
      continue;
    }
    // Con tiempo tasado (la tarea diaria, Sprint 5.19a2) no se empieza otro reparto pasado el límite: lo que falta lo reanuda la siguiente pasada.
    if (stopAt !== undefined && Date.now() > stopAt) break;
    // Quien se queda la fila es el único que envía el reparto, aunque haya dos ejecuciones a la vez.
    const claim = await db.activityFundSplit.updateMany({ where: { id: split.id, status: { in: ['PENDING', 'FAILED'] } }, data: { status: 'SENDING', sentAt: now, attempts: { increment: 1 } } });
    if (claim.count === 0) continue;
    try {
      // Solo la parte que no va a la deuda de la entidad: la otra se queda en KORUM.
      const { splitAuthCode } = await provider.splitTransfer({ order: contribution.paycometOrder, authCode: contribution.paycometAuthCode, splitId: destination, amountCents: split.amountCents - split.debtCents });
      await recordFundSplitDone(db, split, payout.organizationId, splitAuthCode, now);
    } catch (error) {
      if (!(error instanceof PaymentProviderError)) throw error;
      await db.activityFundSplit.update({ where: { id: split.id }, data: error.outcomeUnknown ? { errorMessage: error.message.slice(0, 500) } : { status: 'FAILED', errorMessage: error.message.slice(0, 500) } });
      break;
    }
  }

  // El estado sale de la base, no de esta ejecución: otra puede seguir enviando a la vez. `doneCents` cuenta lo que ha salido del Fondo (lo enviado y lo que
  // se quedó para la deuda), para compararlo con todo lo que sale.
  const current = await db.activityFundSplit.findMany({ where: { payoutId }, select: { status: true, amountCents: true } });
  const doneCents = current.filter((split) => split.status === 'DONE').reduce((sum, split) => sum + split.amountCents, 0);
  if (blocked || current.some((split) => split.status === 'SENDING')) return { status: 'NEEDS_REVIEW', doneCents };
  if (doneCents !== payout.amountCents || current.some((split) => split.status !== 'DONE')) {
    await db.activityFundPayout.updateMany({ where: { id: payoutId, status: 'PROCESSING' }, data: { status: 'FAILED' } });
    return { status: 'FAILED', doneCents };
  }
  await inTransaction(db, async (tx) => {
    const { count } = await tx.activityFundPayout.updateMany({ where: { id: payoutId, status: { in: ['PROCESSING', 'FAILED'] } }, data: { status: 'EXECUTED', executedAt: now } });
    // El aviso de una entrega automática (Sprint 5.19a2) ya salió al aprobarla; el de «liquidado» habla del destino firmado y es solo de las firmadas.
    if (count === 1 && payout.autoDeliveredAt === null) await notifySigners(tx, payout.organizationId, 'activityFund.paid', `payout:${payoutId}`, { payoutId, amountCents: payout.amountCents - payout.debtCollectedCents });
  });
  return { status: 'EXECUTED', doneCents };
}

export type FundSettlement = { status: FundExecutionStatus } | { status: 'NOT_APPROVED'; reason: ActivityFundError['reason'] };

/** Tras la segunda firma: aprueba y envía en el acto. Si el envío falla, la tarea diaria lo reanuda; si no se aprueba, se dice por qué. */
export async function settleSignedFundPayout(db: Db, provider: () => Promise<PaymentProvider>, payoutId: number, signatureSecret: string, now: Date = new Date()): Promise<FundSettlement> {
  try {
    const { approved } = await approveFundPayout(db, payoutId, signatureSecret, now);
    // Ya no esperaba la doble firma: o la aprobó otra ejecución (se sigue con el envío) o se retiró (no hay nada que enviar).
    if (!approved) {
      const { status } = await db.activityFundPayout.findUniqueOrThrow({ where: { id: payoutId }, select: { status: true } });
      if (status === 'CANCELLED' || status === 'PENDING_DOUBLE_CHECK') return { status: 'NOT_APPROVED', reason: 'WRONG_STATUS' };
    }
  } catch (error) {
    if (error instanceof ActivityFundError) return { status: 'NOT_APPROVED', reason: error.reason };
    throw error;
  }
  const { status } = await executeFundPayout(db, await provider(), payoutId, now);
  return { status };
}

/**
 * Una persona firmante reintenta ya el envío de su liquidación firmada que Paycomet no terminó (la tarea diaria también lo hace). Con `signatureSecret` también
 * sirve para una liquidación que ya tiene las firmas que exige la entidad pero no llegó a aprobarse (por ejemplo, la entidad pasó a firma única con la firma de
 * Dirección puesta): se vuelve a evaluar todo, igual que en la tarea diaria, y se aprueba y envía en el acto.
 */
export async function retryFundPayout(db: KorumPrismaClient, provider: () => Promise<PaymentProvider>, actor: SessionActor, organizationId: string, payload: unknown, now: Date = new Date(), signatureSecret?: string): Promise<{ status: FundExecutionStatus }> {
  const { payoutId } = parseFundPayload(fundPayoutIdSchema, payload);
  await authorizeFundAction(db, actor, organizationId, 'activity_fund.retry', payoutId, now);
  await reserveFundAttempt(db, actor, organizationId, 'retry', now);
  const { status } = await db.activityFundPayout.findUniqueOrThrow({ where: { id: payoutId }, select: { status: true } });
  if (status === 'PENDING_DOUBLE_CHECK' && signatureSecret) {
    const settled = await settleSignedFundPayout(db, provider, payoutId, signatureSecret, now);
    if (settled.status === 'NOT_APPROVED') throw new ActivityFundError(settled.reason);
    return { status: settled.status };
  }
  if (status !== 'APPROVED' && status !== 'PROCESSING' && status !== 'FAILED') throw new ActivityFundError('WRONG_STATUS');
  return { status: (await executeFundPayout(db, await provider(), payoutId, now)).status };
}

/** Mensajes de un reparto que reintentar no arregla (cobro fuera de su ventana o deshecho): lo resuelve el Super-Admin. */
export const BLOCKED_SPLIT_MESSAGES = [DAY_LIMIT_MESSAGE, 'El cobro está en estado'] as const;
const blockedSplit = { status: 'FAILED' as const, OR: BLOCKED_SPLIT_MESSAGES.map((message) => ({ errorMessage: { startsWith: message } })) };

/** Resumen de la tarea diaria que reanuda las liquidaciones del Fondo (`resumeFundPayouts`). */
export interface FundResumeResult {
  executed: number;
  pending: number;
  approved: number;
  /** Anuladas porque ya no se podían aprobar tal cual (`FUND_CHANGED`, `WINDOW_EXPIRED`, `DEBT_CHANGED`): la entidad las pide de nuevo. */
  cancelled: number;
  errors: number;
}

export const emptyFundResume = (): FundResumeResult => ({ executed: 0, pending: 0, approved: 0, cancelled: 0, errors: 0 });

/**
 * Tarea diaria (Sprint 4.2f, auditoría financiera I2 e I3), cada liquidación por separado: el fallo de una se informa y no deja sin tratar a las demás.
 * - Las que tienen las dos firmas pero no se pudieron aprobar al firmar (un error pasajero, el KYB pendiente) se aprueban ahora; las que no tienen las
 *   dos firmas siguen esperando.
 * - Las aprobadas que no terminaron (un rechazo pasajero de Paycomet, o un reparto desconocido ya resuelto) se reanudan. Las que tienen un reparto de
 *   resultado desconocido o bloqueado esperan a que lo resuelva el Super-Admin (alerta `ACTIVITY_FUND_WINDOW`).
 * - Las que ya no se pueden aprobar tal cual (el Fondo, la ventana o la deuda cambiaron) se anulan para pedirlas de nuevo y cuentan aparte (`cancelled`, N78).
 * Con tiempo tasado (`stopAt`): lo que no dé tiempo a tratar hoy sigue pendiente para mañana, en los tres bucles.
 */
export async function resumeFundPayouts(db: Db, provider: PaymentProvider, now: Date, limit: number, signatureSecret?: string, stopAt?: number): Promise<FundResumeResult> {
  const result = emptyFundResume();
  const outOfTime = () => stopAt !== undefined && Date.now() > stopAt;
  // Las que la deuda de la entidad se lleva enteras y no se llegaron a cerrar al pedirlas (Sprint 5.20c2b): se cierran ahora, sin firmas. Si la deuda ya no se
  // las lleva enteras, se anulan; si algo más lo impide, siguen esperando.
  const closable = await db.activityFundPayout.findMany({ where: { status: 'PENDING_DOUBLE_CHECK', closedByDebtAt: { not: null }, autoDeliveredAt: null }, orderBy: { id: 'asc' }, take: limit, select: { id: true } });
  for (const { id } of closable) {
    if (outOfTime()) {
      result.pending += 1;
      continue;
    }
    try {
      if ((await closeFundPayoutByDebt(db, id, now)).approved) result.approved += 1;
      else result.pending += 1;
    } catch (error) {
      // Anulada porque la deuda ya no se la lleva entera: ya no está pendiente. Lo que hoy lo impide (por ejemplo, otra suspensión) se reintenta mañana.
      if (error instanceof ActivityFundError && isStaleFundRejection(error.reason)) result.cancelled += 1;
      else result.pending += 1;
      if (!(error instanceof ActivityFundError)) {
        result.errors += 1;
        reportError(error, { stage: 'activity-fund-close-by-debt', payoutId: id });
      }
    }
  }
  if (signatureSecret) {
    // Las firmas que exige cada entidad (Sprint 5.2): con firma única basta la de Dirección; con doble firma, las dos. `approveFundPayout` lo vuelve a evaluar.
    const waiting = await db.activityFundPayout.findMany({
      where: { status: 'PENDING_DOUBLE_CHECK', ...FULLY_SIGNED_WHERE },
      orderBy: { id: 'asc' },
      take: limit,
      select: { id: true }
    });
    for (const { id } of waiting) {
      if (outOfTime()) {
        result.pending += 1;
        continue;
      }
      try {
        if ((await approveFundPayout(db, id, signatureSecret, now)).approved) result.approved += 1;
      } catch (error) {
        if (error instanceof ActivityFundError && isStaleFundRejection(error.reason)) result.cancelled += 1;
        if (!(error instanceof ActivityFundError)) {
          result.errors += 1;
          reportError(error, { stage: 'activity-fund-approve', payoutId: id });
        }
      }
    }
  }
  const open = await db.activityFundPayout.findMany({
    where: { status: { in: ['APPROVED', 'PROCESSING', 'FAILED'] }, splits: { none: { OR: [{ status: 'SENDING' }, blockedSplit] } } },
    orderBy: { id: 'asc' },
    take: limit,
    select: { id: true }
  });
  for (const { id } of open) {
    // Con tiempo tasado (la tarea diaria): lo que no dé tiempo a reanudar hoy sigue mañana, sin cortar ningún reparto a medias.
    if (outOfTime()) {
      result.pending += 1;
      continue;
    }
    try {
      if ((await executeFundPayout(db, provider, id, now, stopAt)).status === 'EXECUTED') result.executed += 1;
      else result.pending += 1;
    } catch (error) {
      result.pending += 1;
      // Una liquidación de una entidad suspendida espera a que se levante: no es un fallo que avisar cada día (como en las de campaña, auditoría del 5.10d, H7).
      if (error instanceof ActivityFundError && error.reason === 'ENTITY_SUSPENDED') continue;
      result.errors += 1;
      reportError(error, { stage: 'activity-fund-resume', payoutId: id });
    }
  }
  return result;
}

