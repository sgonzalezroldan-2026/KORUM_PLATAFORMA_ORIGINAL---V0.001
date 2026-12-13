import { z } from 'zod';
import type { RefundCause } from '@/generated/prisma/enums';
import type { JournalLine } from './ledger-accounts';
import { assertSafeCents } from './money';

/**
 * Lo que cuestan a KORUM las devoluciones y los contracargos, y el aviso de riesgo por entidad (Sprint 5.20a3; decisiones 72 y 175 a 178, `R-35`). Funciones puras:
 * quien llama lee el libro mayor y la base, y aquí solo se decide.
 *
 * - **Coste por devolución (decisión 175):** lo que PAYCOMET cobre por cada devolución confirmada, entera o parcial, del motor de reglas (0 € hasta que lo diga).
 *   Se asienta como coste de KORUM (`REFUND_FEES_EXPENSE`), con la misma forma que la tasa por contracargo (decisión 157). No es una tarifa de KORUM.
 * - **Medida (decisión 72):** devoluciones = comisión de PAYCOMET de los cobros devueltos enteros (que KORUM no recupera) + coste de cada devolución;
 *   contracargos = lo asumido (`CHARGEBACK_LOSSES`) + sus tasas (`CHARGEBACK_FEES_EXPENSE`, menos lo reclamado a la entidad, `CHARGEBACK_FEES_RECOVERED`,
 *   desde el Sprint 5.20c3d). En total y por campaña fallida media (lo que costaron las
 *   devoluciones de las campañas con presupuesto que no se consiguieron ÷ cuántas son), y frente a la comisión sin IVA de las campañas conseguidas.
 * - **Aviso de riesgo (decisiones 176 a 178):** de los cobros de una entidad de los últimos 90 días, qué parte acabó en contracargo y qué parte se devolvió por algo
 *   que provocó la entidad o quien compra. Nunca cuentan las devoluciones de las campañas que no llegan a la meta: es el «todo o nada» funcionando.
 */

/** Máximo del coste por devolución en la consola: 1.000 €. Más es casi seguro una errata (euros por céntimos), como en la tasa por contracargo. */
export const REFUND_FEE_MAX_CENTS = 100_000;

/**
 * Margen entre el reloj de KORUM (la hora a la que reserva una devolución) y el de PAYCOMET (la hora de su aviso de fallo) al liberar una reserva tras un
 * `REFUND_FAILED` (Sprint 5.20c3c, N67): si el reloj de PAYCOMET va hasta 2 minutos por detrás, el fallo del intento en curso también la libera. Un aviso
 * atrasado de un intento anterior sigue sin liberarla: los reintentos se separan 10 minutos o más. Desde el Sprint 5.11b (P18.7), además, solo se libera la
 * reserva del primer intento (`refundAttempts` / `sendAttempts` ≤ 1): si el reloj de PAYCOMET va adelantado, la hora no basta para saber de qué intento es el aviso.
 */
export const REFUND_CLAIM_CLOCK_SKEW_MS = 2 * 60_000;

/** Hasta qué hora de reserva libera un aviso de fallo de PAYCOMET con la hora `occurredAt`. */
export const refundClaimReleasableUntil = (occurredAt: Date): Date => new Date(occurredAt.getTime() + REFUND_CLAIM_CLOCK_SKEW_MS);
export const refundFeeSchema = z.number().int().min(0).max(REFUND_FEE_MAX_CENTS);

/** Coste de PAYCOMET por una devolución: gasto de KORUM que sale de su saldo en PAYCOMET. */
export function refundFeeLines(organizationId: string, feeCents: number): JournalLine[] {
  return [
    { account: 'REFUND_FEES_EXPENSE', direction: 'DEBIT', amountCents: feeCents, organizationId },
    { account: 'PSP_CLEARING', direction: 'CREDIT', amountCents: feeCents, organizationId }
  ];
}

/** Clave del asiento del coste de una devolución: una por cobro y por tipo de devolución (la parcial y la del resto de un cobro de Mi Hucha son dos devoluciones). */
export const refundFeeKey = (contributionId: number, partial: boolean): string => `payment:refund-fee:${partial ? 'partial:' : ''}${contributionId}`;

/** Días de cobros que mira el aviso de riesgo. */
export const RISK_WINDOW_DAYS = 90;

/** Devoluciones enteras que cuentan en el aviso de riesgo (decisión 177): las que provoca la entidad o quien compra. Las parciales (vales y gestión de Mi Hucha) cuentan siempre. */
export const ENTITY_CAUSED_REFUND_CAUSES: readonly RefundCause[] = ['EVENT_CANCELLED', 'EVENT_RESCHEDULED', 'VOUCHER_SALE_CANCELLED', 'VOUCHER_WITHDRAWAL', 'SPONSOR_REJECTED'];

export interface RiskThresholds {
  chargebackAlertBps: number;
  chargebackAlertMin: number;
  refundAlertBps: number;
  refundAlertMin: number;
}

const bpsField = z.number().int().min(1).max(10_000);
const minField = z.number().int().min(1).max(1_000);
export const riskThresholdsSchema = z.object({ chargebackAlertBps: bpsField, chargebackAlertMin: minField, refundAlertBps: bpsField, refundAlertMin: minField }).strict();

export type RiskKind = 'CHARGEBACKS' | 'REFUNDS';

export interface EntityRiskCounts {
  /** Cobros de la entidad en la ventana (confirmados; también los devueltos o contracargados después). */
  charges: number;
  /** De ellos, los que recibieron un contracargo. */
  chargebacks: number;
  /** De ellos, los devueltos (enteros o en parte) por algo que provocó la entidad o quien compra. */
  refunds: number;
}

export interface RiskBreach {
  kind: RiskKind;
  count: number;
  charges: number;
  /** Porcentaje en puntos básicos, redondeado hacia abajo (para mostrarlo; la comparación se hace sin redondear). */
  rateBps: number;
  thresholdBps: number;
  minimum: number;
}

/** ¿Llega al umbral? Sin redondeos: `count / charges >= bps / 10000`, y al menos el mínimo. */
export function reachesThreshold(count: number, charges: number, thresholdBps: number, minimum: number): boolean {
  return charges > 0 && count >= minimum && count * 10_000 >= thresholdBps * charges;
}

/** Los avisos de una entidad. Cada tipo por separado: una entidad puede pasar de uno sin pasar del otro. */
export function entityRiskBreaches(counts: EntityRiskCounts, thresholds: RiskThresholds): RiskBreach[] {
  const checks: Array<[RiskKind, number, number, number]> = [
    ['CHARGEBACKS', counts.chargebacks, thresholds.chargebackAlertBps, thresholds.chargebackAlertMin],
    ['REFUNDS', counts.refunds, thresholds.refundAlertBps, thresholds.refundAlertMin]
  ];
  return checks
    .filter(([, count, bps, minimum]) => reachesThreshold(count, counts.charges, bps, minimum))
    .map(([kind, count, thresholdBps, minimum]) => ({ kind, count, charges: counts.charges, rateBps: Math.floor((count * 10_000) / counts.charges), thresholdBps, minimum }));
}

/** Lo que dice el libro mayor del coste de devolver, en céntimos. */
export interface RefundCostFacts {
  /** Comisión de PAYCOMET de los cobros devueltos enteros (o con la devolución entera aprobada) antes de liquidar: KORUM la pagó y no la recupera. */
  refundedGatewayCents: number;
  /** Lo que KORUM puso al devolver PAYCOMET un cobro ya liquidado (asiento `payment:refund-after-settlement`): se asienta en `CHARGEBACK_LOSSES`, pero es de una devolución. */
  refundLossesCents: number;
  /** Saldo de `REFUND_FEES_EXPENSE`: lo que PAYCOMET cobró por devolver. */
  refundFeesCents: number;
  /**
   * Lo que pagan las entidades por las devoluciones que provocan (Sprint 5.20b2, decisión 179), sin IVA: la pasarela de esos cobros y el coste de devolverlos
   * que su cargo recupera (`GATEWAY_FEES_RECOVERED` de sus asientos y `REFUND_FEES_RECOVERED`). Rebaja el coste de las devoluciones.
   */
  recoveredFromEntitiesCents: number;
  /** Saldo de `CHARGEBACK_LOSSES` sin `refundLossesCents`: lo que KORUM asumió de los contracargos. */
  chargebackLossesCents: number;
  /** Saldo de `CHARGEBACK_FEES_EXPENSE` menos el de `CHARGEBACK_FEES_RECOVERED`: las tasas por contracargo que asume KORUM. */
  chargebackFeesCents: number;
  /** Campañas con presupuesto que no se consiguieron y se devolvieron (o se están devolviendo); no las que devolvió KORUM por una suspensión. */
  failedCampaigns: number;
  /** Lo que costaron las devoluciones de esas campañas: su parte de `refundedGatewayCents` y de `refundFeesCents`. */
  failedCampaignsCostCents: number;
  /** Comisión por tramos sin IVA (saldo de `KORUM_REVENUE_BRACKET`): solo la cobran las campañas conseguidas, al liquidarse. */
  achievedCommissionCents: number;
}

export interface RefundCostSummary extends RefundCostFacts {
  refundsCostCents: number;
  chargebacksCostCents: number;
  totalCostCents: number;
  /** Coste medio de devolver una campaña fallida; `null` si aún no hay ninguna. */
  averageFailedCampaignCents: number | null;
  /** Lo que la comisión no cubre (0 si lo cubre). Con algo aquí, la consola avisa. */
  uncoveredCents: number;
}

/**
 * De la pasarela que una rebaja de la deuda deshizo en el cargo de una venta (Sprint 5.20c, decisión 193), la parte que corresponde a sus cobros devueltos enteros:
 * la única que el coste de devolver había restado como recuperada. La línea de la pasarela del cargo también cobra la de las devoluciones de solo una parte (lo no
 * gastado de unos vales), que aquí no es un coste: lo rebajado se reparte en proporción, redondeando hacia abajo, y nunca pasa de lo recuperado de esa venta.
 */
export function forgivenWholeRefundGateway(sales: readonly { forgivenCents: number; wholeRefundGatewayCents: number; chargeGatewayCents: number }[]): number {
  let total = 0;
  for (const sale of sales) {
    if (sale.forgivenCents <= 0 || sale.chargeGatewayCents <= 0 || sale.wholeRefundGatewayCents <= 0) continue;
    const whole = Math.min(sale.wholeRefundGatewayCents, sale.chargeGatewayCents);
    total += Math.min(whole, Math.floor((Math.min(sale.forgivenCents, sale.chargeGatewayCents) * whole) / sale.chargeGatewayCents));
  }
  return assertSafeCents(total, 'pasarela rebajada de devoluciones enteras');
}

export function summarizeRefundCosts(facts: RefundCostFacts): RefundCostSummary {
  const check = (cents: number, label: string) => assertSafeCents(cents, label);
  // Lo recuperado de las entidades incluye la parte de la pasarela de lo no gastado de unos vales, que no está en `refundedGatewayCents`: nunca baja de 0.
  const refundsCostCents = check(Math.max(0, facts.refundedGatewayCents + facts.refundFeesCents + facts.refundLossesCents - facts.recoveredFromEntitiesCents), 'coste de las devoluciones');
  const chargebacksCostCents = check(facts.chargebackLossesCents + facts.chargebackFeesCents, 'coste de los contracargos');
  const totalCostCents = check(refundsCostCents + chargebacksCostCents, 'coste de devolver');
  const averageFailedCampaignCents = facts.failedCampaigns > 0 ? Math.round(facts.failedCampaignsCostCents / facts.failedCampaigns) : null;
  return { ...facts, refundsCostCents, chargebacksCostCents, totalCostCents, averageFailedCampaignCents, uncoveredCents: Math.max(0, totalCostCents - facts.achievedCommissionCents) };
}
