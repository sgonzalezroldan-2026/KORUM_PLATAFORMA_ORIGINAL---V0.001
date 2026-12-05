import { getAccountBalance, getBalancesByOrganization } from '@/core/finance/ledger-balances';
import { isDebtPaymentOrder } from '@/core/finance/entity-debt-payment-rules';
import { heldRefundAlertKey } from '@/core/finance/partial-refund-review-rules';
import { ENTITY_CAUSED_REFUND_CAUSES, entityRiskBreaches, RISK_WINDOW_DAYS, type EntityRiskCounts, type RiskThresholds } from '@/core/finance/refund-costs';
import type { ContributionStatus, ContributionType } from '@/generated/prisma/enums';
import { isRootDb, type Db } from '@/lib/db';
import { NOTICE_PROVIDER } from '@/services/payments/held-refund-state';
import { TRANSACTION_CHARGEBACK, TRANSACTION_REFUND } from '@/services/payments/paycomet-notification';
import { raiseAlert, resolveAlertsNotIn } from '../ops-alerts';

/**
 * Controles diarios de las devoluciones (Sprint 5.20a3), dentro de `PSP_RECONCILIATION`:
 *
 * - **Lo pendiente de devolver (N39):** por entidad, el saldo de `REFUNDS_PAYABLE` debe ser lo que esperan sus devoluciones aprobadas y aún no hechas: las enteras
 *   (`REFUND_PENDING`, por lo cobrado menos la parte que ya va por una devolución parcial viva, la gestión de Mi Hucha) y las parciales `PENDING` u `ON_HOLD`. Una
 *   anulada no cuenta: su contra-asiento ya deshizo su aprobación. Un apunte sin entidad también se ve: el saldo total debe ser la suma de las entidades.
 *   Descuadre → alerta crítica `RECONCILIATION_MISMATCH` (`REFUNDS_PAYABLE_MISMATCH`); cuadrado, se cierra sola. Desde el Sprint 5.20c2, también lo que sobró de un
 *   pago de deuda de la entidad y aún no se le ha devuelto.
 * - **Avisos atascados (N39):** un aviso de PAYCOMET de devolución o de contracargo, verificado y confirmado, que lleva más de un día sin asentarse (falló al
 *   procesarse, o se recibió y su proceso se cayó), que no explica una devolución parcial retenida (esa ya tiene su alerta y su revisión en «Contracargos») y cuyo
 *   efecto no está ya en el libro por otro camino (el cobro ya devuelto o ya en contracargo, o su devolución parcial ya hecha por ese importe, p. ej. por la
 *   respuesta de PAYCOMET a la petición). El banco movió dinero que el libro mayor aún no refleja → alerta crítica `PAYMENT_NOTICE_STUCK`; asentado, se cierra sola.
 *   Igual con los avisos de un pago de deuda (pedido `KE`, Sprint 5.20c2): ya explicado si el pago está en contracargo por lo cobrado o si lo que sobraba ya se devolvió.
 * - **Riesgo por entidad (`R-35`, decisiones 176 a 178):** de los cobros de los últimos 90 días de cada entidad, qué parte acabó en contracargo y qué parte se devolvió
 *   por algo que provocó la entidad o quien compra. Al llegar al umbral del motor de reglas, aviso `ENTITY_RISK_RATE` solo en la consola; al bajar, se cierra.
 */

const DAY_MS = 86_400_000;
/** Un aviso sin asentar más de este tiempo está atascado (N39). */
export const STUCK_NOTICE_MS = DAY_MS;
/** Tope de avisos atascados que se leen en una pasada. Con más, no se cierra ninguna alerta: la lista estaría incompleta. */
const MAX_STUCK_NOTICES = 1_000;
const REFUNDS_PREFIX = 'RECONCILIATION_MISMATCH:REFUNDS:';
const NO_ENTITY = 'sin-entidad';
/** Cobros que pasaron por PAYCOMET (como en la conciliación de cobros): el Auto-Impulso y la bolsa Matching no son cobros. */
const CHARGED_STATUSES: ContributionStatus[] = ['COMPLETED', 'REFUND_PENDING', 'REFUNDED', 'CHARGEBACK'];
const CHARGED_TYPES: ContributionType[] = ['DONATION', 'TICKET', 'SPONSORSHIP'];

/** Las lecturas del mismo instante: una devolución que se aprueba o se confirma entre una y otra daría una falsa alerta crítica. */
async function readPendingSnapshot(db: Db) {
  const read = async (tx: Db) => {
    const balances = await getBalancesByOrganization(tx, ['REFUNDS_PAYABLE']);
    const total = await getAccountBalance(tx, 'REFUNDS_PAYABLE');
    const full = await tx.contribution.findMany({
      where: { status: 'REFUND_PENDING' },
      select: { organizationId: true, totalChargedCents: true, partialRefund: { select: { status: true, amountCents: true } } }
    });
    const partial = await tx.partialRefund.groupBy({ by: ['organizationId'], where: { status: { in: ['PENDING', 'ON_HOLD'] } }, _sum: { amountCents: true } });
    const debtExcess = await tx.entityDebtPayment.groupBy({ by: ['organizationId'], where: { status: 'COMPLETED', excessCents: { gt: 0 }, excessRefundedAt: null, excessCancelledAt: null }, _sum: { excessCents: true } });
    return { balances, total: total.balanceCents, full, partial, debtExcess };
  };
  return isRootDb(db) ? db.$transaction((tx) => read(tx as unknown as Db), { isolationLevel: 'RepeatableRead', maxWait: 10_000, timeout: 30_000 }) : read(db);
}

export async function checkRefundsPayable(db: Db, now: Date): Promise<number> {
  const { balances, total, full, partial, debtExcess } = await readPendingSnapshot(db);
  const expected = new Map<string, number>();
  const add = (organizationId: string, cents: number) => expected.set(organizationId, (expected.get(organizationId) ?? 0) + cents);
  // La devolución entera de un cobro con la gestión de Mi Hucha ya devuelta (o por devolver) aparte es por el resto: esa parte la cuenta su parcial.
  for (const row of full) add(row.organizationId, row.totalChargedCents - (row.partialRefund && row.partialRefund.status !== 'CANCELLED' ? row.partialRefund.amountCents : 0));
  for (const row of partial) add(row.organizationId, row._sum.amountCents ?? 0);
  for (const row of debtExcess) add(row.organizationId, row._sum.excessCents ?? 0);

  const ledger = new Map([...balances].map(([organizationId, rows]) => [organizationId, rows.find((row) => row.account === 'REFUNDS_PAYABLE')?.balanceCents ?? 0]));
  const wrong: string[] = [];
  const raise = async (key: string, organizationId: string | null, ledgerCents: number, pendingCents: number) => {
    wrong.push(`${REFUNDS_PREFIX}${key}`);
    await raiseAlert(
      db,
      {
        type: 'RECONCILIATION_MISMATCH',
        severity: 'CRITICAL',
        dedupeKey: `${REFUNDS_PREFIX}${key}`,
        organizationId,
        ...(organizationId ? { targetType: 'Organization', targetId: organizationId } : {}),
        detail: { kind: 'REFUNDS_PAYABLE_MISMATCH', ledgerCents, pendingCents }
      },
      now
    );
  };
  for (const organizationId of new Set([...ledger.keys(), ...expected.keys()])) {
    const ledgerCents = ledger.get(organizationId) ?? 0;
    const pendingCents = expected.get(organizationId) ?? 0;
    if (ledgerCents !== pendingCents) await raise(organizationId, organizationId, ledgerCents, pendingCents);
  }
  // Lo que no está a nombre de ninguna entidad: el saldo total debe ser la suma de los de cada una.
  const byEntities = [...ledger.values()].reduce((sum, cents) => sum + cents, 0);
  if (total !== byEntities) await raise(NO_ENTITY, null, total - byEntities, 0);
  await resolveAlertsNotIn(db, 'RECONCILIATION_MISMATCH', wrong, now, REFUNDS_PREFIX);
  return wrong.length;
}

/**
 * Un aviso que ya está explicado no está atascado: una devolución parcial retenida (o con su alerta de retenida abierta) se revisa en «Contracargos»; y un aviso
 * cuyo efecto ya está en el libro **por ese mismo importe** llegó por otro camino: el cobro ya en contracargo (por lo cobrado, o por lo que quedaba tras su
 * parcial devuelta), el cobro ya devuelto entero (por lo cobrado menos su parcial viva, la gestión de Mi Hucha que vuelve aparte) o su devolución parcial ya
 * hecha. Con otro importe, el banco movió dinero que el libro no refleja: sí está atascado.
 */
function alreadyExplained(
  charge: { status: ContributionStatus; totalChargedCents: number; partialRefund: { status: string; amountCents: number } | null },
  notice: 'CHARGEBACK' | 'REFUND',
  amount: unknown,
  heldAlertOpen: boolean
): boolean {
  if (charge.partialRefund?.status === 'ON_HOLD' || heldAlertOpen) return true;
  if (typeof amount !== 'string' || !/^\d{1,15}$/.test(amount)) return false;
  const cents = Number(amount);
  const partial = charge.partialRefund;
  const livePartialCents = partial && partial.status !== 'CANCELLED' ? partial.amountCents : 0;
  if (notice === 'CHARGEBACK') return charge.status === 'CHARGEBACK' && (cents === charge.totalChargedCents || cents === charge.totalChargedCents - (partial?.status === 'REFUNDED' ? partial.amountCents : 0));
  if (charge.status === 'REFUNDED' && cents === charge.totalChargedCents - livePartialCents) return true;
  return partial?.status === 'REFUNDED' && cents === partial.amountCents;
}

/**
 * Un aviso de un pago de deuda ya asentado: el contracargo de lo cobrado (o, con lo que sobraba ya devuelto, de lo que quedaba tras esa devolución), o la
 * devolución de lo que sobraba, por ese mismo importe.
 */
function debtPaymentNoticeExplained(payment: { status: string; amountCents: number; excessCents: number; excessRefundedAt: Date | null }, notice: 'CHARGEBACK' | 'REFUND', amount: unknown): boolean {
  if (typeof amount !== 'string' || !/^\d{1,15}$/.test(amount)) return false;
  const cents = Number(amount);
  if (notice === 'CHARGEBACK') return payment.status === 'CHARGEBACK' && (cents === payment.amountCents || (payment.excessRefundedAt !== null && cents === payment.amountCents - payment.excessCents));
  return payment.excessRefundedAt !== null && cents === payment.excessCents;
}

export async function flagStuckNotices(db: Db, now: Date): Promise<number> {
  const events = await db.webhookEvent.findMany({
    where: {
      provider: NOTICE_PROVIDER,
      status: { in: ['FAILED', 'RECEIVED'] },
      signatureValid: true,
      receivedAt: { lt: new Date(now.getTime() - STUCK_NOTICE_MS) },
      AND: [
        { payloadJson: { path: ['Response'], equals: 'OK' } },
        { OR: [TRANSACTION_REFUND, TRANSACTION_CHARGEBACK].map((type) => ({ payloadJson: { path: ['TransactionType'], equals: type } })) }
      ]
    },
    orderBy: { id: 'asc' },
    take: MAX_STUCK_NOTICES,
    select: { id: true, receivedAt: true, payloadJson: true }
  });
  const orderOf = (payload: unknown): string | null => {
    const order = (payload as { Order?: unknown } | null)?.Order;
    return typeof order === 'string' ? order : null;
  };
  const orders = [...new Set(events.flatMap((event) => orderOf(event.payloadJson) ?? []))];
  const charges =
    orders.length === 0
      ? []
      : await db.contribution.findMany({ where: { paycometOrder: { in: orders } }, select: { id: true, paycometOrder: true, organizationId: true, status: true, totalChargedCents: true, partialRefund: { select: { status: true, amountCents: true } } } });
  const chargeOf = new Map(charges.map((row) => [row.paycometOrder, row]));
  const debtOrders = orders.filter(isDebtPaymentOrder);
  const debtPayments =
    debtOrders.length === 0
      ? []
      : await db.entityDebtPayment.findMany({ where: { paycometOrder: { in: debtOrders } }, select: { paycometOrder: true, organizationId: true, status: true, amountCents: true, excessCents: true, excessRefundedAt: true } });
  const debtPaymentOf = new Map(debtPayments.map((row) => [row.paycometOrder, row]));
  const heldKeys = charges.map((row) => heldRefundAlertKey(row.id));
  const held = new Set(heldKeys.length === 0 ? [] : (await db.opsAlert.findMany({ where: { dedupeKey: { in: heldKeys }, status: 'OPEN' }, select: { dedupeKey: true } })).map((row) => row.dedupeKey));
  const stuck: string[] = [];
  for (const event of events) {
    const payload = event.payloadJson as { TransactionType?: unknown; Amount?: unknown } | null;
    const order = orderOf(event.payloadJson);
    const charge = order ? chargeOf.get(order) : undefined;
    const notice = payload?.TransactionType === TRANSACTION_CHARGEBACK ? 'CHARGEBACK' : 'REFUND';
    if (charge && alreadyExplained(charge, notice, payload?.Amount, held.has(heldRefundAlertKey(charge.id)))) continue;
    const debtPayment = order ? debtPaymentOf.get(order) : undefined;
    if (debtPayment && debtPaymentNoticeExplained(debtPayment, notice, payload?.Amount)) continue;
    const key = `PAYMENT_NOTICE_STUCK:${event.id}`;
    stuck.push(key);
    await raiseAlert(
      db,
      {
        type: 'PAYMENT_NOTICE_STUCK',
        severity: 'CRITICAL',
        dedupeKey: key,
        organizationId: charge?.organizationId ?? debtPayment?.organizationId ?? null,
        targetType: 'WebhookEvent',
        targetId: String(event.id),
        detail: { order, notice, receivedAt: event.receivedAt.toISOString() }
      },
      now
    );
  }
  // Con la lista completa, las que ya se asentaron (o que ya explica una retenida) se cierran solas.
  if (events.length < MAX_STUCK_NOTICES) await resolveAlertsNotIn(db, 'PAYMENT_NOTICE_STUCK', stuck, now);
  return stuck.length;
}

export async function loadRiskThresholds(db: Db): Promise<RiskThresholds> {
  const config = await db.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' }, select: { chargebackAlertBps: true, chargebackAlertMin: true, refundAlertBps: true, refundAlertMin: true } });
  return config;
}

/** Recuento por entidad de sus cobros de la ventana y de los que acabaron en contracargo o en una devolución provocada. */
export async function loadEntityRiskCounts(db: Db, now: Date): Promise<Map<string, EntityRiskCounts>> {
  const charged = { createdAt: { gte: new Date(now.getTime() - RISK_WINDOW_DAYS * DAY_MS) }, type: { in: CHARGED_TYPES }, status: { in: CHARGED_STATUSES }, paycometOrder: { not: null } };
  const causes = [...ENTITY_CAUSED_REFUND_CAUSES];
  const [charges, chargebacks, fullRefunds, partialRefunds] = await Promise.all([
    db.contribution.groupBy({ by: ['organizationId'], where: charged, _count: { _all: true } }),
    db.contribution.groupBy({ by: ['organizationId'], where: { ...charged, ledgerJournals: { some: { kind: 'CHARGEBACK' } } }, _count: { _all: true } }),
    db.contribution.groupBy({ by: ['organizationId'], where: { ...charged, refundCause: { in: causes } }, _count: { _all: true } }),
    // Las parciales (vales sin gastar y gestión de Mi Hucha) cuentan salvo las que provoca KORUM (apagar Mi Hucha, cancelar una venta por una suspensión); un
    // cobro ya contado por su devolución entera no se cuenta dos veces.
    db.partialRefund.groupBy({
      by: ['organizationId'],
      where: { status: { not: 'CANCELLED' }, causedByKorum: false, contribution: { ...charged, OR: [{ refundCause: null }, { refundCause: { notIn: causes } }] } },
      _count: { _all: true }
    })
  ]);
  const counts = new Map<string, EntityRiskCounts>();
  const at = (organizationId: string) => counts.get(organizationId) ?? counts.set(organizationId, { charges: 0, chargebacks: 0, refunds: 0 }).get(organizationId)!;
  for (const row of charges) at(row.organizationId).charges += row._count._all;
  for (const row of chargebacks) at(row.organizationId).chargebacks += row._count._all;
  for (const row of fullRefunds) at(row.organizationId).refunds += row._count._all;
  for (const row of partialRefunds) at(row.organizationId).refunds += row._count._all;
  return counts;
}

export async function checkEntityRiskRates(db: Db, now: Date): Promise<number> {
  const [thresholds, counts] = await Promise.all([loadRiskThresholds(db), loadEntityRiskCounts(db, now)]);
  const active: string[] = [];
  for (const [organizationId, entity] of counts) {
    for (const breach of entityRiskBreaches(entity, thresholds)) {
      const key = `ENTITY_RISK_RATE:${breach.kind}:${organizationId}`;
      active.push(key);
      await raiseAlert(db, { type: 'ENTITY_RISK_RATE', severity: 'WARNING', dedupeKey: key, organizationId, targetType: 'Organization', targetId: organizationId, detail: { ...breach, windowDays: RISK_WINDOW_DAYS } }, now);
    }
  }
  await resolveAlertsNotIn(db, 'ENTITY_RISK_RATE', active, now);
  return active.length;
}
