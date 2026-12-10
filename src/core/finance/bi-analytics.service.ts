import type { LedgerAccount } from '@/generated/prisma/enums';
import type { InitiativeFormat, InitiativeStatus } from '@/types/korum.types';
import { korumGatewayCost } from './gateway-cover-rules';
import { assertSafeCents } from './money';
import { selfBoostCapCents } from './self-boost';
import { donationTicketRefCents } from './tco.service';
import { withoutVat } from './vat';

/**
 * Analítica de ingresos de KORUM, real frente a proyectada (Regla 02 §10; skill korum-tco-calculator §5). Funciones puras:
 * lo real llega de los saldos del libro mayor y lo proyectado solo usa datos observados. Sin constantes inventadas: si no hay
 * ningún dato para proyectar, la proyección es `0`.
 * Invariante de las dos vistas: `Σ 6 fuentes − costes === netRevenueCents`, al céntimo.
 *
 * **Sin IVA (Sprint 5.20a, decisión 21):** todo ingreso de KORUM se cuenta por su base. Lo real ya llega así del libro mayor (cada cuenta de ingreso guarda la
 * base y la cuota va a `TAX_PAYABLE_VAT`). En lo proyectado, la comisión por tramos y el mantenimiento de una campaña llegan como se publicaron, con el IVA
 * dentro, y aquí se les quita; el margen de taquilla y el de Mi Hucha ya llegan sin IVA. La aportación voluntaria no lleva IVA y la gestión de comercios ya es
 * una base. **La línea de la pasarela (decisiones 50 y 161):** KORUM la retiene al liquidar con el IVA dentro y PAYCOMET le sigue costando lo mismo, así que la
 * cuota de esa línea es un coste que asume KORUM en lo publicado antes del Sprint 5.20a2 (IVA dentro) que KORUM no cubre; con el IVA encima (decisión 173),
 * ninguna.
 */

export const REVENUE_SOURCE_KEYS = ['bracketFeeCents', 'supportGuaranteeCents', 'sponsorFeeCents', 'digitalTicketFeeCents', 'maintFeeCents', 'huchaTopupFeeCents'] as const;
export type RevenueSourceKey = (typeof REVENUE_SOURCE_KEYS)[number];
export type RevenueSources = Record<RevenueSourceKey, number>;

function assertAmount(value: number, label: string): number {
  assertSafeCents(value, label);
  if (value < 0) throw new RangeError(`El ${label} no puede ser negativo, recibido: ${value}`);
  return value;
}

function sumSources(sources: RevenueSources): number {
  return assertSafeCents(
    REVENUE_SOURCE_KEYS.reduce((total, key) => total + sources[key], 0),
    'total de fuentes'
  );
}

/** División entera redondeando la mitad hacia arriba, sin coma flotante. */
function roundDiv(numerator: bigint, denominator: bigint): number {
  return assertSafeCents(Number((numerator * 2n + denominator) / (denominator * 2n)), 'proyección');
}

/** Aportaciones de donación observadas: el check va desmarcado por defecto, así que solo vale la tasa real. */
export interface GuaranteeSample {
  /** Donaciones completadas (el check de la aportación voluntaria solo se ofrece en ellas). */
  contributions: number;
  /** De ellas, las que marcaron la aportación voluntaria (`guaranteeContributionCents > 0`). */
  contributionsWithGuarantee: number;
  guaranteeCents: number;
}

/** Tasa real de activación en puntos básicos (`3000` = 30 %). `0` sin datos. */
export function guaranteeActivationBps(sample: GuaranteeSample): number {
  assertAmount(sample.contributions, 'número de aportaciones');
  assertAmount(sample.contributionsWithGuarantee, 'número de aportaciones con garantía');
  if (sample.contributionsWithGuarantee > sample.contributions) {
    throw new RangeError(`Hay más aportaciones con garantía (${sample.contributionsWithGuarantee}) que aportaciones (${sample.contributions})`);
  }
  assertAmount(sample.guaranteeCents, 'garantía observada');
  if ((sample.contributionsWithGuarantee === 0) !== (sample.guaranteeCents === 0)) {
    throw new RangeError(`Muestra incoherente: ${sample.contributionsWithGuarantee} aportaciones con garantía suman ${sample.guaranteeCents} céntimos`);
  }
  return sample.contributions === 0 ? 0 : roundDiv(BigInt(sample.contributionsWithGuarantee) * 10000n, BigInt(sample.contributions));
}

/**
 * Aportación voluntaria esperada al llegar al 100 %: lo ya cobrado más lo que aportarían las donaciones que faltan, según lo
 * observado en la propia entidad o, si aún no tiene datos, en la plataforma. El número de donaciones que faltan se estima con
 * la donación media de la iniciativa, sin patrocinios, bolsa Matching ni Auto-Impulso (o con el importe sugerido, si no tiene ninguna).
 */
export function projectGuaranteeContributionsAt100(input: {
  goalCents: number;
  raisedCents: number;
  /** Donaciones completadas de la iniciativa y su importe: solo ellas ofrecen la aportación voluntaria. */
  donationsCount: number;
  donationsCents: number;
  realizedGuaranteeCents: number;
  defaultDonationTicketCents: number;
  entitySample: GuaranteeSample;
  platformSample: GuaranteeSample;
}): { projectedCents: number; remainingContributions: number; activationBps: number; basedOn: 'ENTITY' | 'PLATFORM' | 'NONE' } {
  assertAmount(input.goalCents, 'meta');
  assertAmount(input.raisedCents, 'recaudado');
  assertAmount(input.donationsCount, 'número de donaciones');
  assertAmount(input.donationsCents, 'importe de las donaciones');
  assertAmount(input.realizedGuaranteeCents, 'garantía cobrada');

  const basedOn = input.entitySample.contributions > 0 ? 'ENTITY' : input.platformSample.contributions > 0 ? 'PLATFORM' : 'NONE';
  const sample = basedOn === 'PLATFORM' ? input.platformSample : input.entitySample;
  const activationBps = guaranteeActivationBps(sample);
  if (basedOn === 'NONE') return { projectedCents: input.realizedGuaranteeCents, remainingContributions: 0, activationBps: 0, basedOn };

  const missingCents = BigInt(Math.max(0, input.goalCents - input.raisedCents));
  const hasAverage = input.donationsCount > 0 && input.donationsCents > 0;
  // Con media: faltante ÷ (importe ÷ nº) = faltante × nº ÷ importe. Hacia arriba: una fracción de aportación es una aportación.
  const numerator = hasAverage ? missingCents * BigInt(input.donationsCount) : missingCents;
  const divisor = BigInt(hasAverage ? input.donationsCents : donationTicketRefCents(input.defaultDonationTicketCents));
  const remainingContributions = assertSafeCents(Number((numerator + divisor - 1n) / divisor), 'aportaciones que faltan');
  // Por aportación: garantía observada ÷ nº de aportaciones = tasa de activación × importe medio de quienes la marcan.
  const projectedRemainingCents = roundDiv(BigInt(remainingContributions) * BigInt(sample.guaranteeCents), BigInt(sample.contributions));
  return { projectedCents: assertSafeCents(input.realizedGuaranteeCents + projectedRemainingCents, 'proyección'), remainingContributions, activationBps, basedOn };
}

export interface InitiativeRevenueInput {
  format: InitiativeFormat;
  /** Comisión por tramos y mantenimiento tal como se publicaron, **con el IVA dentro**: aquí se cuentan por su base. */
  bracketFeeCents: number;
  maintFeeCents: number;
  /**
   * Bonificación comercial del Auto-Impulso ya aplicada al cerrar la campaña (Sprint 5.21, decisión 81), con el IVA dentro: KORUM cobrará de comisión
   * `bracketFeeCents − selfBoostCents`, y la fuente de los tramos cuenta la base de eso, como el asiento de la liquidación. 0 si no se aplicó.
   */
  selfBoostCents?: number;
  /** Mantenimiento ya asentado en el libro mayor, **sin IVA**, que se suma tal cual (una venta de vales no proyecta el suyo: solo cuenta el asentado). */
  maintFeeSettledBaseCents?: number;
  /**
   * Pasarela estimada de la iniciativa (la línea de la meta): si KORUM la cubre (decisión 174) es su coste; si no y la línea lleva el IVA dentro (lo publicado antes del
   * Sprint 5.20a2), KORUM asume su cuota (decisión 161); con el IVA encima (decisión 173), la base de la línea cubre el coste (salvo los céntimos del redondeo al euro, como siempre) y no hay cuota que asumir.
   */
  gatewayFeeCents: number;
  /** La línea se publicó con su IVA encima (decisión 173). */
  gatewayVatOnTop: boolean;
  absorbsGatewayCostByKorum: boolean;
  realizedGuaranteeContributionsCents: number;
  projectedGuaranteeContributionsAt100Cents: number;
  approvedSponsorsFeeCents: number;
  /** Margen de taquilla con el aforo completo, sin IVA; puede ser negativo: lo ya cobrado más las entradas que faltan por `netKorumMarginPerTicketCents` del motor TCO. */
  netDigitalTicketMarginAt100Cents: number;
  /** Margen neto real (sin IVA) de los cargos de Mi Hucha atribuidos a esta iniciativa. */
  allocatedHuchaTopupNetCents: number;
}

/**
 * Las 6 fuentes de una iniciativa proyectadas al 100 %, y el neto: `Σ fuentes − gatewayLossCents`. Lo ya cobrado nunca se
 * pierde: toda campaña con presupuesto proyecta la aportación voluntaria, también si KORUM cubre su pasarela; una de taquilla no la proyecta, pero sí conserva
 * la real. Todo sin IVA. `gatewayLossCents` es lo que la pasarela le cuesta a KORUM: el margen negativo de taquilla; en una campaña con presupuesto, el coste de
 * la pasarela cubierta (`coveredGatewayCents`: la línea sin su IVA encima, o entera si se publicó con el IVA dentro) o, en lo publicado con el IVA dentro y no
 * cubierto, la cuota de IVA de esa línea (`gatewayVatCents`, decisión 161).
 */
export function calculateRevenueBreakdown6Sources(input: InitiativeRevenueInput): {
  sourcesCents: RevenueSources;
  sourcesTotalCents: number;
  gatewayLossCents: number;
  /** De `gatewayLossCents`, la cuota de IVA de la línea de la pasarela que KORUM retiene al liquidar y asume (0 si la cubre, si va encima o en taquilla). */
  gatewayVatCents: number;
  /** De `gatewayLossCents`, el coste de PAYCOMET de una campaña que KORUM cubre a propósito (decisión 174); 0 si no la cubre. */
  coveredGatewayCents: number;
  netRevenueCents: number;
} {
  assertAmount(input.bracketFeeCents, 'comisión por tramos');
  const selfBoostCents = assertAmount(input.selfBoostCents ?? 0, 'bonificación del Auto-Impulso');
  if (selfBoostCents > input.bracketFeeCents) throw new RangeError(`La bonificación del Auto-Impulso (${selfBoostCents}) no puede pasar de la comisión (${input.bracketFeeCents}).`);
  assertAmount(input.maintFeeCents, 'mantenimiento');
  assertSafeCents(input.maintFeeSettledBaseCents ?? 0, 'mantenimiento asentado');
  assertAmount(input.gatewayFeeCents, 'coste de pasarela');
  assertAmount(input.realizedGuaranteeContributionsCents, 'garantía cobrada');
  assertAmount(input.projectedGuaranteeContributionsAt100Cents, 'garantía proyectada');
  assertAmount(input.approvedSponsorsFeeCents, 'fee de patrocinios');
  assertSafeCents(input.netDigitalTicketMarginAt100Cents, 'margen de taquilla');
  assertSafeCents(input.allocatedHuchaTopupNetCents, 'margen de Mi Hucha');

  const isBudget = input.format === 'BUDGET';
  // El pago ofrece la aportación voluntaria en toda campaña con presupuesto, también si KORUM cubre su pasarela (decisión 174, un botón que se pulsa después de publicar).
  const projectsGuarantee = isBudget;
  const ticketMarginCents = isBudget ? 0 : input.netDigitalTicketMarginAt100Cents;

  const sourcesCents: RevenueSources = {
    bracketFeeCents: isBudget ? withoutVat(input.bracketFeeCents - selfBoostCents) : 0,
    supportGuaranteeCents: Math.max(input.realizedGuaranteeContributionsCents, projectsGuarantee ? input.projectedGuaranteeContributionsAt100Cents : 0),
    sponsorFeeCents: input.approvedSponsorsFeeCents,
    digitalTicketFeeCents: Math.max(0, ticketMarginCents),
    maintFeeCents: withoutVat(input.maintFeeCents) + (input.maintFeeSettledBaseCents ?? 0),
    huchaTopupFeeCents: input.allocatedHuchaTopupNetCents
  };
  // El margen de taquilla ya descuenta la pasarela: «absorber» solo añade pérdida en las campañas de presupuesto. La cuota de la línea retenida con el IVA dentro
  // (decisión 161) o la pasarela que KORUM cubre (decisión 174), con la misma cuenta que el tope del Auto-Impulso (`korumGatewayCost`).
  const { gatewayVatCents, coveredGatewayCents } = korumGatewayCost(input);
  const gatewayLossCents = ticketMarginCents < 0 ? -ticketMarginCents : coveredGatewayCents + gatewayVatCents;
  const sourcesTotalCents = sumSources(sourcesCents);
  return { sourcesCents, sourcesTotalCents, gatewayLossCents, gatewayVatCents, coveredGatewayCents, netRevenueCents: assertSafeCents(sourcesTotalCents - gatewayLossCents, 'ingreso neto') };
}

/**
 * Lo que KORUM deja de ingresar, sin IVA, por la bonificación del Auto-Impulso aplicada en una campaña (decisión 81): la base de su comisión entera menos la de
 * la comisión rebajada, la misma diferencia que lleva la línea de la bonificación en su factura. Lo leen el análisis y las filas del BI ya liquidadas.
 */
export function selfBoostForgone(input: { format: string; bracketFeeCents: number; selfBoostCents?: number }): number {
  const selfBoostCents = input.selfBoostCents ?? 0;
  if (input.format !== 'BUDGET' || selfBoostCents <= 0) return 0;
  return withoutVat(input.bracketFeeCents) - withoutVat(input.bracketFeeCents - selfBoostCents);
}

/**
 * 🚨 Retorno negativo (Regla 02 §10, decisiones 165 y 174): el neto es negativo **sin contar** lo que KORUM asume a propósito de la pasarela: la cuota de IVA de la
 * línea que retiene en lo publicado antes del Sprint 5.20a2 (pequeña y conocida) y el coste de PAYCOMET de una campaña que el Super-Admin decidió cubrir. Ninguno es
 * un precio mal puesto ni se arregla con tarifas. La única definición: la usan el análisis y las filas del BI.
 */
export const isNegativeReturn = (netRevenueCents: number, deliberateGatewayCents: number): boolean => netRevenueCents + deliberateGatewayCents < 0;

/**
 * Rentabilidad al 100 % y alertas de cada tabla (Regla 02 §10):
 * 🚨 `isNegativeReturnAlert` si el neto al 100 % es negativo **sin contar la cuota de IVA de la línea de la pasarela que KORUM asume** (decisión 165: es una
 * pérdida pequeña y conocida que no se arregla con tarifas) **ni el coste de PAYCOMET de una campaña que KORUM decidió cubrir** (decisión 174: es una decisión, no
 * un precio mal puesto); ninguno enciende la alarma, aunque los dos restan del neto y del 💎; 💎 `isProfitableSelfBoost` si está recaudando y a KORUM le compensa aportar lo que falta.
 * El 💎 (Sprint 5.21, decisión 81) dice si a KORUM le compensa dejar armado el Auto-Impulso: si al cerrar faltara lo que falta hoy, la bonificación de esa
 * cantidad cabe en su tope (`selfBoostCapCents`) y lo que KORUM ingresaría con la comisión rebajada es positivo. No cuenta nada proyectado (decisión del
 * promotor): si KORUM completa la meta, las aportaciones voluntarias y las entradas que faltaban ya no llegarán. `collectedNetRevenueCents` es lo ya cobrado más
 * la comisión de tramos y el mantenimiento, que se liquidan al completar la meta, y **sin el fee de patrocinio**: KORUM lo conserva aporte o no (Regla 02 §5).
 * El retorno es ese ingreso con la comisión rebajada en lo que falta, todo sin IVA: con una comisión de 350,00 € y 300,00 € por completar, KORUM cobra
 * 50,00 € de comisión, 41,32 € de base, y el 💎 sale con +41,32 € (menos lo que KORUM paga de PAYCOMET en la campaña, que el tope ya deja cubierto).
 */
export function analyzeInitiativeProfitabilityAndSelfBoost(
  input: InitiativeRevenueInput & {
    status: InitiativeStatus;
    goalCents: number;
    raisedCents: number;
    /** Margen de las entradas ya vendidas: margen por entrada × vendidas. */
    netDigitalTicketMarginRealizedCents: number;
  }
) {
  assertAmount(input.goalCents, 'meta');
  assertAmount(input.raisedCents, 'recaudado');
  const breakdown = calculateRevenueBreakdown6Sources(input);
  // Con la bonificación ya aplicada al cerrar, la meta está completa: no falta nada.
  const missingTo100Cents = Math.max(0, input.goalCents - input.raisedCents - (input.selfBoostCents ?? 0));
  const selfBoostCapCentsNow = selfBoostCapCents(input);
  // Solo se mide mientras recauda y si lo que falta cabe en el tope: si no, al cerrar no se aplicaría.
  const fits = input.status === 'FUNDRAISING' && missingTo100Cents > 0 && missingTo100Cents <= selfBoostCapCentsNow;
  // El fee de patrocinio ya cobrado tampoco cuenta (decisión del promotor, 2026-11-11): KORUM lo conserva haya bonificación o no, así que no es ganancia del
  // Auto-Impulso.
  const collectedInput = {
    ...input,
    projectedGuaranteeContributionsAt100Cents: 0,
    netDigitalTicketMarginAt100Cents: input.netDigitalTicketMarginRealizedCents,
    approvedSponsorsFeeCents: 0
  };
  const collected = calculateRevenueBreakdown6Sources(collectedInput);
  // El retorno: lo mismo con la comisión rebajada en lo que falta (la bonificación que se aplicaría al cerrar), si cabe.
  const netProfitAfterBoostCents = fits ? calculateRevenueBreakdown6Sources({ ...collectedInput, selfBoostCents: (input.selfBoostCents ?? 0) + missingTo100Cents }).netRevenueCents : collected.netRevenueCents;
  // La bonificación ya aplicada es una decisión de KORUM, no un precio mal puesto (como la pasarela que decide cubrir): lo que deja de ingresar por ella, sin
  // IVA, no enciende el 🚨.
  const selfBoostForgoneCents = selfBoostForgone(input);
  return {
    ...breakdown,
    collectedNetRevenueCents: collected.netRevenueCents,
    missingTo100Cents,
    selfBoostCapCents: selfBoostCapCentsNow,
    selfBoostForgoneCents,
    netProfitAfterBoostCents,
    isNegativeReturnAlert: isNegativeReturn(breakdown.netRevenueCents, breakdown.gatewayVatCents + breakdown.coveredGatewayCents + selfBoostForgoneCents),
    isProfitableSelfBoost: fits && netProfitAfterBoostCents > 0
  };
}

const SOURCE_ACCOUNT: Record<RevenueSourceKey, LedgerAccount> = {
  bracketFeeCents: 'KORUM_REVENUE_BRACKET',
  supportGuaranteeCents: 'KORUM_REVENUE_GUARANTEE',
  sponsorFeeCents: 'KORUM_REVENUE_SPONSOR_FEE',
  digitalTicketFeeCents: 'KORUM_REVENUE_TICKET_FEE',
  maintFeeCents: 'KORUM_REVENUE_MAINTENANCE',
  huchaTopupFeeCents: 'KORUM_REVENUE_TOPUP_FEE'
};

/**
 * Ingresos reales a partir de los saldos del libro mayor (`getBalancesByAccount`, por plataforma o por entidad). Aquí las
 * fuentes son brutas y los costes van aparte: pasarela neta de lo recuperado, Auto-Impulso, contracargos asumidos, coste de devolver y deudas dadas por perdidas.
 * Sin IVA sin hacer nada más: cada cuenta de ingreso guarda la base (la cuota está en `TAX_PAYABLE_VAT`, que no es ingreso), y la pasarela recuperada es la base
 * de la línea retenida, así que `gatewayNetCostCents` ya incluye la cuota que KORUM asume (decisión 161).
 */
export function calculateRealRevenueFromLedger(balances: ReadonlyArray<{ account: LedgerAccount; balanceCents: number }>): {
  sourcesCents: RevenueSources;
  sourcesTotalCents: number;
  gatewayNetCostCents: number;
  autoBoostExpenseCents: number;
  chargebackLossesCents: number;
  refundFeesCents: number;
  debtWriteOffsCents: number;
  penaltiesCents: number;
  entityPaymentsCents: number;
  netRevenueCents: number;
} {
  const balanceOf = (account: LedgerAccount) => assertSafeCents(balances.find((row) => row.account === account)?.balanceCents ?? 0, `saldo de ${account}`);
  const sourcesCents = Object.fromEntries(REVENUE_SOURCE_KEYS.map((key) => [key, balanceOf(SOURCE_ACCOUNT[key])])) as RevenueSources;
  const sourcesTotalCents = sumSources(sourcesCents);
  const gatewayNetCostCents = balanceOf('GATEWAY_FEES_EXPENSE') - balanceOf('GATEWAY_FEES_RECOVERED');
  const autoBoostExpenseCents = balanceOf('AUTO_BOOST_EXPENSE');
  // Lo asumido de los contracargos y sus tasas (Sprint 5.19b, decisión 72). Lo que sigue en revisión aún no es pérdida. Desde el Sprint 5.20c3d (decisión 225),
  // menos la comisión de PAYCOMET que se reclama a la entidad con un contracargo perdido, sin IVA.
  const chargebackLossesCents = balanceOf('CHARGEBACK_LOSSES') + balanceOf('CHARGEBACK_FEES_EXPENSE') - balanceOf('CHARGEBACK_FEES_RECOVERED');
  // Lo que PAYCOMET cobra por cada devolución (Sprint 5.20a3, decisión 175): un coste más, aparte de los contracargos. Menos lo que paga la entidad por las
  // devoluciones que provoca (Sprint 5.20b2, decisión 179): ese coste lo recupera KORUM con su cargo.
  const refundFeesCents = balanceOf('REFUND_FEES_EXPENSE') - balanceOf('REFUND_FEES_RECOVERED');
  // Lo que el Super-Admin da por perdido de un cargo por devoluciones porque la entidad no lo paga (Sprint 5.20c, decisión 193): el ingreso facturado se queda y
  // la pérdida va aquí. (Rebajar un cargo deshace su ingreso, y lo que se deja de reclamar tras un contracargo es pérdida de contracargos.)
  const debtWriteOffsCents = balanceOf('ORG_DEBT_WRITE_OFFS');
  // Las penalizaciones por incumplimiento (Sprint 5.20c3, decisión 196): indemnizaciones sin IVA, fuera de las 6 fuentes, que suman al neto (netas de lo rebajado).
  // La comisión que correspondía por incumplimiento ya está en la fuente de los tramos.
  const penaltiesCents = balanceOf('KORUM_REVENUE_PENALTY');
  // Lo que las entidades pagan a KORUM desde el panel sin que sea una deuda (Sprint 5.20c4): la aportación voluntaria, sin IVA, y la base de los servicios
  // pedidos. Fuera de las 6 fuentes, como las penalizaciones, y suma al neto (neto de los contracargos, que deshacen su ingreso).
  const entityPaymentsCents = balanceOf('KORUM_REVENUE_ENTITY_SUPPORT') + balanceOf('KORUM_REVENUE_SERVICES');
  return {
    sourcesCents,
    sourcesTotalCents,
    gatewayNetCostCents,
    autoBoostExpenseCents,
    chargebackLossesCents,
    refundFeesCents,
    debtWriteOffsCents,
    penaltiesCents,
    entityPaymentsCents,
    netRevenueCents: assertSafeCents(sourcesTotalCents - gatewayNetCostCents - autoBoostExpenseCents - chargebackLossesCents - refundFeesCents - debtWriteOffsCents + penaltiesCents + entityPaymentsCents, 'ingreso neto real')
  };
}

/** Totales de varias iniciativas para el gráfico de 6 fuentes: suma exactamente lo mismo que las filas de la tabla. */
export function sumRevenueBreakdowns(rows: ReadonlyArray<{ sourcesCents: RevenueSources; gatewayLossCents: number }>): {
  sourcesCents: RevenueSources;
  sourcesTotalCents: number;
  gatewayLossCents: number;
  netRevenueCents: number;
} {
  const sourcesCents = Object.fromEntries(REVENUE_SOURCE_KEYS.map((key) => [key, rows.reduce((total, row) => total + row.sourcesCents[key], 0)])) as RevenueSources;
  const sourcesTotalCents = sumSources(sourcesCents);
  const gatewayLossCents = assertSafeCents(
    rows.reduce((total, row) => total + row.gatewayLossCents, 0),
    'pérdida de pasarela'
  );
  return { sourcesCents, sourcesTotalCents, gatewayLossCents, netRevenueCents: sourcesTotalCents - gatewayLossCents };
}
