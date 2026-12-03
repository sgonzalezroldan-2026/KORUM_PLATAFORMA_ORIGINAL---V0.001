import type { InvoiceLineKind, LedgerAccount } from '@/generated/prisma/enums';
import { bpsOf } from './money';
import { KORUM_VAT_BPS, splitVatIncluded } from './vat';

/**
 * Líneas de las facturas de KORUM (Sprint 5.20b; skill korum-fiscal-invoicing §2; Regla 02 §11). Funciones puras, en céntimos enteros.
 *
 * **La factura sigue al libro:** cada línea es un importe del libro mayor con su propia cuota de IVA (una cuota por importe, nunca sobre la suma), así que la
 * factura cuadra al céntimo con su asiento. Una rectificativa es por diferencias: sus líneas llevan en negativo lo que el libro deshizo.
 */

export interface InvoiceLineAmounts {
  kind: InvoiceLineKind;
  baseAmountCents: number;
  taxRateBps: number;
  taxAmountCents: number;
  totalAmountCents: number;
}

export interface InvoiceTotals {
  baseAmountCents: number;
  taxAmountCents: number;
  totalAmountCents: number;
}

/** Línea de un importe que lleva el IVA dentro (comisión, mantenimiento, pasarela, Gastos de gestión digital, gestión de Mi Hucha): la misma partición que su asiento. */
export function vatIncludedLine(kind: InvoiceLineKind, grossCents: number): InvoiceLineAmounts {
  const { baseCents, vatCents } = splitVatIncluded(grossCents);
  return { kind, baseAmountCents: baseCents, taxRateBps: KORUM_VAT_BPS, taxAmountCents: vatCents, totalAmountCents: grossCents };
}

/** Línea de la gestión de un comercio, con el IVA encima de la base (Sprint 3.5): la que el comercio pagó. */
export function vatOnTopLine(kind: InvoiceLineKind, baseCents: number, taxRateBps: number): InvoiceLineAmounts {
  const taxAmountCents = bpsOf(baseCents, taxRateBps);
  return { kind, baseAmountCents: baseCents, taxRateBps, taxAmountCents, totalAmountCents: baseCents + taxAmountCents };
}

/** Lo que KORUM retiene de una liquidación, con el IVA dentro de cada importe: los mismos tres que `payoutApprovalLines` abona a sus cuentas. */
export interface PayoutRetained {
  bracketFeeCents: number;
  maintFeeCents: number;
  gatewayInGoalCents: number;
}

/** Las líneas de la factura completa de una liquidación a la entidad (decisión 50): una por importe retenido, sin las que valen 0. */
export function payoutInvoiceLines(retained: PayoutRetained): InvoiceLineAmounts[] {
  const parts: Array<[InvoiceLineKind, number]> = [
    ['BRACKET_FEE', retained.bracketFeeCents],
    ['MAINTENANCE_FEE', retained.maintFeeCents],
    ['GATEWAY_FEE', retained.gatewayInGoalCents]
  ];
  return parts.filter(([, gross]) => gross > 0).map(([kind, gross]) => vatIncludedLine(kind, gross));
}

export function totalsOf(lines: ReadonlyArray<Pick<InvoiceLineAmounts, 'baseAmountCents' | 'taxAmountCents' | 'totalAmountCents'>>): InvoiceTotals {
  return lines.reduce<InvoiceTotals>(
    (sum, line) => ({ baseAmountCents: sum.baseAmountCents + line.baseAmountCents, taxAmountCents: sum.taxAmountCents + line.taxAmountCents, totalAmountCents: sum.totalAmountCents + line.totalAmountCents }),
    { baseAmountCents: 0, taxAmountCents: 0, totalAmountCents: 0 }
  );
}

/** Las mismas líneas en negativo, solo con sus importes (nunca el `id` ni la factura de una fila leída): la rectificativa que anula una factura entera. */
export const negatedLines = (lines: readonly InvoiceLineAmounts[]): InvoiceLineAmounts[] =>
  lines.map((line) => ({ kind: line.kind, baseAmountCents: -line.baseAmountCents, taxRateBps: line.taxRateBps, taxAmountCents: -line.taxAmountCents, totalAmountCents: -line.totalAmountCents }));

/** Cuentas de la gestión que KORUM cobra con el IVA dentro en una compra, y la línea de factura de cada una. */
export const PURCHASE_FEE_KIND: Readonly<Partial<Record<LedgerAccount, InvoiceLineKind>>> = { KORUM_REVENUE_TICKET_FEE: 'DIGITAL_FEE', KORUM_REVENUE_TOPUP_FEE: 'PLEDGE_FEE' };

/** Lo que dicen el libro o las facturas de una compra: base y cuota netas (lo cobrado menos lo deshecho). */
export interface NetVat {
  baseCents: number;
  vatCents: number;
}

export type PurchaseInvoiceStep =
  | { action: 'NONE' }
  /** Primera factura simplificada de la compra: lo que el libro dice que cobró KORUM. */
  | { action: 'ISSUE'; line: InvoiceLineAmounts }
  /** Rectificativa por diferencias de la simplificada: lo que el libro deshizo (o volvió a sumar) desde lo ya facturado. */
  | { action: 'RECTIFY'; line: InvoiceLineAmounts };

/**
 * Qué factura toca para que lo facturado de una compra coincida con su libro mayor. La primera simplificada solo sale si quien llama puede emitirla (el cobro, o
 * un reintento de uno que no pudo): una compra anterior al Sprint 5.20b no tiene simplificada y lo que se deshaga de ella no lleva rectificativa.
 */
export function purchaseInvoiceStep(kind: InvoiceLineKind, ledger: NetVat, invoiced: NetVat, hasInvoice: boolean, mayIssue: boolean): PurchaseInvoiceStep {
  const baseDelta = ledger.baseCents - invoiced.baseCents;
  const vatDelta = ledger.vatCents - invoiced.vatCents;
  if (baseDelta === 0 && vatDelta === 0) return { action: 'NONE' };
  const line = (base: number, vat: number): InvoiceLineAmounts => ({ kind, baseAmountCents: base, taxRateBps: KORUM_VAT_BPS, taxAmountCents: vat, totalAmountCents: base + vat });
  if (!hasInvoice) {
    if (!mayIssue || ledger.baseCents <= 0 || ledger.vatCents < 0) return { action: 'NONE' };
    return { action: 'ISSUE', line: line(ledger.baseCents, ledger.vatCents) };
  }
  // Una rectificativa nunca deja lo facturado en negativo ni la cuota con otro signo que la base (la base de datos tampoco lo admite). Cada paso del libro parte
  // un importe positivo con 21/121, así que su diferencia lleva el mismo signo en base y cuota; si no, no se emite nada antes que frenar el dinero.
  if (ledger.baseCents < 0 || ledger.vatCents < 0 || baseDelta + vatDelta === 0 || baseDelta * vatDelta < 0) return { action: 'NONE' };
  return { action: 'RECTIFY', line: line(baseDelta, vatDelta) };
}
