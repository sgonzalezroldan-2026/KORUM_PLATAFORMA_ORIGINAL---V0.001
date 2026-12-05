import { chargeEstimate, entityChargeAmounts, fixedPartOf, type RefundForCharge } from '@/core/finance/entity-refund-charge';
import { vatIncludedFeeOf } from '@/core/finance/vat';
import { unspentShareCents } from '@/core/ticketing/voucher-lifecycle-rules';
import type { Db } from '@/lib/db';
import { loadGatewayRates } from '@/repositories/gateway-rates.repository';
import { cancellationRefundOf } from '@/services/ticketing/voucher-cancel-refunds';
import { chargedRefundsOf } from './entity-charge';
import { loadRefundFee } from './refund-fee';

/**
 * El aviso del coste antes de cancelar, cambiar la fecha o acortar la validez de unos vales (Sprint 5.20b2, decisión 186), con las mismas cuentas que el cargo
 * (`entityChargeAmounts`) y lo que dice hoy el libro mayor de cada compra:
 *
 * - **Cancelar:** el cargo exacto de la venta si se cancela ahora (lo de las devoluciones ya hechas que paga la entidad más todas las de la cancelación), con el
 *   coste de devolver de hoy.
 * - **Cambiar la fecha o acortar la validez:** no se sabe cuántas personas pedirán su dinero; se enseña lo que costaría, de media, cada compra que lo pida y lo
 *   máximo si lo piden todas.
 *
 * Es un aviso: lo que se cobra de verdad sale del libro mayor cuando nace el cargo.
 */

export interface EntityChargeWarning {
  cancelCents: number;
  purchases: number;
  perPurchaseCents: number;
  maximumCents: number;
}

type InitiativeRef = { id: number; organizationId: string; ticketSubtype: string | null };

/** Las compras vivas de la venta con lo que dice de cada una el libro mayor, leídas una sola vez para los dos avisos. */
async function livePurchases(db: Db, initiative: InitiativeRef) {
  const purchases = await db.contribution.findMany({
    where: { initiativeId: initiative.id, type: 'TICKET', status: 'COMPLETED' },
    orderBy: { id: 'asc' },
    select: { id: true, totalChargedCents: true, gatewayFixedCents: true, voucherNoProduct: true, ticketPass: { select: { quantity: true, checkedInCount: true, revokedAt: true } } }
  });
  if (purchases.length === 0) return { purchases, feeOf: new Map<number | null, number>(), gatewayOf: new Map<number | null, number>(), refundFeeNow: 0, rateFixedCents: 0 };
  const ids = purchases.map((row) => row.id);
  const [payins, gateways, refundFeeNow, rates] = await Promise.all([
    db.ledgerJournal.findMany({ where: { contributionId: { in: ids }, kind: 'PAYIN_TICKET' }, select: { contributionId: true, entries: { select: { account: true, direction: true, amountCents: true } } } }),
    db.ledgerJournal.findMany({ where: { contributionId: { in: ids }, kind: 'GATEWAY_FEE' }, select: { contributionId: true, entries: { select: { account: true, direction: true, amountCents: true } } } }),
    loadRefundFee(db, initiative.organizationId),
    loadGatewayRates(db, initiative.organizationId)
  ]);
  const feeOf = new Map<number | null, number>(payins.map((journal) => [journal.contributionId, vatIncludedFeeOf(journal.entries).grossCents]));
  const gatewayOf = new Map<number | null, number>();
  for (const journal of gateways) gatewayOf.set(journal.contributionId, (gatewayOf.get(journal.contributionId) ?? 0) + journal.entries.filter((entry) => entry.direction === 'DEBIT' && entry.account === 'GATEWAY_FEES_EXPENSE').reduce((sum, entry) => sum + entry.amountCents, 0));
  return { purchases, feeOf, gatewayOf, refundFeeNow, rateFixedCents: rates.fixedCents };
}

/** Lo que costaría a la entidad cada compra viva de la venta si se devolviera hoy: entera o, en unos vales con algo gastado, lo no gastado. */
function liveRefunds(live: Awaited<ReturnType<typeof livePurchases>>, ticketSubtype: string | null, mode: 'CANCEL' | 'CHANGE'): RefundForCharge[] {
  const refunds: RefundForCharge[] = [];
  for (const purchase of live.purchases) {
    const pass = purchase.ticketPass;
    let share: { unspent: number; quantity: number } | null;
    if (ticketSubtype === 'VOUCHER') {
      // Cancelar devuelve lo que diga la cancelación; acortar la validez, lo no gastado de quien aún tenga vales.
      const kind = mode === 'CANCEL' ? cancellationRefundOf(purchase) : pass && pass.revokedAt === null && pass.checkedInCount < pass.quantity ? (pass.checkedInCount === 0 ? 'FULL' : 'UNSPENT') : null;
      share = kind === null ? null : kind === 'FULL' || !pass ? { unspent: 1, quantity: 1 } : { unspent: pass.quantity - pass.checkedInCount, quantity: pass.quantity };
    } else {
      // Un evento cancelado devuelve todas las compras; tras un cambio de fecha, solo puede pedir su dinero quien no ha entrado.
      share = mode === 'CANCEL' || (pass !== null && pass.revokedAt === null && pass.checkedInCount === 0) ? { unspent: 1, quantity: 1 } : null;
    }
    if (share === null) continue;
    const gatewayCents = live.gatewayOf.get(purchase.id) ?? 0;
    const feeGross = live.feeOf.get(purchase.id) ?? 0;
    refunds.push({
      feeGrossCents: unspentShareCents(feeGross, share.unspent, share.quantity),
      gatewayCents,
      gatewayFixedCents: fixedPartOf(purchase.gatewayFixedCents, live.rateFixedCents, gatewayCents),
      chargedCents: purchase.totalChargedCents,
      refundedCents: unspentShareCents(purchase.totalChargedCents, share.unspent, share.quantity),
      refundFeeCents: live.refundFeeNow
    });
  }
  return refunds;
}

/** El aviso de una venta: lo que costaría cancelarla hoy y, si cambia de fecha o acorta la validez, por compra que pida su dinero y como máximo. */
export async function entityChargeWarning(db: Db, initiative: InitiativeRef): Promise<EntityChargeWarning> {
  const [done, live] = await Promise.all([chargedRefundsOf(db, initiative), livePurchases(db, initiative)]);
  const estimate = chargeEstimate(liveRefunds(live, initiative.ticketSubtype, 'CHANGE'));
  return { cancelCents: entityChargeAmounts([...done, ...liveRefunds(live, initiative.ticketSubtype, 'CANCEL')]).totalCents, ...estimate };
}
