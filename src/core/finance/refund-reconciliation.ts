import type { PspRefund } from '@/services/payments/payment-provider';

/**
 * Comparación pura entre las devoluciones que PAYCOMET dice haber hecho y las que KORUM tiene asentadas (Sprint 5.11b, P18.7, QA-PAY16), dentro de
 * `PSP_RECONCILIATION`. Un pedido puede tener **varias** devoluciones (la gestión de Mi Hucha y el resto del cobro, o lo no gastado de unos vales y después lo
 * demás), así que no se juntan por pedido: se emparejan por pedido **e importe**, una a una.
 *
 * - Una devolución de PAYCOMET sin su asiento es dinero que salió sin que KORUM lo sepa: puede ser un **doble reembolso** (el riesgo que vigila esta comprobación)
 *   o una devolución hecha a mano en su panel cuyo aviso no llegó.
 * - Un asiento de devolución que PAYCOMET no tiene es dinero que KORUM da por devuelto y no se devolvió.
 *
 * **Cada pedido se compara entero**, con todas sus devoluciones de los dos lados: las de la ventana y las de antes (`history`). Si solo se mirase la ventana, una
 * segunda devolución de hoy se emparejaría con el asiento de la primera, de hace días, y el doble reembolso no se vería nunca; y un asiento que una persona puso
 * días después de la devolución (una devolución atascada que se resuelve a mano) parecería no tener su devolución en PAYCOMET.
 *
 * Lo de las últimas horas no se juzga (el aviso o la respuesta pueden estar en camino). Las fechas de PAYCOMET se suponen en UTC, como en los cobros.
 */

export interface LocalRefund {
  order: string;
  amountCents: number;
  occurredAt: Date;
  organizationId: string | null;
}

export type RefundDifference =
  /** PAYCOMET devolvió y KORUM no lo tiene asentado. */
  | { kind: 'REFUND_MISSING_LOCALLY'; order: string; amountCents: number; count: number }
  /** KORUM tiene la devolución asentada y PAYCOMET no la conoce. */
  | { kind: 'REFUND_MISSING_AT_PSP'; order: string; amountCents: number; count: number; organizationId: string | null };

export interface RefundReconcileOptions {
  now: Date;
  /** Lo más reciente que esto no se juzga. */
  graceMs: number;
  /** Inicio de la ventana: lo que se juzga hoy. */
  from: Date;
}

export interface PspRefunds {
  /** Las devoluciones de PAYCOMET con fecha en `[from, now]`. */
  window: readonly PspRefund[];
  /** Las de antes de `from` de los pedidos que se comparan (desde `refundHistoryFrom`). */
  history: readonly PspRefund[];
}

const keyOf = (order: string, amountCents: number) => `${order}\u0000${amountCents}`;

function countBy<T extends { order: string; amountCents: number }>(items: readonly T[]): Map<string, { order: string; amountCents: number; count: number; sample: T }> {
  const counts = new Map<string, { order: string; amountCents: number; count: number; sample: T }>();
  for (const item of items) {
    const key = keyOf(item.order, item.amountCents);
    const current = counts.get(key);
    if (current) current.count += 1;
    else counts.set(key, { order: item.order, amountCents: item.amountCents, count: 1, sample: item });
  }
  return counts;
}

/** Los pedidos que se comparan hoy: los que tienen una devolución en la ventana, en PAYCOMET o en KORUM. */
export function ordersInScope(pspWindow: readonly PspRefund[], local: readonly LocalRefund[], from: Date): Set<string> {
  return new Set([...pspWindow.map((refund) => refund.order), ...local.filter((refund) => refund.occurredAt.getTime() >= from.getTime()).map((refund) => refund.order)]);
}

/**
 * Desde cuándo hay que pedir a PAYCOMET la historia de esos pedidos: `lookbackMs` antes de su asiento más antiguo (una devolución resuelta a mano se asienta
 * después de hacerse), y nunca antes de `oldestMs` (PAYCOMET solo devuelve dentro de los días siguientes al cobro). `null` si no hace falta nada antes de `from`.
 */
export function refundHistoryFrom(local: readonly LocalRefund[], orders: ReadonlySet<string>, options: { from: Date; now: Date; lookbackMs: number; oldestMs: number }): Date | null {
  if (orders.size === 0) return null;
  const earliest = local.reduce((min, refund) => (orders.has(refund.order) ? Math.min(min, refund.occurredAt.getTime()) : min), options.from.getTime());
  const start = Math.max(earliest - options.lookbackMs, options.now.getTime() - options.oldestMs);
  return start < options.from.getTime() ? new Date(start) : null;
}

/**
 * `psp`: las devoluciones de PAYCOMET de la ventana y la historia de los pedidos que se comparan. `local`: todos los asientos de devolución de esos pedidos, de
 * cualquier fecha. Se juzga cada pedido e importe con alguna devolución ya asentada en la ventana (de un lado o del otro), contando **todas** las de los dos lados.
 */
export function reconcileRefunds(psp: PspRefunds, local: readonly LocalRefund[], options: RefundReconcileOptions): RefundDifference[] {
  const settledBefore = options.now.getTime() - options.graceMs;
  const fromMs = options.from.getTime();
  const orders = ordersInScope(psp.window, local, options.from);
  const history = psp.history.filter((refund) => orders.has(refund.order) && refund.occurredAt.getTime() < fromMs);
  const pspEvery = [...history, ...psp.window];
  const pspAll = countBy(pspEvery);
  const pspSettled = countBy(pspEvery.filter((refund) => refund.occurredAt.getTime() <= settledBefore));
  const localAll = countBy(local.filter((refund) => orders.has(refund.order)));
  const inWindow = (date: Date) => date.getTime() >= fromMs && date.getTime() <= settledBefore;
  const pspJudged = countBy(psp.window.filter((refund) => inWindow(refund.occurredAt)));
  const localJudged = countBy(local.filter((refund) => inWindow(refund.occurredAt)));
  const differences: RefundDifference[] = [];
  for (const [key, judged] of pspJudged) {
    // Un asiento llega siempre después de su devolución, así que lo asentado se compara con las devoluciones que ya han tenido tiempo de asentarse.
    const missing = (pspSettled.get(key)?.count ?? 0) - (localAll.get(key)?.count ?? 0);
    if (missing > 0) differences.push({ kind: 'REFUND_MISSING_LOCALLY', order: judged.order, amountCents: judged.amountCents, count: missing });
  }
  for (const [key, judged] of localJudged) {
    const missing = (localAll.get(key)?.count ?? 0) - (pspAll.get(key)?.count ?? 0);
    if (missing > 0) differences.push({ kind: 'REFUND_MISSING_AT_PSP', order: judged.order, amountCents: judged.amountCents, count: missing, organizationId: judged.sample.organizationId });
  }
  return differences;
}
