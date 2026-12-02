import { evaluateMaintenanceCapShutoff, gatewayChargeCostCents } from '@/core/finance/tco.service';
import { withoutVat } from '@/core/finance/vat';
import { MAX_VOUCHERS_PER_ORDER, voucherCharge, voucherFeeMarginCents } from '@/core/ticketing/voucher-rules';
import type { StudioContext } from './studio-board';
import { endOfDayInMadrid, latestVoucherValidOn, voucherValidMaxDay, type StudioDraft } from './studio-draft';

/**
 * Pizarra de una venta de vales en el Estudio (Sprint 5.14b; decisión 32 y las del promotor del 2026-11-19 y del 2026-11-20). Función pura: la pantalla la llama en
 * cada pulsación y el servidor al guardar y al publicar, con la tarifa de vales de la entidad que lee él mismo. Las fórmulas de cada compra son las del motor
 * (`voucherCharge`), así que la pizarra, la ficha y el cobro dicen lo mismo.
 *
 * - **Unidades:** el tope o, sin tope, el objetivo orientativo de vales (que no limita la venta).
 * - **Gastos de gestión digital por compra**, no por vale. Cuántas compras habrá no se sabe: en `INC` la meta usa el **peor neto por vale** de cualquier compra
 *   posible (de 1 a `MAX_VOUCHERS_PER_ORDER` vales, redondeado hacia abajo), así que es lo mínimo que recibe la entidad si se vende todo, se compre como se compre.
 *   Con un fijo por compra el peor caso es casi siempre la compra de un vale; sin fijo, el redondeo del porcentaje puede hacer que una compra de varios deje un
 *   céntimo menos por vale (auditoría financiera del 5.14b). En `ADD` los gastos van aparte y la meta es el precio de todos los vales.
 * - **Pasarela cubierta:** la gestión debe pagar la pasarela en toda compra posible (de 1 a `MAX_VOUCHERS_PER_ORDER` vales), con el modo real de la venta; si
 *   no, la venta no se publica (Sprint 5.18b, decisiones 74 y 147).
 */

export interface VoucherBoard {
  kind: 'VOUCHER';
  /** `true` con tope; `false` si `units` es el objetivo orientativo. */
  capped: boolean;
  /** Vales del tope o del objetivo. */
  units: number;
  /** Precio de todos esos vales. */
  grossCents: number;
  /** Gastos de gestión digital de una compra de 1 vale y lo que paga quien la hace. */
  feeOneCents: number;
  buyerOneCents: number;
  /** La compra más grande: `MAX_VOUCHERS_PER_ORDER` vales. */
  largestQuantity: number;
  feeLargestCents: number;
  /** Gastos de gestión: lo máximo que pueden sumar los vales del tope u objetivo (`maxDigitalFeesCents`). Pasarela: si cada vale fuera una compra. */
  totalDigitalFeesCents: number;
  totalGatewayCostCents: number;
  maintFeeCents: number;
  maintShortfallCents: number;
  /** Lo que se queda la entidad si se venden todos los vales, descontado el mantenimiento (al menos esto en `INC`). */
  netCents: number;
  /** Lo que entra en la hucha si se venden todos los vales: la meta de la venta. */
  goalCents: number;
  /** Margen de KORUM en la compra de 1 vale (la pasarela sobre lo cobrado), para el aviso. */
  marginOneCents: number;
  /** El peor margen de KORUM entre todas las compras posibles, con el modo real de la venta (Sprint 5.18b). */
  worstMarginCents: number;
  /** Los Gastos de gestión digital pagan PAYCOMET con margen positivo en toda compra posible: si no, no se publica (decisiones 74 y 147). */
  isGatewayCovered: boolean;
}

/** Vales con los que se calcula la venta: el tope o, sin él, el objetivo. */
export const voucherUnits = (draft: Pick<StudioDraft, 'voucherCapped' | 'ticketMax' | 'voucherTargetCount'>): number => (draft.voucherCapped ? draft.ticketMax : draft.voucherTargetCount);

/** Una compra de `quantity` vales con la tarifa de la entidad, o `null` si con estos datos no hay compra posible (precio a cero). */
function chargeOf(context: StudioContext, draft: StudioDraft, quantity: number) {
  if (draft.ticketPriceCents <= 0) return null;
  return voucherCharge({ priceCents: draft.ticketPriceCents, quantity, feeMode: draft.ticketFeeMode, fee: context.voucherFee });
}

/** El menor importe por vale (en céntimos enteros, hacia abajo) que llega a la hucha en cualquier compra de 1 a `MAX_VOUCHERS_PER_ORDER` vales. */
function worstNetPerVoucherCents(context: StudioContext, draft: StudioDraft): number {
  if (draft.ticketPriceCents <= 0) return 0;
  let worst = draft.ticketPriceCents;
  for (let quantity = 1; quantity <= MAX_VOUCHERS_PER_ORDER; quantity += 1) {
    const charge = chargeOf(context, draft, quantity);
    if (charge) worst = Math.min(worst, Math.floor(charge.amountCents / quantity));
  }
  return worst;
}

/**
 * Lo máximo que pueden sumar los Gastos de gestión digital de `units` vales, se compren como se compren (Sprint 5.18, auditoría financiera): con un fijo por compra
 * suele ser un vale por compra, pero sin fijo el redondeo del porcentaje puede hacer que una compra de varios pague más que la suma por unidad. Es una mochila sin
 * límite de piezas (1 a `MAX_VOUCHERS_PER_ORDER` vales por compra): hasta M² vales se calcula entera; por encima, el óptimo usa casi solo la compra de mejor gasto
 * por vale (de cualquier grupo de p compras de otro tamaño se puede quitar un trozo que sume un múltiplo de p), así que se añaden esas y se calcula el resto.
 */
export function maxDigitalFeesCents(context: StudioContext, draft: StudioDraft, units: number): number {
  if (units <= 0 || draft.ticketPriceCents <= 0) return 0;
  const largest = Math.min(MAX_VOUCHERS_PER_ORDER, units);
  const fees = [0];
  for (let quantity = 1; quantity <= largest; quantity += 1) fees.push(chargeOf(context, draft, quantity)?.serviceFeeCents ?? 0);
  let bestSize = 1;
  for (let quantity = 2; quantity <= largest; quantity += 1) if (fees[quantity]! * bestSize > fees[bestSize]! * quantity) bestSize = quantity;
  const square = MAX_VOUCHERS_PER_ORDER * MAX_VOUCHERS_PER_ORDER;
  const repeats = units > square ? Math.floor((units - square) / bestSize) : 0;
  const rest = units - repeats * bestSize;
  const best = new Array<number>(rest + 1).fill(0);
  for (let n = 1; n <= rest; n += 1) {
    let value = 0;
    for (let quantity = 1; quantity <= Math.min(largest, n); quantity += 1) value = Math.max(value, fees[quantity]! + best[n - quantity]!);
    best[n] = value;
  }
  return repeats * fees[bestSize]! + best[rest]!;
}

/**
 * El peor margen de KORUM en cualquier compra posible (de 1 a `MAX_VOUCHERS_PER_ORDER` vales) con el modo **real** de la venta (Sprint 5.18b, decisiones 74 y 147):
 * los Gastos de gestión digital que se retienen, sin su IVA (decisión 164), menos PAYCOMET sobre lo que se cobra de verdad (`importe + gestión` en `ADD`; el importe en `INC`, con la gestión
 * dentro y nunca más que el importe). Se recorren todas las compras porque el redondeo del porcentaje puede dejar una intermedia un céntimo por debajo de las
 * de los extremos. `null` si sin precio no hay compra que medir.
 */
export function worstVoucherMarginCents(context: StudioContext, draft: StudioDraft): number | null {
  if (draft.ticketPriceCents <= 0) return null;
  let worst: number | null = null;
  for (let quantity = 1; quantity <= MAX_VOUCHERS_PER_ORDER; quantity += 1) {
    const charge = chargeOf(context, draft, quantity);
    if (!charge) continue;
    const margin = withoutVat(charge.serviceFeeCents) - (charge.totalChargedCents > 0 ? gatewayChargeCostCents(charge.totalChargedCents, context.gateway) : 0);
    worst = worst === null ? margin : Math.min(worst, margin);
  }
  return worst;
}

/** `maintFeeCents` fija el mantenimiento de una venta ya publicada, que no se recalcula. */
export function computeVoucherBoard(context: StudioContext, draft: StudioDraft, frozenMaintFeeCents?: number): VoucherBoard {
  const units = voucherUnits(draft);
  const one = chargeOf(context, draft, 1);
  const largest = chargeOf(context, draft, MAX_VOUCHERS_PER_ORDER);
  const feeOneCents = one?.serviceFeeCents ?? 0;
  const grossCents = draft.ticketPriceCents * units;
  const netPerVoucherCents = worstNetPerVoucherCents(context, draft);
  const goalCents = netPerVoucherCents * units;
  const maintFeeCents =
    frozenMaintFeeCents ??
    (grossCents > 0
      ? evaluateMaintenanceCapShutoff({ active: context.maint.active, perInitCents: context.maint.perInitCents, annualCapCents: context.maint.annualCapCents, alreadyChargedOrReservedCents: context.maint.paidCents }).maintFeeCents
      : 0);
  const oneMargin = one ? voucherFeeMarginCents(one.grossCents, context.voucherFee, context.gateway) : null;
  const worstMargin = worstVoucherMarginCents(context, draft);
  const gatewayOneCents = one && one.totalChargedCents > 0 ? gatewayChargeCostCents(one.totalChargedCents, context.gateway) : 0;
  return {
    kind: 'VOUCHER',
    capped: draft.voucherCapped,
    units,
    grossCents,
    feeOneCents,
    buyerOneCents: one?.totalChargedCents ?? 0,
    largestQuantity: MAX_VOUCHERS_PER_ORDER,
    feeLargestCents: largest?.serviceFeeCents ?? 0,
    totalDigitalFeesCents: maxDigitalFeesCents(context, draft, units),
    totalGatewayCostCents: gatewayOneCents * units,
    maintFeeCents,
    maintShortfallCents: Math.max(0, maintFeeCents - goalCents),
    netCents: Math.max(0, goalCents - maintFeeCents),
    goalCents,
    marginOneCents: oneMargin?.marginCents ?? 0,
    worstMarginCents: worstMargin ?? 0,
    // Sin precio no hay compra que medir: no se avisa de nada que no exista. Con el modo real de la venta (Sprint 5.18b): antes se medía siempre como `ADD`.
    isGatewayCovered: worstMargin === null || worstMargin > 0
  };
}

/**
 * Validez de los vales (decisión 49 y la del promotor del 2026-11-20): la fija la entidad, sin mínimo, pero nunca antes del día de cierre de la venta (un vale no
 * puede caducar mientras se vende) ni más de `VOUCHER_VALIDITY_MAX_MONTHS` meses después (frena una errata). Las fechas `AAAA-MM-DD` se comparan como texto.
 */
export function voucherValidityProblem(
  draft: Pick<StudioDraft, 'closesOn' | 'voucherValidOn'>,
  published?: { closesAt: Date; voucherValidUntil: Date } | null
): 'VALIDITY_INVALID' | 'VALIDITY_BEFORE_CLOSE' | 'VALIDITY_TOO_LATE' | null {
  if (draft.voucherValidOn === null || endOfDayInMadrid(draft.voucherValidOn) === null) return 'VALIDITY_INVALID';
  if (endOfDayInMadrid(draft.closesOn) === null) return null;
  if (draft.voucherValidOn < draft.closesOn) return 'VALIDITY_BEFORE_CLOSE';
  // Una venta ya publicada antes del Sprint 5.18b con más de 3 meses conserva su validez (decisión 76): su máximo es el de `voucherValidMaxDay`.
  const maxDay = published ? voucherValidMaxDay(published, draft.closesOn) : latestVoucherValidOn(draft.closesOn);
  if (draft.voucherValidOn > maxDay) return 'VALIDITY_TOO_LATE';
  return null;
}
