import { ordersInScope, reconcileRefunds, refundHistoryFrom, type LocalRefund, type RefundDifference } from '@/core/finance/refund-reconciliation';
import type { Db } from '@/lib/db';
import { PaymentProviderError, type PaymentProvider, type PspRefund } from '@/services/payments/payment-provider';
import { raiseAlert } from '../ops-alerts';

/**
 * Sprint 5.11b (P18.7, QA-PAY16) · la conciliación diaria, ampliada a las **devoluciones** y a los **repartos**.
 *
 * - **Devoluciones:** cada devolución que PAYCOMET dice haber hecho tiene su asiento en KORUM y al revés (`reconcileRefunds`, por pedido e importe). Es la red
 *   contra un doble reembolso: si una devolución sale dos veces, la segunda no tiene asiento y abre `REFUND_MISSING_LOCALLY`.
 * - **Repartos:** la API de PAYCOMET no tiene una consulta de repartos (su especificación solo los crea y los revierte), así que hoy se vigila lo que KORUM sabe: cada
 *   reparto hecho tiene su asiento con el mismo importe, cada asiento de reparto tiene su reparto hecho, y cada liquidación enviada suma lo que se repartió. La parte
 *   de PAYCOMET (que el reparto exista allí) se pregunta en el Sprint 6.1b; hasta entonces bloquea los cobros reales.
 */

const MIN_SPLIT_SPAN_MS = 60_000;
const MAX_ORDERS_PER_QUERY = 1000;
/** Los asientos que dicen «el dinero ya volvió al medio de pago»: su apunte en `PSP_CLEARING` es lo devuelto. Las aprobaciones y el coste de devolver no lo son. */
export const REFUND_JOURNAL_PREFIXES = ['payment:refund-execution:', 'payment:partial-refund-execution:', 'payment:refund-after-settlement:', 'debt-payment:refund:', 'debt-payment:refund-after-chargeback:'] as const;

/** Cuánto antes del asiento más antiguo de un pedido se busca su devolución en PAYCOMET: una devolución atascada se puede resolver a mano días después. */
export const REFUND_HISTORY_LOOKBACK_MS = 14 * 86_400_000;
/** Nunca se pide historia de más atrás: PAYCOMET solo devuelve dentro de los días siguientes al cobro (se suponen 81) y una campaña dura como mucho 75. */
export const REFUND_HISTORY_MAX_MS = 180 * 86_400_000;

/**
 * Como los cobros: si PAYCOMET devuelve el máximo de resultados, se parte el rango por la mitad. PAYCOMET busca por segundos enteros, así que dos tramos
 * contiguos piden el mismo segundo del corte: cada tramo se queda solo con lo suyo, al milisegundo, y así ninguna devolución se cuenta dos veces (con los cobros
 * se quitan los repetidos por pedido, pero un pedido puede tener varias devoluciones).
 */
export async function listRefundsInChunks(provider: PaymentProvider, from: Date, to: Date): Promise<PspRefund[]> {
  const own = (refunds: PspRefund[]) => refunds.filter((refund) => refund.occurredAt.getTime() >= from.getTime() && refund.occurredAt.getTime() <= to.getTime());
  try {
    return own(await provider.listRefunds({ from, to }));
  } catch (error) {
    const span = to.getTime() - from.getTime();
    if (!(error instanceof PaymentProviderError) || error.code !== 'SEARCH_TRUNCATED' || span <= MIN_SPLIT_SPAN_MS) throw error;
    const middle = new Date(from.getTime() + Math.floor(span / 2));
    return [...(await listRefundsInChunks(provider, from, middle)), ...(await listRefundsInChunks(provider, new Date(middle.getTime() + 1), to))];
  }
}

const refundJournalWhere = { OR: REFUND_JOURNAL_PREFIXES.map((prefix) => ({ idempotencyKey: { startsWith: prefix } })) };
const refundJournalSelect = { id: true, organizationId: true, paycometReference: true, occurredAt: true, entries: { where: { account: 'PSP_CLEARING' as const, direction: 'CREDIT' as const }, select: { amountCents: true } } };
type RefundJournalRow = { id: number; organizationId: string | null; paycometReference: string | null; occurredAt: Date; entries: Array<{ amountCents: number }> };

function toLocalRefunds(rows: Iterable<RefundJournalRow>): LocalRefund[] {
  return [...rows].flatMap((row) => {
    const amountCents = row.entries.reduce((total, entry) => total + entry.amountCents, 0);
    return row.paycometReference && amountCents > 0 ? [{ order: row.paycometReference, amountCents, occurredAt: row.occurredAt, organizationId: row.organizationId }] : [];
  });
}

/** Los asientos de devolución de la ventana y todos los de los pedidos dados (de cualquier fecha), sin repetir. */
export async function loadLocalRefunds(db: Db, orders: readonly string[], from: Date, to: Date): Promise<LocalRefund[]> {
  const rows: RefundJournalRow[] = await db.ledgerJournal.findMany({ where: { ...refundJournalWhere, occurredAt: { gte: from, lte: to } }, select: refundJournalSelect });
  const unique = [...new Set([...orders, ...rows.flatMap((row) => (row.paycometReference ? [row.paycometReference] : []))])];
  for (let start = 0; start < unique.length; start += MAX_ORDERS_PER_QUERY) {
    rows.push(...(await db.ledgerJournal.findMany({ where: { ...refundJournalWhere, paycometReference: { in: unique.slice(start, start + MAX_ORDERS_PER_QUERY) } }, select: refundJournalSelect })));
  }
  return toLocalRefunds(new Map(rows.map((row) => [row.id, row])).values());
}

/**
 * Devoluciones de PAYCOMET frente a las de KORUM, pedido a pedido y con toda su historia; cada diferencia, su alerta crítica (la cierra una persona, como las de
 * los cobros).
 */
export async function checkRefunds(db: Db, provider: PaymentProvider, options: { from: Date; now: Date; graceMs: number }): Promise<{ refunds: number; differences: RefundDifference[] }> {
  const window = await listRefundsInChunks(provider, options.from, options.now);
  const local = await loadLocalRefunds(db, window.map((refund) => refund.order), options.from, options.now);
  const orders = ordersInScope(window, local, options.from);
  const historyFrom = refundHistoryFrom(local, orders, { from: options.from, now: options.now, lookbackMs: REFUND_HISTORY_LOOKBACK_MS, oldestMs: REFUND_HISTORY_MAX_MS });
  // `reconcileRefunds` se queda solo con los pedidos en juego (`ordersInScope`, los mismos que aquí).
  const history = historyFrom ? await listRefundsInChunks(provider, historyFrom, new Date(options.from.getTime() - 1)) : [];
  const differences = reconcileRefunds({ window, history }, local, options);
  for (const difference of differences) {
    const organizationId = difference.kind === 'REFUND_MISSING_AT_PSP' ? difference.organizationId : null;
    await raiseAlert(
      db,
      { type: 'RECONCILIATION_MISMATCH', severity: 'CRITICAL', dedupeKey: `RECONCILIATION_MISMATCH:${difference.kind}:${difference.order}:${difference.amountCents}`, organizationId, targetType: 'PaymentOrder', targetId: difference.order, detail: { ...difference } },
      options.now
    );
  }
  return { refunds: window.length, differences };
}

type SplitProblem = { kind: 'SPLIT_LEDGER_MISMATCH'; source: 'CAMPAIGN' | 'FUND'; splitId: number | null; journalKey: string | null; organizationId: string | null; splitCents: number | null; journalCents: number | null };

async function splitJournals(db: Db, prefix: 'payment:split:' | 'fund:split:', from: Date, to: Date) {
  const rows = await db.ledgerJournal.findMany({ where: { idempotencyKey: { startsWith: prefix }, occurredAt: { gte: from, lte: to } }, select: { idempotencyKey: true, organizationId: true, entries: { where: { account: 'PSP_CLEARING', direction: 'CREDIT' }, select: { amountCents: true } } } });
  return new Map(rows.map((row) => [row.idempotencyKey, { organizationId: row.organizationId, cents: row.entries.reduce((total, entry) => total + entry.amountCents, 0) }]));
}

/**
 * Quita de la comparación los repartos de una liquidación cuyo envío se asentó de una vez, con un solo asiento `SPLIT_PAYOUT_ORGANIZATION` de toda la liquidación
 * (las liquidaciones de la semilla de demostración, `seed:payout-{id}:split`), si ese asiento suma lo mismo que todos sus repartos hechos.
 */
async function wholePayoutJournalsCover<T extends { id: number; payoutId: number; amountCents: number }>(db: Db, splits: T[], perSplit: Map<string, unknown>): Promise<T[]> {
  const without = [...new Set(splits.filter((split) => !perSplit.has(`payment:split:${split.id}`)).map((split) => split.payoutId))];
  if (without.length === 0) return splits;
  const whole = await db.ledgerJournal.findMany({ where: { payoutId: { in: without }, kind: 'SPLIT_PAYOUT_ORGANIZATION', NOT: { idempotencyKey: { startsWith: 'payment:split:' } } }, select: { payoutId: true, entries: { where: { account: 'PSP_CLEARING', direction: 'CREDIT' }, select: { amountCents: true } } } });
  if (whole.length === 0) return splits;
  const journalCents = new Map<number, number>();
  for (const journal of whole) if (journal.payoutId !== null) journalCents.set(journal.payoutId, (journalCents.get(journal.payoutId) ?? 0) + journal.entries.reduce((total, entry) => total + entry.amountCents, 0));
  const done = await db.escrowPayoutSplit.groupBy({ by: ['payoutId'], where: { payoutId: { in: [...journalCents.keys()] }, status: 'DONE' }, _sum: { amountCents: true } });
  const covered = new Set(done.filter((row) => (row._sum.amountCents ?? 0) === journalCents.get(row.payoutId)).map((row) => row.payoutId));
  return splits.filter((split) => !covered.has(split.payoutId));
}

/**
 * Los repartos hechos en la ventana frente a sus asientos (`payment:split:{id}` y `fund:split:{id}`), en los dos sentidos, y las liquidaciones de campaña enviadas en
 * la ventana frente a lo que se repartió. Todo sale de la base: no depende de PAYCOMET.
 */
export async function checkSplits(db: Db, options: { from: Date; now: Date }): Promise<number> {
  const { from, now } = options;
  const problems: SplitProblem[] = [];
  const compare = (source: SplitProblem['source'], prefix: string, splits: Array<{ id: number; organizationId: string; cents: number }>, journals: Map<string, { organizationId: string | null; cents: number }>) => {
    for (const split of splits) {
      const key = `${prefix}${split.id}`;
      const journal = journals.get(key);
      journals.delete(key);
      if (split.cents === 0 && !journal) continue;
      if (!journal || journal.cents !== split.cents) problems.push({ kind: 'SPLIT_LEDGER_MISMATCH', source, splitId: split.id, journalKey: journal ? key : null, organizationId: split.organizationId, splitCents: split.cents, journalCents: journal?.cents ?? null });
    }
    // Un asiento de reparto de la ventana sin su reparto hecho en la ventana: se busca el reparto, por si se hizo justo antes.
    return [...journals.entries()].map(([key, journal]) => ({ key, journal, splitId: Number(key.slice(prefix.length)) }));
  };

  const campaignJournals = await splitJournals(db, 'payment:split:', from, now);
  const campaignSplits = await wholePayoutJournalsCover(
    db,
    await db.escrowPayoutSplit.findMany({ where: { status: 'DONE', executedAt: { gte: from, lte: now } }, select: { id: true, payoutId: true, amountCents: true, payout: { select: { organizationId: true } } } }),
    campaignJournals
  );
  const campaignOrphans = compare('CAMPAIGN', 'payment:split:', campaignSplits.map((split) => ({ id: split.id, organizationId: split.payout.organizationId, cents: split.amountCents })), campaignJournals);
  const fundSplits = await db.activityFundSplit.findMany({ where: { status: 'DONE', executedAt: { gte: from, lte: now } }, select: { id: true, amountCents: true, debtCents: true, payout: { select: { organizationId: true } } } });
  const fundOrphans = compare('FUND', 'fund:split:', fundSplits.map((split) => ({ id: split.id, organizationId: split.payout.organizationId, cents: split.amountCents - split.debtCents })), await splitJournals(db, 'fund:split:', from, now));

  for (const [source, orphans] of [['CAMPAIGN', campaignOrphans], ['FUND', fundOrphans]] as const) {
    for (const orphan of orphans) {
      const done =
        source === 'CAMPAIGN'
          ? await db.escrowPayoutSplit.findFirst({ where: { id: orphan.splitId, status: 'DONE' }, select: { amountCents: true } }).then((split) => (split ? split.amountCents : null))
          : await db.activityFundSplit.findFirst({ where: { id: orphan.splitId, status: 'DONE' }, select: { amountCents: true, debtCents: true } }).then((split) => (split ? split.amountCents - split.debtCents : null));
      if (done !== orphan.journal.cents) problems.push({ kind: 'SPLIT_LEDGER_MISMATCH', source, splitId: Number.isSafeInteger(orphan.splitId) ? orphan.splitId : null, journalKey: orphan.key, organizationId: orphan.journal.organizationId, splitCents: done, journalCents: orphan.journal.cents });
    }
  }

  // Cada liquidación de campaña enviada en la ventana: lo repartido (sin los anulados) es su neto.
  const executed = await db.escrowPayout.findMany({ where: { status: 'EXECUTED', executedAt: { gte: from, lte: now } }, select: { id: true, organizationId: true, netPaidCents: true } });
  const sums = executed.length === 0 ? [] : await db.escrowPayoutSplit.groupBy({ by: ['payoutId'], where: { payoutId: { in: executed.map((payout) => payout.id) }, status: 'DONE' }, _sum: { amountCents: true } });
  const sent = new Map(sums.map((row) => [row.payoutId, row._sum.amountCents ?? 0]));
  for (const payout of executed) {
    const doneCents = sent.get(payout.id) ?? 0;
    if (doneCents === payout.netPaidCents) continue;
    await raiseAlert(db, { type: 'RECONCILIATION_MISMATCH', severity: 'CRITICAL', dedupeKey: `RECONCILIATION_MISMATCH:PAYOUT_SPLITS_MISMATCH:${payout.id}`, organizationId: payout.organizationId, targetType: 'EscrowPayout', targetId: String(payout.id), detail: { kind: 'PAYOUT_SPLITS_MISMATCH', payoutId: payout.id, netPaidCents: payout.netPaidCents, splitCents: doneCents } }, now);
  }
  for (const problem of problems) {
    const target = problem.splitId !== null ? `${problem.source}:${problem.splitId}` : `${problem.source}:${problem.journalKey}`;
    await raiseAlert(db, { type: 'RECONCILIATION_MISMATCH', severity: 'CRITICAL', dedupeKey: `RECONCILIATION_MISMATCH:SPLIT_LEDGER_MISMATCH:${target}`, organizationId: problem.organizationId, targetType: problem.source === 'CAMPAIGN' ? 'EscrowPayoutSplit' : 'ActivityFundSplit', targetId: String(problem.splitId ?? problem.journalKey), detail: { ...problem } }, now);
  }
  return problems.length + executed.filter((payout) => (sent.get(payout.id) ?? 0) !== payout.netPaidCents).length;
}
