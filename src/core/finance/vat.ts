import type { LedgerAccount } from '@/generated/prisma/enums';
import type { JournalLine } from './ledger-accounts';
import { assertSafeCents, bpsOf } from './money';

/**
 * IVA incluido en los ingresos de KORUM (Sprint 5.20a, decisión 21; Regla 02 §11; skill korum-fiscal-invoicing §1). Funciones puras, en céntimos enteros.
 *
 * La comisión por tramos, el mantenimiento, la línea de la pasarela que KORUM retiene al liquidar (decisiones 50 y 161; en lo publicado desde el Sprint 5.20a2
 * esa línea lleva además el IVA de PAYCOMET encima, `vatOnTopOf`, decisión 173), los «Gastos de gestión digital» y la gestión de Mi Hucha llevan el 21 %
 * **dentro** del importe que se muestra y se cobra: nadie paga más por la comisión, el mantenimiento ni las gestiones (salvo la línea de la pasarela de lo
 * publicado desde el Sprint 5.20a2, que paga su IVA, decisión 173). En el libro mayor, cada uno de esos importes se parte en su base (la cuenta de ingreso) y
 * su cuota (`TAX_PAYABLE_VAT`), en el mismo asiento.
 *
 * - **Unidad de redondeo:** una cuota por cada importe que se abona (`Math.round(importe × 21 / 121)`), nunca sobre la suma de varios. La factura del Sprint
 *   5.20b debe cuadrar al céntimo con su asiento, así que redondea igual.
 * - **Sin IVA:** la aportación voluntaria a KORUM (decisión 22) y el Auto-Impulso. La gestión de comercios lleva su IVA **encima** (`SPONSOR_FEE_VAT_BPS`).
 */

/** Tipo general del IVA, en puntos básicos. */
export const KORUM_VAT_BPS = 2100;

/** Divisor de la cuota de un importe con el IVA dentro (121 de cada 100 + 21), y su doble para redondear al céntimo más cercano. */
const VAT_RATE = BigInt(KORUM_VAT_BPS);
const VAT_DIVISOR = BigInt(10_000 + KORUM_VAT_BPS);

export interface VatSplit {
  /** Base imponible: lo que es ingreso de KORUM. */
  baseCents: number;
  /** Cuota de IVA repercutido. */
  vatCents: number;
}

/**
 * Parte un importe con el IVA dentro en base y cuota: `cuota = Math.round(importe × 21 / 121)` y `base = importe − cuota`, así que `base + cuota === importe`
 * siempre. Con enteros grandes para no pasar por coma flotante; el divisor es impar, así que nunca hay un medio céntimo exacto que redondear.
 */
export function splitVatIncluded(grossCents: number): VatSplit {
  assertSafeCents(grossCents, 'importe con IVA');
  if (grossCents < 0) throw new RangeError(`Un importe con IVA incluido no puede ser negativo, recibido: ${grossCents}`);
  if (grossCents === 0) return { baseCents: 0, vatCents: 0 };
  const vatCents = Number((BigInt(grossCents) * VAT_RATE * 2n + VAT_DIVISOR) / (VAT_DIVISOR * 2n));
  return { baseCents: grossCents - vatCents, vatCents };
}

/** La base de un importe con el IVA dentro: lo que cuenta como ingreso de KORUM en el BI y en las alertas. */
export const withoutVat = (grossCents: number): number => splitVatIncluded(grossCents).baseCents;

/** La cuota de un importe con el IVA dentro. */
export const vatOf = (grossCents: number): number => splitVatIncluded(grossCents).vatCents;

/** Cuentas de ingreso que se cobran junto a una donación o una entrada con el IVA dentro: Gastos de gestión digital y gestión de Mi Hucha. */
export const VAT_INCLUDED_FEE_ACCOUNTS: readonly LedgerAccount[] = ['KORUM_REVENUE_TICKET_FEE', 'KORUM_REVENUE_TOPUP_FEE'];

/**
 * Los apuntes al haber de un ingreso de KORUM con el IVA dentro: la base en su cuenta y la cuota en `TAX_PAYABLE_VAT`, uno detrás del otro. Un importe de 0 no
 * deja ningún apunte y una cuota de 0 (un importe de 1 o 2 céntimos) tampoco deja el suyo: el libro no admite apuntes a cero.
 */
export function vatIncludedRevenueLines(account: LedgerAccount, grossCents: number, organizationId: string): JournalLine[] {
  if (grossCents <= 0) return [];
  const { baseCents, vatCents } = splitVatIncluded(grossCents);
  const lines: JournalLine[] = [{ account, direction: 'CREDIT', amountCents: baseCents, organizationId }];
  if (vatCents > 0) lines.push({ account: 'TAX_PAYABLE_VAT', direction: 'CREDIT', amountCents: vatCents, organizationId });
  return lines;
}

/**
 * Lo que KORUM cobró para sí con el IVA dentro en un cobro (Gastos de gestión digital o gestión de Mi Hucha), leído de los apuntes al haber de su asiento:
 * la base y, si el cobro ya la separó, la cuota. Un cobro anterior al Sprint 5.20a no tiene cuota: su gestión entera está en la cuenta de ingreso.
 * En un cobro de una donación o de una entrada toda la cuota es de esa gestión (la aportación voluntaria no lleva IVA).
 */
export function vatIncludedFeeOf(payinLines: ReadonlyArray<Pick<JournalLine, 'account' | 'direction' | 'amountCents'>>): VatSplit & { grossCents: number } {
  const credited = (accounts: readonly LedgerAccount[]) => payinLines.filter((line) => line.direction === 'CREDIT' && accounts.includes(line.account)).reduce((total, line) => total + line.amountCents, 0);
  const baseCents = credited(VAT_INCLUDED_FEE_ACCOUNTS);
  const vatCents = baseCents > 0 ? credited(['TAX_PAYABLE_VAT']) : 0;
  return { baseCents, vatCents, grossCents: baseCents + vatCents };
}

/**
 * El IVA que se suma **encima** de un coste que KORUM vuelve a facturar (Sprint 5.20a2, decisión 173): la pasarela de PAYCOMET. PAYCOMET le cobra a KORUM, KORUM se
 * lo factura a la entidad y Hacienda se queda el 21 % de lo facturado: para que KORUM ni gane ni pierda, la campaña paga el coste más su IVA
 * (`Math.round(coste × 21 / 100)`, la mitad hacia arriba). Así la base de la línea (`withoutVat`) vuelve a cubrir el coste.
 */
export const vatOnTopOf = (costCents: number): number => bpsOf(costCents, KORUM_VAT_BPS);

/** Un coste con su IVA encima: lo que paga la campaña por la pasarela desde la decisión 173. */
export const withVatOnTop = (costCents: number): number => costCents + vatOnTopOf(costCents);

/** La gestión que KORUM cobró en un cobro, leída de su asiento: la cuenta de ingreso, su base y su cuota. `null` si el cobro no la llevaba. */
export interface PayinFee {
  account: LedgerAccount;
  baseCents: number;
  vatCents: number;
}

/**
 * La gestión de un cobro para deshacerla con él (Sprint 5.20b): la de una compra o un cobro de Mi Hucha lleva el IVA dentro (`vatIncludedFeeOf`); la de un comercio,
 * encima, en `KORUM_REVENUE_SPONSOR_FEE` (en su cobro, toda la cuota de `TAX_PAYABLE_VAT` es la de esa gestión; el IVA de la entidad va a `SPONSOR_ENTITY_VAT`).
 */
export function feeOfPayin(type: string, payinLines: ReadonlyArray<Pick<JournalLine, 'account' | 'direction' | 'amountCents'>>): PayinFee | null {
  const credited = (account: LedgerAccount) => payinLines.filter((line) => line.direction === 'CREDIT' && line.account === account).reduce((total, line) => total + line.amountCents, 0);
  if (type === 'SPONSORSHIP') {
    const baseCents = credited('KORUM_REVENUE_SPONSOR_FEE');
    return baseCents > 0 ? { account: 'KORUM_REVENUE_SPONSOR_FEE', baseCents, vatCents: credited('TAX_PAYABLE_VAT') } : null;
  }
  const account = VAT_INCLUDED_FEE_ACCOUNTS.find((candidate) => credited(candidate) > 0);
  if (!account) return null;
  const { baseCents, vatCents } = vatIncludedFeeOf(payinLines);
  return { account, baseCents, vatCents };
}
