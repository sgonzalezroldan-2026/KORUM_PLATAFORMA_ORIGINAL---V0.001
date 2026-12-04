import type { RefundCause } from '@/generated/prisma/enums';
import { vatIncludedLine, vatOnTopLine, type InvoiceLineAmounts } from './invoice-lines';
import type { JournalLine } from './ledger-accounts';
import { assertSafeCents } from './money';
import { ENTITY_CAUSED_REFUND_CAUSES } from './refund-costs';
import { KORUM_VAT_BPS, splitVatIncluded, vatOnTopOf } from './vat';

/**
 * Lo que paga la entidad por las devoluciones que provoca (Sprint 5.20b2; decisiones 63, 69, 70, 179, 180 y 185; Regla 02 §2 y §4). Funciones puras, en
 * céntimos enteros: quien llama lee el libro mayor y la base, y aquí solo se calcula. Las mismas cifras dan el asiento, la factura y el aviso del panel.
 *
 * - **Qué devoluciones:** las que provoca la entidad (cancelar o cambiar la fecha de un evento o de una venta de vales, acortar la validez de unos vales) y las
 *   de quien devuelve sus vales en 14 días (decisión 70, la paga la entidad, que es quien vende). Nunca las que hace KORUM por una suspensión, ni las de una
 *   campaña que no se consigue, ni un cobro que llega tarde.
 * - **Qué paga por cada una:** la gestión devuelta a quien compró, con su IVA dentro, como se cobró; el coste de la pasarela de ese cobro y el de la
 *   devolución, con su IVA encima (decisión 180, como la decisión 173). En una devolución de solo una parte (lo no gastado de unos vales), el fijo de PAYCOMET
 *   entero y su porcentaje en proporción a lo devuelto (decisión 185).
 * - **Una cuota por importe:** la gestión devuelta, la pasarela y el coste de devolver son tres importes, cada uno con su cuota sobre su suma (como las líneas
 *   de una liquidación, que también suman muchos cobros).
 * - **Cómo se cobra (decisión 179):** se descuenta de lo que queda por liquidar de esa venta y el resto queda como deuda de la entidad.
 */

/** Devoluciones enteras que paga la entidad: las que provoca ella o quien compra, sin el rechazo de un comercio (que tiene su propia regla). */
export const CHARGED_REFUND_CAUSES: readonly RefundCause[] = ENTITY_CAUSED_REFUND_CAUSES.filter((cause) => cause !== 'SPONSOR_REJECTED');

/** Devoluciones de lo no gastado de unos vales que paga la entidad: la de una venta que cancela ella y la de la validez que acorta. */
export const CHARGED_PARTIAL_REASONS = ['VOUCHER_SALE_CANCELLED', 'VOUCHER_VALIDITY_SHORTENED'] as const;

/** ¿Paga la entidad esta devolución de lo no gastado? Nunca la que provoca KORUM (una venta cancelada al devolver el dinero de una suspensión). */
export const isChargedPartialRefund = (refund: { reason: string; causedByKorum: boolean }): boolean => !refund.causedByKorum && (CHARGED_PARTIAL_REASONS as readonly string[]).includes(refund.reason);

/** Una devolución que paga la entidad, con lo que dice el libro mayor de su cobro. */
export interface RefundForCharge {
  /** Gastos de gestión digital devueltos a quien compró: base y cuota, como se cobraron. */
  feeGrossCents: number;
  /** Coste de PAYCOMET del cobro entero, tal como se asentó al cobrarlo. */
  gatewayCents: number;
  /** Su parte fija (`fixedPartOf`). */
  gatewayFixedCents: number;
  /** Lo cobrado y lo devuelto: iguales en una devolución entera. */
  chargedCents: number;
  refundedCents: number;
  /** Coste de PAYCOMET por esta devolución: el asentado al confirmarse o, si aún no se ha confirmado, el del motor de reglas. */
  refundFeeCents: number;
}

/**
 * La parte fija del coste de PAYCOMET de un cobro: la que guardó al cobrarlo o, en un cobro anterior al Sprint 5.20b2, la de la tarifa vigente de su entidad.
 * Nunca más que el coste asentado: lo que pasa de él no existió.
 */
export function fixedPartOf(stored: number | null, tariffFixedCents: number, gatewayCents: number): number {
  return Math.max(0, Math.min(stored ?? tariffFixedCents, gatewayCents));
}

/** El coste de la pasarela de lo devuelto: el cobro entero, o el fijo entero y el porcentaje en proporción a lo devuelto (decisión 185). */
export function refundGatewayCents(refund: Pick<RefundForCharge, 'gatewayCents' | 'gatewayFixedCents' | 'chargedCents' | 'refundedCents'>): number {
  assertSafeCents(refund.gatewayCents, 'coste de la pasarela');
  if (refund.gatewayCents <= 0 || refund.refundedCents <= 0) return 0;
  if (refund.refundedCents >= refund.chargedCents) return refund.gatewayCents;
  const fixed = Math.min(refund.gatewayFixedCents, refund.gatewayCents);
  const percentage = refund.gatewayCents - fixed;
  const share = Number((BigInt(percentage) * BigInt(refund.refundedCents) * 2n + BigInt(refund.chargedCents)) / (BigInt(refund.chargedCents) * 2n));
  return fixed + Math.min(percentage, share);
}

/** El cargo a la entidad, en sus tres importes y con su IVA. La gestión lleva el IVA dentro; la pasarela y el coste de devolver, encima. */
export interface EntityChargeAmounts {
  refunds: number;
  /** Gestión devuelta con su IVA dentro, y esa cuota. */
  digitalFeeCents: number;
  digitalFeeVatCents: number;
  /** Pasarela de lo devuelto, sin IVA, y su IVA encima. */
  gatewayCents: number;
  gatewayVatCents: number;
  /** Coste de las devoluciones, sin IVA, y su IVA encima. */
  refundCostCents: number;
  refundCostVatCents: number;
  totalCents: number;
}

export const NO_ENTITY_CHARGE: EntityChargeAmounts = Object.freeze({ refunds: 0, digitalFeeCents: 0, digitalFeeVatCents: 0, gatewayCents: 0, gatewayVatCents: 0, refundCostCents: 0, refundCostVatCents: 0, totalCents: 0 });

/** Suma las devoluciones y pone a cada importe su cuota, una sola vez. */
export function entityChargeAmounts(refunds: readonly RefundForCharge[]): EntityChargeAmounts {
  let digitalFeeCents = 0;
  let gatewayCents = 0;
  let refundCostCents = 0;
  for (const refund of refunds) {
    digitalFeeCents += assertSafeCents(refund.feeGrossCents, 'gestión devuelta');
    gatewayCents += refundGatewayCents(refund);
    refundCostCents += assertSafeCents(refund.refundFeeCents, 'coste de la devolución');
  }
  if (digitalFeeCents < 0 || refundCostCents < 0) throw new RangeError('Un cargo a la entidad no puede tener importes negativos.');
  const digitalFeeVatCents = splitVatIncluded(digitalFeeCents).vatCents;
  const gatewayVatCents = vatOnTopOf(gatewayCents);
  const refundCostVatCents = vatOnTopOf(refundCostCents);
  const totalCents = assertSafeCents(digitalFeeCents + gatewayCents + gatewayVatCents + refundCostCents + refundCostVatCents, 'cargo a la entidad');
  return { refunds: refunds.length, digitalFeeCents, digitalFeeVatCents, gatewayCents, gatewayVatCents, refundCostCents, refundCostVatCents, totalCents };
}

/** Cuánto del cargo se descuenta de lo que queda por liquidar de la venta y cuánto queda como deuda de la entidad (decisión 179). */
export function settleEntityCharge(totalCents: number, availableCents: number): { deductedCents: number; debtCents: number } {
  assertSafeCents(totalCents, 'cargo a la entidad');
  const deductedCents = Math.max(0, Math.min(totalCents, availableCents));
  return { deductedCents, debtCents: totalCents - deductedCents };
}

/**
 * El asiento del cargo: la entidad lo debe entero a KORUM (`ORG_CHARGES_RECEIVABLE`) y KORUM recupera cada importe con su cuota: la gestión en su cuenta de
 * siempre, la pasarela con la de la línea de la pasarela y el coste de devolver en la suya. Lo que se descuenta de la venta se cobra en el asiento de su
 * liquidación (`payoutApprovalLines`). Sin apuntes a cero.
 */
export function entityChargeLines(organizationId: string, amounts: EntityChargeAmounts): JournalLine[] {
  if (amounts.totalCents <= 0) return [];
  const credit = (account: JournalLine['account'], amountCents: number): JournalLine[] => (amountCents > 0 ? [{ account, direction: 'CREDIT', amountCents, organizationId }] : []);
  return [
    { account: 'ORG_CHARGES_RECEIVABLE', direction: 'DEBIT', amountCents: amounts.totalCents, organizationId },
    ...credit('KORUM_REVENUE_TICKET_FEE', amounts.digitalFeeCents - amounts.digitalFeeVatCents),
    ...credit('TAX_PAYABLE_VAT', amounts.digitalFeeVatCents),
    ...credit('GATEWAY_FEES_RECOVERED', amounts.gatewayCents),
    ...credit('TAX_PAYABLE_VAT', amounts.gatewayVatCents),
    ...credit('REFUND_FEES_RECOVERED', amounts.refundCostCents),
    ...credit('TAX_PAYABLE_VAT', amounts.refundCostVatCents)
  ];
}

/** Las líneas de su factura completa: las mismas bases y cuotas que el asiento, sin las que valen 0. */
export function entityChargeInvoiceLines(amounts: EntityChargeAmounts): InvoiceLineAmounts[] {
  const lines: InvoiceLineAmounts[] = [];
  if (amounts.digitalFeeCents > 0) lines.push(vatIncludedLine('REFUNDED_DIGITAL_FEE', amounts.digitalFeeCents));
  if (amounts.gatewayCents > 0) lines.push(vatOnTopLine('REFUNDED_GATEWAY_FEE', amounts.gatewayCents, KORUM_VAT_BPS));
  if (amounts.refundCostCents > 0) lines.push(vatOnTopLine('REFUND_COST', amounts.refundCostCents, KORUM_VAT_BPS));
  return lines;
}

/** Los importes guardados de un cargo ya nacido, en la misma forma. */
export const amountsOfCharge = (charge: EntityChargeAmounts): EntityChargeAmounts => ({
  refunds: charge.refunds,
  digitalFeeCents: charge.digitalFeeCents,
  digitalFeeVatCents: charge.digitalFeeVatCents,
  gatewayCents: charge.gatewayCents,
  gatewayVatCents: charge.gatewayVatCents,
  refundCostCents: charge.refundCostCents,
  refundCostVatCents: charge.refundCostVatCents,
  totalCents: charge.totalCents
});

/**
 * Aviso antes de cambiar la fecha o acortar la validez (decisión 186): lo que costaría, de media, cada compra que pida su devolución y lo máximo si la piden
 * todas. Antes de cancelar se enseña el cargo exacto (`entityChargeAmounts` de lo que se devolvería).
 */
export function chargeEstimate(refunds: readonly RefundForCharge[]): { purchases: number; perPurchaseCents: number; maximumCents: number } {
  const { totalCents } = entityChargeAmounts(refunds);
  return { purchases: refunds.length, perPurchaseCents: refunds.length > 0 ? Math.round(totalCents / refunds.length) : 0, maximumCents: totalCents };
}
