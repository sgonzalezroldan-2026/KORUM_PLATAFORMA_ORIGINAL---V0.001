import type { InitiativeFormat, InitiativeStatus } from '@/types/korum.types';
import { analyzeInitiativeProfitabilityAndSelfBoost, isNegativeReturn, REVENUE_SOURCE_KEYS, selfBoostForgone, type RevenueSources } from './bi-analytics.service';
import { assertSafeCents } from './money';
import { selfBoostCapCents } from './self-boost';
import { vatOf } from './vat';

/**
 * Agregación del BI de la consola (Sprint 5.1, Regla 02 §10). Funciones puras: la consulta a la base de datos vive en
 * `src/services/admin/bi-data.ts` y aquí solo hay aritmética entera sobre sus resultados, para poder fijar las cifras con pruebas.
 *
 * Dos vistas que nunca se mezclan:
 * - **Real**: lo ya cobrado, leído del libro mayor (`calculateRealRevenueFromLedger`).
 * - **Proyectada**: las campañas abiertas (`FUNDRAISING` y `GOAL_REACHED`) completadas al 100 %, con los datos observados.
 * Una campaña que no está abierta no proyecta nada: solo cuenta lo realmente cobrado.
 */

/** Campañas que aún pueden ingresar: lo que se proyecta al 100 % y lo que suman los KPIs de «meta activa» y «recaudado». */
export const BI_OPEN_STATUSES = ['FUNDRAISING', 'GOAL_REACHED'] as const satisfies readonly InitiativeStatus[];
/** Estados que cuentan como «terminadas» en el listado global (filtro «Solo terminadas»). */
export const BI_FINISHED_STATUSES = ['GOAL_REACHED', 'CLOSED'] as const satisfies readonly InitiativeStatus[];

export const isOpenInitiative = (status: InitiativeStatus): boolean => (BI_OPEN_STATUSES as readonly InitiativeStatus[]).includes(status);

/** Datos de una iniciativa tal como salen de la base de datos y del libro mayor (todo en céntimos enteros). */
export interface BiInitiativeFacts {
  id: number;
  walletEscrowId: string;
  title: string;
  organizationId: string;
  organizationName: string;
  organizationSlug: string;
  province: string;
  status: InitiativeStatus;
  format: InitiativeFormat;
  quarter: string;
  closesAt: string;
  goalCents: number;
  raisedCents: number;
  totalContributions: number;
  /** Comisión y mantenimiento calculados al publicar, con el IVA dentro: solo se cobran al liquidar. La fila los cuenta por su base (Sprint 5.20a). */
  bracketFeeCents: number;
  maintFeeCents: number;
  /** Mantenimiento ya asentado en el libro, sin IVA, de una venta de vales (que no proyecta el suyo). */
  maintFeeSettledBaseCents?: number;
  /** La línea de la pasarela de la meta: con el IVA dentro o, desde el Sprint 5.20a2, encima (`gatewayVatOnTop`, decisión 173). */
  gatewayFeeCents: number;
  gatewayVatOnTop: boolean;
  absorbsGatewayCostByKorum: boolean;
  /** Aportación voluntaria ya cobrada (libro mayor, neta de devoluciones) y la esperada al llegar al 100 %. */
  realizedGuaranteeCents: number;
  projectedGuaranteeAt100Cents: number;
  approvedSponsorsFeeCents: number;
  /** Margen de taquilla con el aforo completo y el ya vendido (libro mayor: gastos de gestión sin IVA menos pasarela). Pueden ser negativos. */
  ticketMarginAt100Cents: number;
  ticketMarginRealizedCents: number;
  /** Margen neto real de las aportaciones mensuales de Mi Hucha de esta iniciativa. */
  huchaTopupNetCents: number;
  /**
   * Lo realmente asentado en el libro mayor para esta iniciativa (fuentes brutas y costes asumidos: pasarela neta de lo recuperado,
   * contracargos, coste por devolver y deudas de la entidad que no se cobran). Es la fila de una campaña que ya no está abierta: no proyecta nada y lleva todos sus costes, también la pasarela de los cobros
   * devueltos, que KORUM no recupera. `costsCents` es solo la pasarela neta de lo recuperado; el resto va aparte en `sunkCostsCents`.
   */
  settled: {
    sourcesCents: RevenueSources;
    costsCents: number;
    sunkCostsCents?: number;
    /** La línea de la pasarela que se retuvo al liquidar según las cifras guardadas (la de la meta más la de la reserva adicional; 0 si KORUM la absorbe). */
    gatewayRetainedCents?: number;
    /** Lo que el libro dice que KORUM recuperó de esa línea: su base desde el Sprint 5.20a; la línea entera en una liquidación anterior. */
    gatewayRecoveredCents?: number;
    /**
     * Pasarela de los cobros que la pagan con su propia gestión (Mi Hucha y comercios, Regla 02 §1): no forma parte de la línea de la meta, así que
     * «KORUM cubre la pasarela» (decisión 174) no la cubre y su pérdida, si la hay, sigue avisando.
     */
    ownFeeGatewayCents?: number;
    /**
     * Pasarela de lo recaudado de más de los pagos hechos mientras KORUM cubría la pasarela (decisión 174): no se recupera al liquidar aunque KORUM la dejara de
     * cubrir después, así que sigue siendo una cobertura decidida y no enciende el 🚨.
     */
    coveredOverGoalGatewayCents?: number;
  };
  /**
   * Contracargos, coste por devolver y deudas de la entidad que no se cobran, ya asentados en el libro de esta iniciativa. En una fila abierta son un coste **ya gastado**: baja el neto proyectado (no el 💎, que
   * es el margen de aportar lo que falta). Sin él, la pérdida no aparecería hasta el cierre (auditoría financiera del 5.2, I2).
   */
  sunkCostsCents?: number;
  /**
   * Auto-Impulso (Sprint 5.21, decisiones 81 y 239): si el Super-Admin lo tiene armado y la bonificación ya aplicada al cerrar (con el IVA dentro; 0 si no). La
   * bonificación rebaja la comisión de la fila y, como es una decisión de KORUM, lo que deja de ingresar por ella no enciende el 🚨.
   */
  selfBoostArmed?: boolean;
  selfBoostCents?: number;
  /**
   * Una venta de entradas o de vales que KORUM canceló al devolver el dinero de una suspensión (decisión 238, N85), o una campaña con presupuesto que devolvió
   * por ella (decisión 241, N117): sus devoluciones no las paga la entidad y su neto negativo es una decisión de KORUM, como lo rebajado de una deuda (decisión
   * 200), así que no enciende el 🚨 ni ofrece «Ajustar precios». Las cifras de la fila no cambian.
   */
  korumCancelled?: boolean;
  /**
   * Lo que el Super-Admin rebajó del cargo de esta venta (Sprint 5.20c2, N63, decisión 200): deshace el ingreso del cargo y resta del neto, pero es una decisión
   * suya y no un precio mal puesto, así que **no enciende el 🚨** ni ofrece «Ajustar precios», como la pasarela que KORUM decide cubrir. Lo que deja de reclamar
   * porque no se paga ya es un coste gastado (`sunkCostsCents`).
   */
  forgivenDebtCents?: number;
  /**
   * La parte de `forgivenDebtCents` que ya cuenta en `sunkCostsCents` (lo perdonado tras un contracargo, N102, y el coste de devolver rebajado de un cargo): el
   * 🚨 la toma como decisión, pero «Ajustar precios» ya quita lo gastado y no debe contarla dos veces (revisión extra de la pasada final del 5.21).
   */
  forgivenSunkCents?: number;
  /**
   * Penalizaciones por incumplimiento de esta iniciativa (Sprint 5.20c3, decisión 196), netas de lo rebajado: ingreso real de KORUM sin IVA, fuera de las 6 fuentes,
   * que suma al neto de la fila (también en una abierta: ya se asentó, como lo ya gastado).
   */
  penaltiesCents?: number;
  /**
   * Lo que las deudas por incumplimiento suman a la fila (la comisión que correspondía, ya en la fuente del tramo, y las penalizaciones), y lo que de ellas se deja
   * de reclamar (ya en lo gastado). Una deuda por incumplimiento no es un precio: el 🚨 y «Ajustar precios» no la cuentan, ni para encenderse ni para apagarse.
   */
  breachRevenueCents?: number;
  breachWriteOffsCents?: number;
  /** Venta de vales (Sprint 5.14a): no se proyecta y nunca lleva 💎. */
  voucherSale?: boolean;
  /** La campaña o su entidad están suspendidas (Sprint 5.10d): no se ofrece el Auto-Impulso. */
  suspended?: boolean;
}

export interface BiInitiativeRow {
  id: number;
  walletEscrowId: string;
  title: string;
  organizationId: string;
  organizationName: string;
  organizationSlug: string;
  province: string;
  status: InitiativeStatus;
  format: InitiativeFormat;
  quarter: string;
  closesAt: string;
  goalCents: number;
  raisedCents: number;
  totalContributions: number;
  /** Avance en % entero (0–100). */
  progressPct: number;
  sourcesCents: RevenueSources;
  /**
   * Coste de pasarela que asume KORUM: si la cubre (decisión 174), en lo proyectado la línea sin su IVA encima (o entera si se publicó con el IVA dentro) y,
   * en lo asentado, la pasarela de la meta y la de lo recaudado de más; el margen de taquilla
   * negativo; o, en una campaña con presupuesto publicada con el IVA dentro, la cuota de IVA de la línea que retiene al liquidar (decisión 161). Nunca incluye
   * el Auto-Impulso ni los contracargos de una campaña abierta.
   */
  gatewayLossCents: number;
  /**
   * Contracargos, coste por devolver y deudas de la entidad que no se cobran, ya asentados en la campaña: un coste ya gastado, aparte de la pasarela (también en las filas que no están abiertas, donde es
   * lo asentado en el libro). Identidad de toda fila: `Σ 6 fuentes − gatewayLossCents − sunkCostsCents + penaltiesCents = netRevenueCents`.
   */
  sunkCostsCents: number;
  /** Penalizaciones por incumplimiento ya asentadas en la iniciativa (decisión 196): suman al neto y no cuentan para el 🚨. */
  penaltiesCents: number;
  /** Neto de KORUM al llegar al 100 % (lo ya cobrado en las campañas que no están abiertas). */
  netRevenueCents: number;
  /**
   * El neto que mira el 🚨 y el que enseña su aviso: `netRevenueCents` sin lo que las deudas por incumplimiento suman a la fila ni lo que de ellas se deja de
   * reclamar (decisión 196). Coincide con `netRevenueCents` en toda fila sin una deuda por incumplimiento.
   */
  pricingNetCents: number;
  /** Lo ya gastado que explica el 🚨 (`sunkCostsCents` sin lo dejado de reclamar de las deudas por incumplimiento, que el aviso no cuenta). */
  pricingSunkCostsCents: number;
  /** El neto proyectado multiplicado por el avance. */
  weightedNetCents: number;
  collectedNetRevenueCents: number;
  missingTo100Cents: number;
  /**
   * «Retorno +Y €» del 💎: lo ya cobrado, más la comisión (rebajada en lo que falta, la bonificación que se aplicaría al cerrar) y el mantenimiento que se liquidan
   * al completar la meta, sin el fee de patrocinio ya cobrado (KORUM lo conserva aporte o no). Solo tiene sentido en campañas abiertas: la pantalla no lo muestra en el resto.
   */
  netProfitAfterBoostCents: number;
  /** Tope de la bonificación del Auto-Impulso de la campaña (decisión 81): lo que falta tiene que caber en él para que se aplique al cerrar. */
  selfBoostCapCents: number;
  /** El Super-Admin lo tiene armado (decisión 239) y la bonificación ya aplicada al cerrar (0 si no). */
  selfBoostArmed: boolean;
  selfBoostCents: number;
  /**
   * De `gatewayLossCents`, la cuota de IVA de la línea de la pasarela que KORUM asume al liquidar (decisión 161). Resta del neto y del 💎, pero **no enciende el
   * 🚨** ni ofrece corregir tarifas (decisión 165): no es un precio mal puesto.
   */
  assumedGatewayVatCents: number;
  /** De `gatewayLossCents`, el coste de PAYCOMET de una campaña que KORUM cubre a propósito (decisión 174): resta del neto y no enciende el 🚨. */
  coveredGatewayCents: number;
  isNegativeReturnAlert: boolean;
  /**
   * El 🚨 se puede corregir con tarifas: sigue siendo negativo sin lo ya gastado (contracargos, coste por devolver, deudas que no se cobran), que subir precios no arregla. Lo leen la ficha (el
   * botón) y el servidor (`fixNegativeReturnTariff`): una sola regla para los dos.
   */
  tariffFixApplies: boolean;
  isProfitableSelfBoost: boolean;
  /** La campaña o su entidad están suspendidas (Sprint 5.10d): la consola no ofrece el Auto-Impulso. */
  suspended?: boolean;
}

/** División entera con redondeo de la mitad hacia fuera de cero, sin coma flotante. */
function proportionalCents(valueCents: number, part: number, whole: number): number {
  if (whole <= 0 || part <= 0 || valueCents === 0) return 0;
  const numerator = BigInt(valueCents) * BigInt(Math.min(part, whole));
  const denominator = BigInt(whole);
  const magnitude = numerator < 0n ? -numerator : numerator;
  const rounded = Number((magnitude * 2n + denominator) / (denominator * 2n));
  return assertSafeCents(numerator < 0n ? -rounded : rounded, 'importe ponderado');
}

export function progressPercent(raisedCents: number, goalCents: number): number {
  if (goalCents <= 0) return 0;
  if (raisedCents >= goalCents) return 100;
  // Hacia abajo: un 99,5 % nunca se muestra como «100 %» con importe pendiente.
  return Math.floor((raisedCents * 100) / goalCents);
}

function rowIdentity(facts: BiInitiativeFacts) {
  return {
    id: facts.id,
    walletEscrowId: facts.walletEscrowId,
    title: facts.title,
    organizationId: facts.organizationId,
    organizationName: facts.organizationName,
    organizationSlug: facts.organizationSlug,
    province: facts.province,
    status: facts.status,
    format: facts.format,
    quarter: facts.quarter,
    closesAt: facts.closesAt,
    goalCents: facts.goalCents,
    raisedCents: facts.raisedCents,
    totalContributions: facts.totalContributions,
    progressPct: progressPercent(facts.raisedCents, facts.goalCents),
    selfBoostCapCents: selfBoostCapCents(facts),
    selfBoostArmed: facts.selfBoostArmed === true,
    selfBoostCents: facts.selfBoostCents ?? 0
  };
}

/**
 * Lo que pesa el neto de una fila: lo recaudado sobre la meta. Una campaña completada con la bonificación del Auto-Impulso ya está conseguida, aunque lo
 * recaudado (solo dinero real, decisión 240) no llegue a la meta.
 */
const weightOf = (facts: BiInitiativeFacts): number => facts.raisedCents + (facts.selfBoostCents ?? 0);

/**
 * La cuota de IVA de la línea de la pasarela que KORUM asumió en una campaña ya liquidada (decisión 161), exacta: la línea que se retuvo menos lo que el libro dice
 * que recuperó, que es su base. En una liquidación anterior al Sprint 5.20a lo recuperado es la línea entera y no hay cuota. Nunca más que la cuota de esa
 * línea: unas cifras que cambiaran después de liquidar no esconden una pérdida.
 */
export function settledGatewayVatCents(retainedCents: number, recoveredCents: number): number {
  if (recoveredCents <= 0 || retainedCents <= 0) return 0;
  return Math.max(0, Math.min(retainedCents - recoveredCents, vatOf(retainedCents)));
}

/** Campañas que no se consiguieron: la pasarela que KORUM pagó en ellas no es una cobertura decidida (decisión 174), es el coste de devolver. */
const FAILED_STATUSES: ReadonlySet<InitiativeStatus> = new Set<InitiativeStatus>(['EXPIRED', 'RESIZE_VOTING', 'REFUNDING', 'REFUNDED', 'CANCELLED']);

/** ¿Ya no se va a completar (vencida, en votación, en devolución, devuelta o cancelada)? Su neto es el ya asentado, no el de completar la meta (N121). */
export const initiativeWontComplete = (status: string): boolean => FAILED_STATUSES.has(status as InitiativeStatus);

/**
 * El neto que mira el 🚨: sin lo que las deudas por incumplimiento suman a la fila ni lo que de ellas se deja de reclamar (decisión 196). Una comisión que
 * correspondía o una penalización no esconden un precio mal puesto, y dejarlas de reclamar no lo inventa.
 */
const pricingNetOf = (netRevenueCents: number, facts: BiInitiativeFacts): number =>
  assertSafeCents(netRevenueCents - (facts.breachRevenueCents ?? 0) + (facts.breachWriteOffsCents ?? 0), 'neto sin deudas por incumplimiento');
/** Lo perdido sin las deudas por incumplimiento que KORUM dejó de reclamar: no es un precio. */
const pricingSunkOf = (sunkCents: number, facts: BiInitiativeFacts): number => assertSafeCents(sunkCents - (facts.breachWriteOffsCents ?? 0), 'perdido sin deudas por incumplimiento');

/**
 * Fila de una campaña que ya no está abierta (cerrada, vencida, en votación, en devolución o devuelta): no proyecta nada, es lo realmente
 * asentado en su libro. Así una campaña devuelta lleva la pasarela que KORUM pagó y no recupera, y una cerrada que absorbía la pasarela, su pérdida.
 * Aquí el 💎 nunca salta (no está recaudando) y el 🚨 sí, si lo asentado es negativo sin contar la cuota de IVA de la pasarela que KORUM asumió (decisión 165)
 * ni la pasarela que KORUM decidió cubrir (`coveredGatewayCents`, decisión 174: la de la meta y la de lo recaudado de más), salvo en una campaña que no se consiguió (`FAILED_STATUSES`):
 * ahí la pasarela pagada es el coste de devolver y sí avisa.
 */
/** Lo deliberado para «Ajustar precios», que mira el precio sin lo ya gastado: sin la parte de lo perdonado que ya estaba en lo gastado. */
const tariffDeliberateCents = (deliberateCents: number, facts: BiInitiativeFacts): number =>
  deliberateCents - Math.min(Math.max(0, facts.forgivenDebtCents ?? 0), Math.max(0, facts.forgivenSunkCents ?? 0));

function buildSettledRow(facts: BiInitiativeFacts): BiInitiativeRow {
  const { sourcesCents, costsCents } = facts.settled;
  const sunkCents = facts.settled.sunkCostsCents ?? 0;
  const penaltiesCents = facts.penaltiesCents ?? 0;
  const sourcesTotalCents = REVENUE_SOURCE_KEYS.reduce((total, key) => total + sourcesCents[key], 0);
  const netRevenueCents = assertSafeCents(sourcesTotalCents - costsCents - sunkCents + penaltiesCents, 'ingreso neto asentado');
  // Con el IVA encima (decisión 173), la cuota que se separa al liquidar la pagó la campaña: KORUM no asume nada. Si KORUM la cubrió (decisión 174), la pasarela neta
  // asentada es lo que eligió asumir.
  const assumedGatewayVatCents = facts.gatewayVatOnTop ? 0 : settledGatewayVatCents(facts.settled.gatewayRetainedCents ?? 0, facts.settled.gatewayRecoveredCents ?? 0);
  // Solo en una campaña conseguida: en una vencida o devuelta, lo pagado a PAYCOMET es el coste de la garantía de devolución, como en cualquier otra, y avisa.
  // La pasarela de la meta y la de lo recaudado de más (decisión 174); no la de Mi Hucha ni la de los comercios, que la pagan sus gestiones: una pérdida en
  // ellas no queda tapada al cerrar la campaña.
  // Si KORUM la dejó de cubrir antes de liquidar, sigue contando como cubierta la de lo recaudado de más de los pagos hechos mientras la cubría (sin pasar de la
  // pasarela neta asentada).
  const coverableCents = Math.max(0, costsCents - (facts.settled.ownFeeGatewayCents ?? 0));
  const coveredGatewayCents =
    facts.format !== 'BUDGET' || FAILED_STATUSES.has(facts.status)
      ? 0
      : facts.absorbsGatewayCostByKorum
        ? coverableCents
        : Math.min(coverableCents, facts.settled.coveredOverGoalGatewayCents ?? 0);
  // La bonificación del Auto-Impulso, como lo rebajado de una deuda (decisión 200), es una decisión de KORUM: lo que deja de ingresar por ella no avisa.
  const deliberateCents = assumedGatewayVatCents + coveredGatewayCents + Math.max(0, facts.forgivenDebtCents ?? 0) + selfBoostForgone(facts);
  const pricingNetCents = pricingNetOf(netRevenueCents, facts);
  // Una venta que KORUM canceló, o una campaña con presupuesto que devolvió, por una suspensión (decisiones 238 y 241): su pérdida es una decisión de KORUM, no un precio.
  const isNegativeReturnAlert = facts.korumCancelled !== true && isNegativeReturn(pricingNetCents, deliberateCents);
  // Con la bonificación del Auto-Impulso aplicada al cerrar, la meta se completó: no falta nada.
  const missingTo100Cents = Math.max(0, facts.goalCents - facts.raisedCents - (facts.selfBoostCents ?? 0));
  return {
    ...rowIdentity(facts),
    sourcesCents,
    gatewayLossCents: costsCents,
    sunkCostsCents: sunkCents,
    penaltiesCents,
    netRevenueCents,
    pricingNetCents,
    pricingSunkCostsCents: pricingSunkOf(sunkCents, facts),
    weightedNetCents: proportionalCents(netRevenueCents, weightOf(facts), facts.goalCents),
    collectedNetRevenueCents: netRevenueCents,
    missingTo100Cents,
    netProfitAfterBoostCents: netRevenueCents - missingTo100Cents,
    assumedGatewayVatCents,
    coveredGatewayCents,
    isNegativeReturnAlert,
    // Sin lo ya gastado (que incluye lo dejado de reclamar de las deudas por incumplimiento) ni lo que esas deudas sumaron.
    tariffFixApplies: isNegativeReturnAlert && isNegativeReturn(pricingNetCents + sunkCents - (facts.breachWriteOffsCents ?? 0), tariffDeliberateCents(deliberateCents, facts)),
    isProfitableSelfBoost: false
  };
}

/**
 * Fila del BI de una iniciativa abierta: proyectada al 100 % con comisión, mantenimiento, pasarela absorbida y aportación voluntaria esperada.
 * Las que no están abiertas pasan por `buildSettledRow`.
 */
export function buildBiInitiativeRow(facts: BiInitiativeFacts): BiInitiativeRow {
  if (!isOpenInitiative(facts.status)) return buildSettledRow(facts);
  const analysis = analyzeInitiativeProfitabilityAndSelfBoost({
    format: facts.format,
    status: facts.status,
    goalCents: facts.goalCents,
    raisedCents: facts.raisedCents,
    bracketFeeCents: facts.bracketFeeCents,
    maintFeeCents: facts.maintFeeCents,
    maintFeeSettledBaseCents: facts.maintFeeSettledBaseCents ?? 0,
    gatewayFeeCents: facts.gatewayFeeCents,
    gatewayVatOnTop: facts.gatewayVatOnTop,
    absorbsGatewayCostByKorum: facts.absorbsGatewayCostByKorum,
    realizedGuaranteeContributionsCents: facts.realizedGuaranteeCents,
    projectedGuaranteeContributionsAt100Cents: Math.max(facts.projectedGuaranteeAt100Cents, facts.realizedGuaranteeCents),
    approvedSponsorsFeeCents: facts.approvedSponsorsFeeCents,
    netDigitalTicketMarginAt100Cents: facts.ticketMarginAt100Cents,
    netDigitalTicketMarginRealizedCents: facts.ticketMarginRealizedCents,
    allocatedHuchaTopupNetCents: facts.huchaTopupNetCents,
    selfBoostCents: facts.selfBoostCents ?? 0
  });
  const sunkCents = facts.sunkCostsCents ?? 0;
  const penaltiesCents = facts.penaltiesCents ?? 0;
  const netRevenueCents = assertSafeCents(analysis.netRevenueCents - sunkCents + penaltiesCents, 'ingreso neto');
  const deliberateCents = analysis.gatewayVatCents + analysis.coveredGatewayCents + analysis.selfBoostForgoneCents + Math.max(0, facts.forgivenDebtCents ?? 0);
  // Una abierta solo suma a su neto las penalizaciones (sus fuentes son la proyección, no el libro): es lo único que se le quita, aunque la comisión que
  // correspondía exija hoy una campaña cerrada.
  const pricingNetCents = pricingNetOf(netRevenueCents, { ...facts, breachRevenueCents: penaltiesCents });
  // Una venta de vales que KORUM canceló por una suspensión con algo ya gastado sigue abierta (`GOAL_REACHED`) hasta liquidar lo gastado: su neto negativo
  // también es decisión de KORUM (decisión 238), como en la cerrada.
  const isNegativeReturnAlert = facts.korumCancelled !== true && isNegativeReturn(pricingNetCents, deliberateCents);
  return {
    ...rowIdentity(facts),
    sourcesCents: analysis.sourcesCents,
    gatewayLossCents: analysis.gatewayLossCents,
    sunkCostsCents: sunkCents,
    penaltiesCents,
    netRevenueCents,
    pricingNetCents,
    pricingSunkCostsCents: pricingSunkOf(sunkCents, facts),
    weightedNetCents: proportionalCents(netRevenueCents, weightOf(facts), facts.goalCents),
    collectedNetRevenueCents: analysis.collectedNetRevenueCents,
    missingTo100Cents: analysis.missingTo100Cents,
    netProfitAfterBoostCents: analysis.netProfitAfterBoostCents,
    assumedGatewayVatCents: analysis.gatewayVatCents,
    coveredGatewayCents: analysis.coveredGatewayCents,
    isNegativeReturnAlert,
    // Sin lo ya gastado, el neto es el del análisis.
    tariffFixApplies: isNegativeReturnAlert && analysis.isNegativeReturnAlert && isNegativeReturn(analysis.netRevenueCents, tariffDeliberateCents(deliberateCents, facts)),
    // Una venta de vales no tiene meta que completar: nunca lleva Auto-Impulso (Sprint 5.14a).
    isProfitableSelfBoost: facts.voucherSale !== true && facts.suspended !== true && analysis.isProfitableSelfBoost,
    suspended: facts.suspended === true
  };
}

export interface BiOrganizationFacts {
  id: string;
  slug: string;
  name: string;
  province: string;
  health: 'OK' | 'CALL';
  /** 0 = sin medalla; 1 Bronce, 2 Plata, 3 Oro. */
  medalRank: number;
  completedThisYear: number;
  completedHistorical: number;
  activeSponsorsCount: number;
  historicalSponsorsCount: number;
}

export interface BiOrganizationRow extends BiOrganizationFacts {
  openCount: number;
  potentialGoalCents: number;
  currentRaisedCents: number;
  expectedNetCents: number;
  weightedNetCents: number;
}

/** Una fila por entidad con lo que tiene abierto. `rows` son las iniciativas ya filtradas. */
export function buildBiOrganizationRows(organizations: readonly BiOrganizationFacts[], rows: readonly BiInitiativeRow[]): BiOrganizationRow[] {
  return organizations.map((organization) => {
    const open = rows.filter((row) => row.organizationId === organization.id && isOpenInitiative(row.status));
    return {
      ...organization,
      openCount: open.length,
      potentialGoalCents: sum(open, (row) => row.goalCents),
      currentRaisedCents: sum(open, (row) => row.raisedCents),
      expectedNetCents: sum(open, (row) => row.netRevenueCents),
      weightedNetCents: sum(open, (row) => row.weightedNetCents)
    };
  });
}

/** Suma entera segura de una columna de céntimos. */
export function sum<T>(items: readonly T[], pick: (item: T) => number): number {
  return assertSafeCents(
    items.reduce((total, item) => total + pick(item), 0),
    'suma del BI'
  );
}
