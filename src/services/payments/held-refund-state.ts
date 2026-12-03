import { heldRefundBlocksPayout, PLEDGE_FEE_REASON, type HeldRefundState } from '@/core/finance/partial-refund-review-rules';
import { MAX_REFUND_ATTEMPTS, partialRejectedAlertKey } from '@/core/jobs/refund-attempts';
import type { Db } from '@/lib/db';
import { splitUsedCents } from './partial-refunds';
import { notificationFromStoredPayload, TRANSACTION_CHARGEBACK, TRANSACTION_REFUND } from './paycomet-notification';
import type { PaymentNotification } from './payment-provider';

/**
 * El estado de una devolución parcial retenida leído de la base (Sprint 5.19c, N27): los avisos de PAYCOMET que esperan, si se pueden asentar y si la gestión de
 * Mi Hucha aún cabe en el cobro. Lo comparten la consola (qué enseña), el motor (qué deja hacer, con la campaña ya bloqueada) y la liquidación (si espera).
 */

/** Los avisos se guardan con el nombre del proveedor que los verificó (el simulador firma como PAYCOMET). */
export const NOTICE_PROVIDER = 'paycomet';
/**
 * Un aviso recibido (`RECEIVED`) que no ha terminado su proceso en este tiempo no está en curso: el proceso se cayó entre guardarlo y su transacción, y cuenta como
 * pendiente (se puede asentar al anular). Uno más reciente está en curso: otra entrega va por delante y se espera a que termine.
 */
const STALE_NOTICE_MS = 10 * 60_000;

export interface PendingNotice {
  id: number;
  receivedAt: Date;
  /** El aviso montado desde lo guardado (`null` si no tiene la forma esperada), leído una sola vez. */
  notification: PaymentNotification | null;
}

export interface OrderNotices {
  /** Los que no se han asentado: fallidos y recibidos hace más de `STALE_NOTICE_MS`. Son los que se asientan al anular. */
  pending: PendingNotice[];
  /** Los que otra entrega está procesando ahora mismo. */
  inFlight: PendingNotice[];
}

/** Avisos de PAYCOMET de un pedido (contracargos y devoluciones) verificados, confirmados y sin asentar, del más antiguo al más reciente. */
export async function noticesOf(db: Db, order: string | null, now: Date = new Date()): Promise<OrderNotices> {
  if (!order) return { pending: [], inFlight: [] };
  const rows = await db.webhookEvent.findMany({
    where: {
      provider: NOTICE_PROVIDER,
      status: { in: ['FAILED', 'RECEIVED'] },
      signatureValid: true,
      AND: [
        { payloadJson: { path: ['Order'], equals: order } },
        { payloadJson: { path: ['Response'], equals: 'OK' } },
        { OR: [TRANSACTION_REFUND, TRANSACTION_CHARGEBACK].map((type) => ({ payloadJson: { path: ['TransactionType'], equals: type } })) }
      ]
    },
    orderBy: [{ receivedAt: 'asc' }, { id: 'asc' }],
    select: { id: true, status: true, externalEventId: true, receivedAt: true, payloadJson: true }
  });
  const fresh = (row: (typeof rows)[number]) => row.status === 'RECEIVED' && row.receivedAt.getTime() > now.getTime() - STALE_NOTICE_MS;
  const notice = (row: (typeof rows)[number]): PendingNotice => ({ id: row.id, receivedAt: row.receivedAt, notification: notificationFromStoredPayload(row.externalEventId, row.payloadJson) });
  return { pending: rows.filter((row) => !fresh(row)).map(notice), inFlight: rows.filter(fresh).map(notice) };
}

/** Un aviso que se puede asentar por el camino de siempre: contracargo o devolución del cobro entero, en euros. */
export function noticeMatchesCharge(notice: PendingNotice, totalChargedCents: number): boolean {
  const { notification } = notice;
  return notification !== null && (notification.kind === 'CHARGEBACK' || notification.kind === 'REFUND_COMPLETED') && notification.currency === 'EUR' && notification.amountCents === totalChargedCents;
}

export interface HeldRefundRow {
  contributionId: number;
  status: HeldRefundState['status'];
  reason: string;
  amountCents: number;
  escrowCents: number;
  sendingAt: Date | null;
}

export interface HeldCharge {
  totalChargedCents: number;
  settled: boolean;
  completed: boolean;
}

/**
 * El estado de una devolución con los avisos ya leídos. Lo repartido del cobro solo se consulta cuando decide algo: una gestión de Mi Hucha retenida sin ningún aviso
 * (la única que se podría liberar y cuya salida depende de que quepa).
 */
export async function heldRefundStateOf(db: Db, row: HeldRefundRow, charge: HeldCharge, notices: OrderNotices): Promise<HeldRefundState> {
  const unmatchedNotices = notices.pending.filter((notice) => !noticeMatchesCharge(notice, charge.totalChargedCents)).length;
  const decidesRelease = row.status === 'ON_HOLD' && row.reason === PLEDGE_FEE_REASON && row.sendingAt === null && notices.pending.length === 0 && notices.inFlight.length === 0;
  return {
    status: row.status,
    escrowCents: row.escrowCents,
    sending: row.sendingAt !== null,
    settled: charge.settled,
    completed: charge.completed,
    pendingNotices: notices.pending.length,
    inFlightNotices: notices.inFlight.length,
    unmatchedNotices,
    // Un cobro nunca sale por encima de lo cobrado (la misma suma con la que se retuvo al aprobarla).
    fitsCharge: decidesRelease ? (await splitUsedCents(db, row.contributionId)) + row.amountCents <= charge.totalChargedCents : true
  };
}

/** Lo que hace falta de una devolución leída junto a su cobro para saber su estado. */
export interface HeldRefundWithCharge extends HeldRefundRow {
  contribution: { paycometOrder: string | null; totalChargedCents: number; status: string };
}

/** El estado de una devolución leyendo antes los avisos de su pedido. `settled`: si la campaña ya tiene su liquidación aprobada o enviada. */
export async function heldRefundStateFor(db: Db, row: HeldRefundWithCharge, settled: boolean, now: Date = new Date()): Promise<{ state: HeldRefundState; notices: OrderNotices }> {
  const notices = await noticesOf(db, row.contribution.paycometOrder, now);
  const charge = { totalChargedCents: row.contribution.totalChargedCents, settled, completed: row.contribution.status === 'COMPLETED' };
  return { state: await heldRefundStateOf(db, row, charge, notices), notices };
}

/**
 * ¿Espera la liquidación de la iniciativa a una devolución de lo no gastado de unos vales? (`REFUND_UNDER_REVIEW`). Sí mientras alguna esté pendiente de enviar
 * (si llegara un contracargo con la venta ya liquidada, la retenida se quedaría sin salida) y mientras alguna retenida se pueda resolver en la consola
 * (`heldRefundBlocksPayout`, también la gestión de Mi Hucha con un contracargo que asentar). No por una que PAYCOMET ha rechazado hasta agotar los reintentos
 * (`MAX_REFUND_ATTEMPTS`, con su alerta abierta): lo retenido ya no se reparte y esperar podría dejar a la entidad sin su dinero pasado el día 90; si después
 * llegara un contracargo, quedaría sin salida (N38). Con la liquidación aún sin aprobar, la venta no está liquidada. Sin ninguna, una sola consulta.
 */
export async function heldRefundHoldsPayout(db: Db, initiativeId: number, now: Date = new Date()): Promise<boolean> {
  const rows = await db.partialRefund.findMany({
    where: { initiativeId, OR: [{ status: 'PENDING', escrowCents: { gt: 0 } }, { status: 'ON_HOLD' }] },
    select: { contributionId: true, status: true, reason: true, amountCents: true, escrowCents: true, sendingAt: true, contribution: { select: { paycometOrder: true, totalChargedCents: true, status: true } } }
  });
  const pending = rows.filter((row) => row.status === 'PENDING');
  if (pending.length > 0) {
    // Solo con los reintentos agotados (la tarea ya no la vuelve a pedir): mientras se reintenta, aún puede salir y un contracargo la encontraría sin salida.
    const exhausted = await db.opsAlert.count({ where: { status: 'OPEN', occurrences: { gte: MAX_REFUND_ATTEMPTS }, dedupeKey: { in: pending.map((row) => partialRejectedAlertKey(row.contributionId)) } } });
    if (exhausted < pending.length) return true;
  }
  for (const row of rows.filter((item) => item.status === 'ON_HOLD')) {
    if (heldRefundBlocksPayout((await heldRefundStateFor(db, row, false, now)).state)) return true;
  }
  return false;
}
