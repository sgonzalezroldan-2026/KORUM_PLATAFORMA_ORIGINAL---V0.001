import { voucherFeeMarginCents } from '@/core/ticketing/voucher-rules';
import { calculateSponsorCharge } from '@/core/sponsors/sponsor-pricing';
import type { KorumGlobalRulesCents } from '@/types/korum.types';
import type { RevenueSourceKey } from './bi-analytics.service';
import { bpsOf } from './money';
import { bracketConfigFor, calculateBracketFeeCents, calculateStudioBudgetTCO, gatewayChargeCostCents } from './tco.service';
import { withoutVat } from './vat';

/**
 * Salud de precios (skill korum-tco-calculator §2.1; docs/DECISIONES_TECNICAS.md §6.1). Decisión del promotor: ninguna regla se
 * bloquea. Si una combinación pierde dinero o es incoherente, se avisa con las cifras para que decida el Super-Admin; ninguna
 * función de este módulo impide guardar. Los textos salen de los catálogos (`admin.pricingHealth.<code>`), aquí solo hay cifras.
 *
 * Desde el Sprint 5.20a (decisiones 21 y 164) todo margen se mide **sin IVA**: la gestión de Mi Hucha, los Gastos de gestión digital, la comisión por tramos y la
 * línea de la pasarela llevan el 21 % dentro, y lo que KORUM ingresa es su base. La gestión de comercios ya es una base (su IVA va encima).
 */

export type PricingAlertCode =
  | 'HUCHA_FEE_BELOW_GATEWAY_COST'
  | 'TICKET_FEE_BELOW_GATEWAY_COST'
  | 'VOUCHER_FEE_BELOW_GATEWAY_COST'
  | 'SPONSOR_FEE_BELOW_GATEWAY_COST'
  | 'RULE_VALUE_INVALID'
  | 'BRACKET_THRESHOLDS_INVALID'
  | 'BRACKET_CLIFF'
  | 'BRACKET_RATES_NOT_DECREASING'
  | 'EXEMPT_CAP_NO_REVENUE'
  | 'EXEMPT_CAP_NEGATIVE'
  | 'SOURCE_NEGATIVE_MARGIN';

export type PricingAlertSeverity = 'CRITICAL' | 'WARNING';

export interface PricingAlert {
  code: PricingAlertCode;
  severity: PricingAlertSeverity;
  /** Cifras para el mensaje (importes en céntimos). */
  params: Record<string, number>;
  /** Huella de los valores de configuración implicados: si cambian, una aceptación anterior deja de valer. */
  fingerprint: string;
  /** Ajustes que habría que tocar (para el botón «Ajustar»). */
  settingKeys: string[];
  /** Solo en `SOURCE_NEGATIVE_MARGIN`: la fuente de ingresos afectada. */
  source?: RevenueSourceKey;
}

/** Aceptación guardada en `PlatformSetting` (`pricing.acknowledgements`). */
export interface PricingAcknowledgement {
  code: PricingAlertCode;
  fingerprint: string;
  acknowledgedAt: string;
  note: string;
}

export type ReviewedPricingAlert = PricingAlert & { acknowledgement: PricingAcknowledgement | null };

export const HUCHA_PROBE_AMOUNTS_CENTS = [500, 1000, 2500, 5000, 10000] as const;
export const TICKET_PROBE_PRICES_CENTS = [200, 500, 1000, 2000, 5000] as const;
/**
 * Importes de una compra de vales con los que se prueba su tarifa (los gastos van por compra, no por vale). Llegan hasta la compra más grande realista (50 vales
 * de 100 €): el margen cambia en línea recta con el importe y, si el porcentaje de los vales es menor que el de la pasarela, se pierde en las compras grandes
 * aunque las pequeñas ganen (auditoría financiera del 5.14a).
 */
export const VOUCHER_PROBE_AMOUNTS_CENTS = [100, 300, 500, 1000, 2000, 5000, 25_000, 100_000, 500_000] as const;
/** Niveles de patrocinio de la Regla 02 §5. */
export const SPONSOR_TIERS_CENTS = [10000, 25000, 50000] as const;
/** Cargo de Mi Hucha con el que se explica el aviso si pierde dinero: un importe fácil de imaginar. */
const HUCHA_REFERENCE_AMOUNT_CENTS = 5000;

type RuleKey = keyof KorumGlobalRulesCents;

const GATEWAY_KEYS: readonly RuleKey[] = ['gatewayPctBps', 'gatewayFixedCents'];
const HUCHA_KEYS: readonly RuleKey[] = ['topupFeeCents', 'topupFeeBps', ...GATEWAY_KEYS];
const TICKET_KEYS: readonly RuleKey[] = ['ticketFeeFixedCents', 'ticketFeeBps', ...GATEWAY_KEYS];
const VOUCHER_KEYS: readonly RuleKey[] = ['voucherFeeFixedCents', 'voucherFeeBps', ...GATEWAY_KEYS];
const SPONSOR_KEYS: readonly RuleKey[] = ['sponsorFeeBps', 'sponsorDonationFeeBps', ...GATEWAY_KEYS];
const BRACKET_RATE_KEYS: readonly RuleKey[] = ['t1Bps', 't2Bps', 't3Bps'];
const BRACKET_KEYS: readonly RuleKey[] = ['bracketMode', 't1MaxCents', 't2MaxCents', ...BRACKET_RATE_KEYS, 'exemptLimitCents'];

/** Valores que entran en los cálculos. Por encima de este límite (10 M€ o 10.000.000 %) no es una regla de precios, es una errata. */
const NUMERIC_RULE_KEYS: readonly RuleKey[] = ['exemptLimitCents', 'exemptCapPerCampaignCents', 'exemptCapPerCampaignBps', 't1MaxCents', 't2MaxCents', ...BRACKET_RATE_KEYS, 'sponsorFeeBps', 'sponsorDonationFeeBps', 'gatewayPctBps', 'gatewayFixedCents', 'topupFeeCents', 'topupFeeBps', 'ticketFeeFixedCents', 'ticketFeeBps', 'voucherFeeFixedCents', 'voucherFeeBps'];
const MAX_RULE_VALUE = 1_000_000_000;

const SOURCE_KEYS: Record<RevenueSourceKey, readonly RuleKey[]> = {
  bracketFeeCents: [...BRACKET_KEYS, ...GATEWAY_KEYS],
  supportGuaranteeCents: ['fullIntegrityCheckCents', 'guaranteePresetsCents', 'defaultGuaranteeIdx', ...GATEWAY_KEYS],
  sponsorFeeCents: SPONSOR_KEYS,
  // Entradas y vales ingresan en la misma cuenta (Gastos de gestión digital): el margen de la fuente depende de las dos tarifas.
  digitalTicketFeeCents: [...new Set([...TICKET_KEYS, ...VOUCHER_KEYS])],
  maintFeeCents: ['maintActive', 'maintPerInitCents', 'maintAnnualCapCents', ...GATEWAY_KEYS],
  huchaTopupFeeCents: HUCHA_KEYS
};

/** Texto estable y legible: se puede calcular también en el navegador, mientras se edita un campo. */
function fingerprintOf(code: PricingAlertCode, rules: KorumGlobalRulesCents, keys: readonly RuleKey[], scope = ''): string {
  const values = [...keys].sort().map((key) => `${key}=${String(rules[key])}`);
  return [code, scope, ...values].filter((part) => part !== '').join('|');
}

/**
 * Margen de KORUM en un cobro con su gestión encima (`fijo + %` del importe): la gestión sin su IVA menos lo que PAYCOMET cobra sobre lo cobrado de verdad, el
 * importe más la gestión. Lo comparten Mi Hucha (por cargo) y las entradas (por entrada); los vales hacen la misma cuenta con su propia validación
 * (`voucherFeeMarginCents`).
 */
function addedFeeMarginCents(amountCents: number, fee: { fixedCents: number; pctBps: number }, gateway: { pctBps: number; fixedCents: number }): { feeCents: number; feeBaseCents: number; gatewayCostCents: number; marginCents: number } {
  const feeCents = fee.fixedCents + bpsOf(amountCents, fee.pctBps);
  const feeBaseCents = withoutVat(feeCents);
  const gatewayCostCents = gatewayChargeCostCents(amountCents + feeCents, gateway);
  return { feeCents, feeBaseCents, gatewayCostCents, marginCents: feeBaseCents - gatewayCostCents };
}

function evaluateHuchaFee(rules: KorumGlobalRulesCents, gateway: { pctBps: number; fixedCents: number }): PricingAlert | null {
  const chargeAt = (amountCents: number) => addedFeeMarginCents(amountCents, { fixedCents: rules.topupFeeCents, pctBps: rules.topupFeeBps }, gateway);
  const marginAt = (amountCents: number) => chargeAt(amountCents).marginCents;
  const losing = HUCHA_PROBE_AMOUNTS_CENTS.filter((amountCents) => marginAt(amountCents) < 0);
  if (losing.length === 0) return null;

  const referenceCents = losing.find((amountCents) => amountCents === HUCHA_REFERENCE_AMOUNT_CENTS) ?? losing[losing.length - 1]!;
  const largestProbeCents = HUCHA_PROBE_AMOUNTS_CENTS[HUCHA_PROBE_AMOUNTS_CENTS.length - 1]!;
  // En euros enteros, dentro de los importes probados. Lo normal es perder con los cargos altos («rentable hasta»); si el
  // porcentaje del fee supera al de la pasarela, se pierde con los bajos («rentable desde»).
  let profitableUpToCents = 0;
  for (let cents = 100; cents <= largestProbeCents && marginAt(cents) >= 0; cents += 100) profitableUpToCents = cents;
  let profitableFromCents = 0;
  for (let cents = largestProbeCents; cents >= 100 && marginAt(cents) >= 0; cents -= 100) profitableFromCents = cents;

  const reference = chargeAt(referenceCents);
  return {
    code: 'HUCHA_FEE_BELOW_GATEWAY_COST',
    severity: 'CRITICAL',
    params: {
      amountCents: referenceCents,
      gatewayCostCents: reference.gatewayCostCents,
      feeCents: reference.feeCents,
      feeBaseCents: reference.feeBaseCents,
      lossCents: -reference.marginCents,
      profitableUpToCents,
      profitableFromCents
    },
    fingerprint: fingerprintOf('HUCHA_FEE_BELOW_GATEWAY_COST', rules, HUCHA_KEYS),
    settingKeys: [...HUCHA_KEYS]
  };
}

/** El peor importe de prueba en el que unos Gastos de gestión digital no dejan margen positivo sobre PAYCOMET, o `null` si todos lo dejan. */
export interface DigitalFeeShortfall {
  /** Precio de la entrada o importe de la compra de vales probados. */
  amountCents: number;
  feeCents: number;
  /** La gestión sin su IVA: lo que KORUM ingresa de ella y con lo que se mide el margen (decisión 164). */
  feeBaseCents: number;
  gatewayCostCents: number;
  /** Lo que se pierde (0 si el margen es justo 0, que tampoco vale: Regla 02 §6). */
  lossCents: number;
}

/**
 * ¿Cubren unos Gastos de gestión digital el coste de PAYCOMET? Con la gestión encima (`ADD`, el caso que la consola prueba) y los importes de prueba de cada tipo
 * (`TICKET_PROBE_PRICES_CENTS` por entrada, `VOUCHER_PROBE_AMOUNTS_CENTS` por compra de vales). La usan la salud de precios (tarifas globales) y, desde el Sprint 5.18b,
 * la ficha 360º (tarifa propia de una entidad): una tarifa que no los cubre deja a la entidad sin poder publicar entradas o vales (decisiones 74 y 147).
 */
export function digitalFeeShortfall(kind: 'TICKET' | 'VOUCHER', fee: { fixedCents: number; pctBps: number }, gateway: { pctBps: number; fixedCents: number }): DigitalFeeShortfall | null {
  const probes =
    kind === 'TICKET'
      ? TICKET_PROBE_PRICES_CENTS.map((priceCents) => ({ amountCents: priceCents, ...addedFeeMarginCents(priceCents, fee, gateway) }))
      : VOUCHER_PROBE_AMOUNTS_CENTS.map((grossCents) => ({ amountCents: grossCents, ...voucherFeeMarginCents(grossCents, fee, gateway) }));
  const worst = probes.reduce((lowest, probe) => (probe.marginCents < lowest.marginCents ? probe : lowest));
  if (worst.marginCents > 0) return null;
  return { amountCents: worst.amountCents, feeCents: worst.feeCents, feeBaseCents: worst.feeBaseCents, gatewayCostCents: worst.gatewayCostCents, lossCents: Math.abs(worst.marginCents) };
}

/** Regla 02 §6: el margen de una entrada debe ser estrictamente positivo; a coste cero tampoco está cubierta. */
function evaluateTicketFee(rules: KorumGlobalRulesCents, gateway: { pctBps: number; fixedCents: number }): PricingAlert | null {
  const worst = digitalFeeShortfall('TICKET', { fixedCents: rules.ticketFeeFixedCents, pctBps: rules.ticketFeeBps }, gateway);
  if (!worst) return null;
  return {
    code: 'TICKET_FEE_BELOW_GATEWAY_COST',
    severity: 'CRITICAL',
    params: { priceCents: worst.amountCents, feeCents: worst.feeCents, feeBaseCents: worst.feeBaseCents, gatewayCostCents: worst.gatewayCostCents, lossCents: worst.lossCents },
    fingerprint: fingerprintOf('TICKET_FEE_BELOW_GATEWAY_COST', rules, TICKET_KEYS),
    settingKeys: [...TICKET_KEYS]
  };
}

/** Lo mismo para los vales, con su tarifa propia y por compra (Sprint 5.14a): el margen de cada compra probada debe ser estrictamente positivo. */
function evaluateVoucherFee(rules: KorumGlobalRulesCents, gateway: { pctBps: number; fixedCents: number }): PricingAlert | null {
  const worst = digitalFeeShortfall('VOUCHER', { fixedCents: rules.voucherFeeFixedCents, pctBps: rules.voucherFeeBps }, gateway);
  if (!worst) return null;
  return {
    code: 'VOUCHER_FEE_BELOW_GATEWAY_COST',
    severity: 'CRITICAL',
    params: { amountCents: worst.amountCents, feeCents: worst.feeCents, feeBaseCents: worst.feeBaseCents, gatewayCostCents: worst.gatewayCostCents, lossCents: worst.lossCents },
    fingerprint: fingerprintOf('VOUCHER_FEE_BELOW_GATEWAY_COST', rules, VOUCHER_KEYS),
    settingKeys: [...VOUCHER_KEYS]
  };
}

/**
 * La gestión de un comercio no cubre la pasarela de su cobro, en alguno de los dos modos (Sprint 5.16a): la pasarela se paga sobre todo lo que se cobra
 * (nivel, IVA de la entidad en publicidad, gestión y su IVA). Un solo aviso con el peor caso y su modo (`advertising`: 1 publicidad, 0 donación).
 */
function evaluateSponsorFee(rules: KorumGlobalRulesCents, gateway: { pctBps: number; fixedCents: number }): PricingAlert | null {
  const modes = [
    { mode: 'DONATION' as const, feeBps: rules.sponsorDonationFeeBps },
    { mode: 'ADVERTISING' as const, feeBps: rules.sponsorFeeBps }
  ];
  const probes = modes.flatMap(({ mode, feeBps }) =>
    SPONSOR_TIERS_CENTS.map((tierCents) => {
      const charge = calculateSponsorCharge(tierCents, feeBps, mode);
      const gatewayCostCents = gatewayChargeCostCents(charge.totalChargedCents, gateway);
      return { tierCents, advertising: mode === 'ADVERTISING' ? 1 : 0, feeCents: charge.feeCents, gatewayCostCents, marginCents: charge.feeCents - gatewayCostCents };
    })
  );
  const worst = probes.reduce((lowest, probe) => (probe.marginCents < lowest.marginCents ? probe : lowest));
  if (worst.marginCents >= 0) return null;
  return {
    code: 'SPONSOR_FEE_BELOW_GATEWAY_COST',
    severity: 'CRITICAL',
    params: { tierCents: worst.tierCents, advertising: worst.advertising, feeCents: worst.feeCents, gatewayCostCents: worst.gatewayCostCents, lossCents: -worst.marginCents },
    fingerprint: fingerprintOf('SPONSOR_FEE_BELOW_GATEWAY_COST', rules, SPONSOR_KEYS),
    settingKeys: [...SPONSOR_KEYS]
  };
}

/** Un valor vacío, negativo o con decimales mientras se edita: se avisa y no se evalúa nada más, porque las cifras no significarían nada. */
function evaluateRuleValues(rules: KorumGlobalRulesCents): PricingAlert | null {
  const isValid = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= MAX_RULE_VALUE;
  const invalid = NUMERIC_RULE_KEYS.filter((key) => !isValid(rules[key]));
  if (invalid.length === 0) return null;
  return {
    code: 'RULE_VALUE_INVALID',
    severity: 'CRITICAL',
    params: { invalidCount: invalid.length },
    fingerprint: fingerprintOf('RULE_VALUE_INVALID', rules, invalid),
    settingKeys: [...invalid]
  };
}

/** Umbrales cruzados: el motor deja vacío el tramo 2 y sigue funcionando, pero seguro que no es lo que se quería. */
function evaluateBracketThresholds(rules: KorumGlobalRulesCents): PricingAlert | null {
  if (rules.t1MaxCents <= rules.t2MaxCents) return null;
  const keys: readonly RuleKey[] = ['t1MaxCents', 't2MaxCents'];
  return {
    code: 'BRACKET_THRESHOLDS_INVALID',
    severity: 'CRITICAL',
    params: { t1MaxCents: rules.t1MaxCents, t2MaxCents: rules.t2MaxCents },
    fingerprint: fingerprintOf('BRACKET_THRESHOLDS_INVALID', rules, keys),
    settingKeys: [...keys]
  };
}

/** Solo en `FLAT`: un céntimo más de presupuesto en un umbral paga menos comisión. Un aviso por código: el primer salto y el mayor. */
function evaluateBracketCliff(rules: KorumGlobalRulesCents): PricingAlert | null {
  if (rules.bracketMode !== 'FLAT' || rules.t1MaxCents > rules.t2MaxCents) return null;
  const config = bracketConfigFor(rules);
  const cliffs = [...new Set([rules.t1MaxCents, rules.t2MaxCents])]
    .map((thresholdCents) => ({
      thresholdCents,
      feeAtCents: calculateBracketFeeCents(thresholdCents, rules.exemptLimitCents, config).feeCents,
      feeAboveCents: calculateBracketFeeCents(thresholdCents + 1, rules.exemptLimitCents, config).feeCents
    }))
    .filter((cliff) => cliff.feeAboveCents < cliff.feeAtCents);
  const first = cliffs[0];
  if (!first) return null;
  return {
    code: 'BRACKET_CLIFF',
    severity: 'WARNING',
    params: {
      ...first,
      exemptCents: rules.exemptLimitCents,
      dropCents: first.feeAtCents - first.feeAboveCents,
      worstDropCents: Math.max(...cliffs.map((cliff) => cliff.feeAtCents - cliff.feeAboveCents)),
      cliffCount: cliffs.length
    },
    fingerprint: fingerprintOf('BRACKET_CLIFF', rules, BRACKET_KEYS),
    settingKeys: [...BRACKET_KEYS]
  };
}

function evaluateBracketRates(rules: KorumGlobalRulesCents): PricingAlert | null {
  if (rules.t1Bps >= rules.t2Bps && rules.t2Bps >= rules.t3Bps) return null;
  return {
    code: 'BRACKET_RATES_NOT_DECREASING',
    severity: 'WARNING',
    params: { t1Bps: rules.t1Bps, t2Bps: rules.t2Bps, t3Bps: rules.t3Bps },
    fingerprint: fingerprintOf('BRACKET_RATES_NOT_DECREASING', rules, BRACKET_RATE_KEYS),
    settingKeys: [...BRACKET_RATE_KEYS]
  };
}

/** Tamaños de campaña (lo que recibe la entidad) con los que se prueba el tope de descuento: de 500 € a 10.000 €. */
export const EXEMPT_CAP_PROBE_NETS_CENTS = [50_000, 100_000, 200_000, 300_000, 500_000, 1_000_000] as const;
/** Peor caso de los cobros de una campaña: todas las aportaciones de la donación mínima (5 €, decisión 73). */
const WORST_DONATION_CENTS = 500;
/** Aportación con la que el Estudio estima los cobros si la entidad no cambia la sugerida (la de lanzamiento, 25 €). */
const REFERENCE_DONATION_CENTS = 2500;
const EXEMPT_CAP_KEYS: readonly RuleKey[] = ['exemptCapPerCampaignCents', 'exemptCapPerCampaignBps', 'exemptLimitCents', 'bracketMode', 't1MaxCents', 't2MaxCents', 't1Bps', 't2Bps', 't3Bps', ...GATEWAY_KEYS];

/**
 * Tope de descuento por campaña (Sprint 5.18a2, N29, decisión 136). Con la exención más alta que puede tener una entidad (el exento del curso, la beca de la medalla
 * más alta y, desde el Sprint 5.25e, todas las exenciones por recomendación del curso con el programa encendido) y los topes elegidos, prueba campañas de 500 € a 10.000 €:
 * - `EXEMPT_CAP_NO_REVENUE`: alguna sale sin comisión para KORUM (ingreso 0).
 * - `EXEMPT_CAP_NEGATIVE`: alguna deja a KORUM en negativo: su comisión no cubre la pasarela que la meta no llega a pagar en el peor caso (todas las aportaciones de 5 €,
 *   más cobros de los estimados con la aportación sugerida de 25 €).
 * Sin IVA (Sprint 5.20a, decisión 21): la comisión que cuenta es su base, y de la línea de la pasarela de la meta KORUM recupera su base; desde el Sprint 5.20a2 la
 * línea de una campaña nueva lleva su IVA encima (decisión 173), así que esa base cubre el coste estimado de PAYCOMET (más los céntimos del redondeo al euro).
 * El mantenimiento no se cuenta: deja de cobrarse al llegar a su tope anual, así que el peor caso es sin él. La categoría exenta no entra (sigue al 0 %, decisión 136), ni el
 * Auto-Impulso (lo vigila su aviso 💎).
 */
function evaluateExemptCap(rules: KorumGlobalRulesCents, maxMedalGrantCents: number, maxReferralExemptCents: number): PricingAlert[] {
  const bracketConfig = bracketConfigFor(rules);
  const gateway = { pctBps: rules.gatewayPctBps, fixedCents: rules.gatewayFixedCents };
  const probes = EXEMPT_CAP_PROBE_NETS_CENTS.map((netCents) => {
    const tco = calculateStudioBudgetTCO({
      costMatCents: netCents,
      costInstCents: 0,
      contingencyBps: 0,
      isCategoryExempt: false,
      baseExemptRemainingCents: rules.exemptLimitCents,
      medalGrantAvailableCents: maxMedalGrantCents,
      referralExemptAvailableCents: maxReferralExemptCents,
      exemptCap: { maxCents: rules.exemptCapPerCampaignCents, maxBps: rules.exemptCapPerCampaignBps },
      bracketConfig,
      maintConfig: { active: false, perInitCents: 0, annualCapCents: 0, alreadyChargedOrReservedCents: 0 },
      gatewayConfig: { ...gateway, defaultDonationTicketCents: REFERENCE_DONATION_CENTS },
      gatewayVatOnTop: true
    });
    const worstGatewayCents = bpsOf(tco.finalGoalCents, gateway.pctBps) + Math.ceil(tco.finalGoalCents / WORST_DONATION_CENTS) * gateway.fixedCents;
    const uncoveredCents = Math.max(0, worstGatewayCents - withoutVat(tco.gatewayFeeCents));
    return { netCents, exemptCents: tco.defaultExemptUsedCents + tco.medalExemptUsedCents + tco.referralExemptUsedCents, feeCents: tco.bracketFeeCents, feeBaseCents: withoutVat(tco.bracketFeeCents), uncoveredCents };
  });
  const alerts: PricingAlert[] = [];
  const free = probes.filter((probe) => probe.feeCents === 0);
  const largestFree = free[free.length - 1];
  if (largestFree) {
    alerts.push({
      code: 'EXEMPT_CAP_NO_REVENUE',
      severity: 'WARNING',
      params: { netCents: largestFree.netCents, exemptCents: largestFree.exemptCents, maxExemptCents: rules.exemptLimitCents + maxMedalGrantCents + maxReferralExemptCents, capCents: rules.exemptCapPerCampaignCents, capBps: rules.exemptCapPerCampaignBps },
      fingerprint: fingerprintOf('EXEMPT_CAP_NO_REVENUE', rules, EXEMPT_CAP_KEYS, `medal=${maxMedalGrantCents},referral=${maxReferralExemptCents}`),
      settingKeys: ['exemptCapPerCampaignCents', 'exemptCapPerCampaignBps']
    });
  }
  // Una comisión de 0 tampoco cubre la pasarela del peor caso: también es «en negativo» (auditoría financiera del 5.18a2, H2).
  const losing = probes.filter((probe) => probe.feeBaseCents < probe.uncoveredCents);
  const worst = losing.reduce<(typeof probes)[number] | null>((acc, probe) => (acc === null || probe.uncoveredCents - probe.feeBaseCents > acc.uncoveredCents - acc.feeBaseCents ? probe : acc), null);
  if (worst) {
    alerts.push({
      code: 'EXEMPT_CAP_NEGATIVE',
      severity: 'CRITICAL',
      params: { netCents: worst.netCents, exemptCents: worst.exemptCents, feeCents: worst.feeCents, feeBaseCents: worst.feeBaseCents, uncoveredCents: worst.uncoveredCents, lossCents: worst.uncoveredCents - worst.feeBaseCents, capCents: rules.exemptCapPerCampaignCents, capBps: rules.exemptCapPerCampaignBps },
      fingerprint: fingerprintOf('EXEMPT_CAP_NEGATIVE', rules, EXEMPT_CAP_KEYS, `medal=${maxMedalGrantCents},referral=${maxReferralExemptCents}`),
      settingKeys: ['exemptCapPerCampaignCents', 'exemptCapPerCampaignBps']
    });
  }
  return alerts;
}

/**
 * Avisos de las reglas de precio, los `CRITICAL` primero. `realSourceMarginsCents` son los márgenes reales del libro mayor en el
 * periodo visible (ingreso menos pasarela de esos cobros), que llegan con el BI del Sprint 5.1. La huella de ese aviso no incluye
 * el margen: cambia con cada cobro, y una aceptación solo debe caducar si cambia la configuración.
 * Nunca lanza, sea cual sea el valor editado: `RULE_VALUE_INVALID` sustituye a los cálculos que ese valor haría imposibles.
 */
export interface PricingHealthOptions {
  /**
   * Mi Hucha encendida (`hucha.mode = PLEDGE`). Apagada (Sprint 5.15, `R-32`), su tarifa no cobra nada y no se avisa de ella: un aviso crítico de una función
   * apagada solo distrae. Lo que ya se cobró sí cuenta (su margen real sigue en los avisos de cada fuente).
   */
  huchaEnabled?: boolean;
  /** Beca de la medalla más alta (motor de reglas): con ella se prueba el tope de descuento por campaña (Sprint 5.18a2). Sin ella, 0. */
  maxMedalGrantCents?: number;
  /**
   * Lo más que una entidad puede tener por recomendaciones en un curso (Sprint 5.25e): el importe por el tope por curso, con el programa encendido; apagado, 0. Cuenta
   * en la prueba del tope de descuento por campaña. Sin él, 0.
   */
  maxReferralExemptCents?: number;
}

export function evaluatePricingHealth(rules: KorumGlobalRulesCents, realSourceMarginsCents: Partial<Record<RevenueSourceKey, number>> = {}, options: PricingHealthOptions = {}): PricingAlert[] {
  const invalidValues = evaluateRuleValues(rules);
  if (invalidValues) return [invalidValues];

  const gateway = { pctBps: rules.gatewayPctBps, fixedCents: rules.gatewayFixedCents };
  const sourceAlerts = Object.entries(realSourceMarginsCents)
    .filter(([, marginCents]) => marginCents < 0)
    .map(([key, marginCents]): PricingAlert => {
      const source = key as RevenueSourceKey;
      return {
        code: 'SOURCE_NEGATIVE_MARGIN',
        severity: 'CRITICAL',
        source,
        params: { marginCents },
        fingerprint: fingerprintOf('SOURCE_NEGATIVE_MARGIN', rules, SOURCE_KEYS[source], source),
        settingKeys: [...SOURCE_KEYS[source]]
      };
    });

  return [
    options.huchaEnabled === false ? null : evaluateHuchaFee(rules, gateway),
    evaluateTicketFee(rules, gateway),
    evaluateVoucherFee(rules, gateway),
    evaluateSponsorFee(rules, gateway),
    ...sourceAlerts,
    evaluateBracketThresholds(rules),
    evaluateBracketCliff(rules),
    evaluateBracketRates(rules),
    ...evaluateExemptCap(rules, Math.max(0, options.maxMedalGrantCents ?? 0), Math.max(0, options.maxReferralExemptCents ?? 0))
  ]
    .filter((alert): alert is PricingAlert => alert !== null)
    // Los críticos primero, sin cambiar el orden dentro de cada gravedad.
    .sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'CRITICAL' ? -1 : 1));
}

/**
 * Cruza los avisos con las aceptaciones. Un aviso aceptado no desaparece (se muestra atenuado); si cambia su huella, vuelve a
 * saltar como nuevo porque la aceptación ya no coincide.
 */
export function reviewPricingAlerts(alerts: readonly PricingAlert[], acknowledgements: readonly PricingAcknowledgement[]): ReviewedPricingAlert[] {
  return alerts.map((alert) => ({
    ...alert,
    acknowledgement: acknowledgements.find((ack) => ack.code === alert.code && ack.fingerprint === alert.fingerprint) ?? null
  }));
}

/** Insignia de la cabecera de `/admin`: avisos sin aceptar, y si alguno es crítico (banner de la portada). */
export function countOpenPricingAlerts(reviewed: readonly ReviewedPricingAlert[]): { open: number; openCritical: number } {
  const open = reviewed.filter((alert) => alert.acknowledgement === null);
  return { open: open.length, openCritical: open.filter((alert) => alert.severity === 'CRITICAL').length };
}

/** Compra de vales de muestra del validador en vivo de su tarifa: 10 € en vales. */
export const VOUCHER_SAMPLE_AMOUNT_CENTS = 1000;

/** Lo que ve quien edita la tarifa de los vales mientras escribe, con una compra de muestra. Mismas fórmulas que `VOUCHER_FEE_BELOW_GATEWAY_COST`; `null` si aún no se puede calcular. */
export function sampleVoucherMargin(rules: Pick<KorumGlobalRulesCents, 'voucherFeeFixedCents' | 'voucherFeeBps' | 'gatewayPctBps' | 'gatewayFixedCents'>, grossCents: number = VOUCHER_SAMPLE_AMOUNT_CENTS): { grossCents: number; feeCents: number; feeBaseCents: number; gatewayCostCents: number; marginCents: number } | null {
  const values = [rules.voucherFeeFixedCents, rules.voucherFeeBps, rules.gatewayPctBps, rules.gatewayFixedCents];
  if (!values.every((value) => Number.isSafeInteger(value) && value >= 0 && value <= MAX_RULE_VALUE)) return null;
  return { grossCents, ...voucherFeeMarginCents(grossCents, { fixedCents: rules.voucherFeeFixedCents, pctBps: rules.voucherFeeBps }, { pctBps: rules.gatewayPctBps, fixedCents: rules.gatewayFixedCents }) };
}

/** Importe de referencia del validador en vivo de los gastos de gestión digital (prototipo `validateTicketFeeCoverageLive`): una entrada de 5 €. */
export const TICKET_SAMPLE_PRICE_CENTS = 500;

/**
 * Lo que ve quien edita los gastos de gestión digital mientras escribe: con una entrada del precio de muestra, cuánto cobra KORUM de gestión, cuánto cuesta la
 * pasarela sobre `precio + gestión` y qué margen queda. Mismas fórmulas que `TICKET_FEE_BELOW_GATEWAY_COST` (el aviso con la cifra y el botón «Ajustar» sale de ahí).
 * Nunca lanza con valores que aún no se pueden calcular: devuelve `null`.
 */
export function sampleTicketMargin(rules: Pick<KorumGlobalRulesCents, 'ticketFeeFixedCents' | 'ticketFeeBps' | 'gatewayPctBps' | 'gatewayFixedCents'>, priceCents: number = TICKET_SAMPLE_PRICE_CENTS): { priceCents: number; feeCents: number; feeBaseCents: number; gatewayCostCents: number; marginCents: number } | null {
  const values = [rules.ticketFeeFixedCents, rules.ticketFeeBps, rules.gatewayPctBps, rules.gatewayFixedCents];
  if (!values.every((value) => Number.isSafeInteger(value) && value >= 0 && value <= MAX_RULE_VALUE)) return null;
  return { priceCents, ...addedFeeMarginCents(priceCents, { fixedCents: rules.ticketFeeFixedCents, pctBps: rules.ticketFeeBps }, { pctBps: rules.gatewayPctBps, fixedCents: rules.gatewayFixedCents }) };
}
