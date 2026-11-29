import { bpsOf } from './money';

/**
 * Campaña que supera la meta (Sprint 5.17b, decisiones 68 y 128). Funciones puras, en céntimos enteros.
 *
 * Una campaña con presupuesto que llega a su meta sigue recaudando hasta su fecha. Lo que entra de más es la **reserva adicional del proyecto** de la entidad, y
 * lleva dos descuentos para que KORUM no pierda dinero con cada cobro extra:
 * - el **coste real de la pasarela** de esos cobros: cada donación guarda la parte que pasó de la meta y la pasarela de esa parte, en proporción a su cobro (la de
 *   la aportación voluntaria a KORUM no se le carga a la entidad). La donación que cruza la meta solo cuenta lo que la pasa;
 * - la **comisión de la campaña**: el mismo porcentaje de tramo que ya paga esa campaña (decisión 128; 0 % en una categoría exenta), sobre toda la reserva adicional
 *   (también la de los comercios, que suma a la campaña como una donación).
 *
 * Si un contracargo o una devolución bajan lo recaudado, la reserva adicional es siempre `recaudado − meta` y la pasarela se reparte en proporción a lo que queda de
 * las partes por encima de la meta. Nunca se descuenta más que la propia reserva. Vales y entradas no cambian: su «meta» no se supera así (decisión 66).
 */

export interface OverGoalCharge {
  /** Lo recaudado justo después de sumar esta donación (y antes de la bolsa Matching, que ya no duplica por encima de la meta). */
  raisedAfterCents: number;
  amountCents: number;
  goalCents: number;
}

/** Parte de una donación que queda por encima de la meta. Nunca más que la donación ni menos de 0. */
export function overGoalPortionCents(charge: OverGoalCharge): number {
  if (charge.goalCents <= 0 || charge.amountCents <= 0) return 0;
  return Math.min(charge.amountCents, Math.max(0, charge.raisedAfterCents - charge.goalCents));
}

/**
 * Pasarela de esa parte: la comisión real del cobro (la que se asienta) repartida en proporción a lo cobrado. Un cobro entero por encima de la meta lleva su
 * pasarela menos lo que corresponde a la aportación voluntaria a KORUM, que es de KORUM. Nunca supera la propia parte.
 */
export function overGoalGatewayCents(input: { gatewayFeeCents: number; overGoalCents: number; totalChargedCents: number }): number {
  if (input.overGoalCents <= 0 || input.gatewayFeeCents <= 0 || input.totalChargedCents <= 0) return 0;
  return Math.min(input.overGoalCents, Math.round((input.gatewayFeeCents * input.overGoalCents) / input.totalChargedCents));
}

/**
 * Bolsa *Matching 2x* (decisión 68): deja de duplicar al llegar a la meta. Duplica la donación, como mucho lo que queda en la bolsa y, en una campaña con
 * presupuesto, solo hasta completar la meta (lo recaudado ya incluye la propia donación).
 */
export function matchingBonusCents(input: { amountCents: number; poolRemainingCents: number; raisedAfterCents: number; goalCents: number }): number {
  const missing = input.goalCents > 0 ? Math.max(0, input.goalCents - input.raisedAfterCents) : 0;
  return Math.max(0, Math.min(input.amountCents, input.poolRemainingCents, missing));
}

export interface SurplusInput {
  format: 'BUDGET' | 'TICKETING';
  raisedCents: number;
  goalCents: number;
  /** Suma de las partes por encima de la meta de las donaciones completadas (`Initiative.overGoalCents`). */
  overGoalCents: number;
  /** Pasarela de esas partes (`Initiative.overGoalGatewayCents`). */
  overGoalGatewayCents: number;
  /** Porcentaje de tramo que paga la campaña (`Initiative.bracketRateAppliedBps`); en una categoría exenta, 0. */
  bracketRateAppliedBps: number;
  /** Si KORUM asume la pasarela de la campaña, también asume la de su reserva adicional. */
  absorbsGatewayCostByKorum: boolean;
}

export interface SurplusFigures {
  /** Reserva adicional del proyecto, en bruto: lo recaudado por encima de la meta. */
  surplusCents: number;
  /** Comisión de KORUM sobre esa reserva (va con la comisión de tramo). */
  surplusFeeCents: number;
  /** Coste real de la pasarela de esa reserva (se recupera como la pasarela incluida en la meta). */
  surplusGatewayCents: number;
  /** Lo que recibe la entidad de esa reserva. */
  surplusNetCents: number;
}

const NO_SURPLUS: SurplusFigures = { surplusCents: 0, surplusFeeCents: 0, surplusGatewayCents: 0, surplusNetCents: 0 };

export function surplusFigures(input: SurplusInput): SurplusFigures {
  if (input.format !== 'BUDGET' || input.goalCents <= 0) return NO_SURPLUS;
  const surplusCents = Math.max(0, input.raisedCents - input.goalCents);
  if (surplusCents === 0) return NO_SURPLUS;
  const surplusFeeCents = Math.min(surplusCents, bpsOf(surplusCents, Math.max(0, input.bracketRateAppliedBps)));
  // Un contracargo puede dejar menos reserva que la suma de las partes por encima de la meta: su pasarela se reparte en proporción a lo que queda.
  const counted = Math.min(surplusCents, input.overGoalCents);
  const gateway = input.absorbsGatewayCostByKorum || input.overGoalCents <= 0 ? 0 : Math.round((input.overGoalGatewayCents * counted) / input.overGoalCents);
  const surplusGatewayCents = Math.min(gateway, surplusCents - surplusFeeCents);
  return { surplusCents, surplusFeeCents, surplusGatewayCents, surplusNetCents: surplusCents - surplusFeeCents - surplusGatewayCents };
}
