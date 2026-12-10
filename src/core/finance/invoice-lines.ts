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

/**
 * Lo que KORUM retiene de una liquidación, con el IVA dentro de cada importe: los mismos tres que `payoutApprovalLines` abona a sus cuentas. `bracketFeeCents`
 * es la comisión **entera**; si lleva la bonificación del Auto-Impulso (Sprint 5.21, decisión 81), `selfBoostCents` dice cuánto, y el asiento abona la comisión
 * rebajada. Opcional: una factura pendiente de antes del sprint guardó lo retenido sin ella.
 */
export interface PayoutRetained {
  bracketFeeCents: number;
  selfBoostCents?: number;
  maintFeeCents: number;
  gatewayInGoalCents: number;
}

/**
 * La línea de la bonificación del Auto-Impulso (decisiones 81 y 237): en negativo, la diferencia entre la comisión rebajada y la entera, base con base y cuota con
 * cuota. Así la comisión y la bonificación suman lo mismo que el apunte del asiento (la base y la cuota de `comisión − bonificación`) y el IVA queda solo sobre lo
 * que KORUM cobra.
 */
export function selfBoostDiscountLine(bracketFeeCents: number, selfBoostCents: number): InvoiceLineAmounts {
  if (!Number.isSafeInteger(selfBoostCents) || selfBoostCents <= 0 || selfBoostCents > bracketFeeCents) throw new RangeError(`La bonificación del Auto-Impulso (${selfBoostCents}) tiene que estar entre 1 céntimo y la comisión (${bracketFeeCents}).`);
  const whole = splitVatIncluded(bracketFeeCents);
  const kept = splitVatIncluded(bracketFeeCents - selfBoostCents);
  return { kind: 'SELF_BOOST_DISCOUNT', baseAmountCents: kept.baseCents - whole.baseCents, taxRateBps: KORUM_VAT_BPS, taxAmountCents: kept.vatCents - whole.vatCents, totalAmountCents: -selfBoostCents };
}

/**
 * Las líneas de la factura completa de una liquidación a la entidad (decisión 50): una por importe retenido, sin las que valen 0, y la bonificación del
 * Auto-Impulso justo debajo de la comisión. Sin nada que cobrar al final (una bonificación que se lleva toda la comisión, sin mantenimiento ni pasarela), no hay
 * factura: ninguna línea.
 */
export function payoutInvoiceLines(retained: PayoutRetained): InvoiceLineAmounts[] {
  const selfBoostCents = retained.selfBoostCents ?? 0;
  const lines: InvoiceLineAmounts[] = [];
  if (retained.bracketFeeCents > 0) lines.push(vatIncludedLine('BRACKET_FEE', retained.bracketFeeCents));
  if (selfBoostCents > 0) lines.push(selfBoostDiscountLine(retained.bracketFeeCents, selfBoostCents));
  if (retained.maintFeeCents > 0) lines.push(vatIncludedLine('MAINTENANCE_FEE', retained.maintFeeCents));
  if (retained.gatewayInGoalCents > 0) lines.push(vatIncludedLine('GATEWAY_FEE', retained.gatewayInGoalCents));
  return totalsOf(lines).totalAmountCents > 0 ? lines : [];
}

/**
 * Comprueba las líneas de una factura completa (no rectificativa): todas en positivo salvo la bonificación del Auto-Impulso (decisión 237), que va justo debajo
 * de una comisión por tramos, no la supera y lleva base y cuota en negativo; el total queda en positivo. Devuelve el motivo del rechazo, o `null`.
 */
export function completeInvoiceLinesProblem(lines: readonly InvoiceLineAmounts[]): string | null {
  if (lines.length === 0) return 'Una factura completa lleva al menos una línea.';
  for (const [index, line] of lines.entries()) {
    if (line.kind !== 'SELF_BOOST_DISCOUNT') {
      if (line.totalAmountCents <= 0) return 'Una factura completa solo lleva importes positivos, salvo la bonificación del Auto-Impulso.';
      continue;
    }
    const fee = index > 0 ? lines[index - 1] : undefined;
    if (!fee || fee.kind !== 'BRACKET_FEE') return 'La bonificación del Auto-Impulso va justo debajo de la comisión por tramos.';
    if (line.totalAmountCents >= 0 || line.baseAmountCents > 0 || line.taxAmountCents > 0) return 'La bonificación del Auto-Impulso va en negativo.';
    if (fee.totalAmountCents + line.totalAmountCents < 0 || fee.baseAmountCents + line.baseAmountCents < 0 || fee.taxAmountCents + line.taxAmountCents < 0) return 'La bonificación del Auto-Impulso no puede pasar de la comisión.';
  }
  return totalsOf(lines).totalAmountCents > 0 ? null : 'Una factura completa tiene un total positivo.';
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
