import { describe, expect, it } from 'vitest';
import {
  countOpenPricingAlerts,
  evaluatePricingHealth,
  reviewPricingAlerts,
  type PricingAcknowledgement,
  type PricingAlertCode
} from '@/core/finance/pricing-health';
import { loadSeedData } from '@/seed/seed-types';
import type { KorumGlobalRulesCents } from '@/types/korum.types';

const defaults: KorumGlobalRulesCents = loadSeedData().globalRules;
const codes = (rules: KorumGlobalRulesCents) => evaluatePricingHealth(rules).map((alert) => alert.code);
const alertOf = (rules: KorumGlobalRulesCents, code: PricingAlertCode) => evaluatePricingHealth(rules).find((alert) => alert.code === code);

describe('QA-FIN06 · salud de precios con los valores por defecto', () => {
  it('produce exactamente HUCHA_FEE_BELOW_GATEWAY_COST y BRACKET_CLIFF, con el crítico primero', () => {
    expect(codes(defaults)).toEqual(['HUCHA_FEE_BELOW_GATEWAY_COST', 'BRACKET_CLIFF']);
  });

  it('Mi Hucha: un cargo de 50 € cuesta 0,59 €, cobra 0,25 € (0,21 € sin IVA) y pierde 0,38 €; es rentable hasta 12 €', () => {
    // 25 con el IVA dentro = 21 de base (cuota round(25 × 21 / 121) = 4). PAYCOMET cobra sobre lo cobrado de verdad (50,25 €): 50 + 9 = 59; 21 − 59 = −38.
    // Con 12 € se cobran 12,25 € y la pasarela es 12 + 9 = 21 (margen 0); con 13 €, 22.
    expect(alertOf(defaults, 'HUCHA_FEE_BELOW_GATEWAY_COST')).toMatchObject({
      severity: 'CRITICAL',
      params: { amountCents: 5_000, gatewayCostCents: 59, feeCents: 25, feeBaseCents: 21, lossCents: 38, profitableUpToCents: 1_200, profitableFromCents: 0 }
    });
  });

  it('efecto escalón: con 1.000 € exentos, 5.000,00 € paga 200 € y 5.000,01 € paga 160 €, en los dos umbrales', () => {
    expect(alertOf(defaults, 'BRACKET_CLIFF')).toMatchObject({
      severity: 'WARNING',
      params: { thresholdCents: 500_000, feeAtCents: 20_000, feeAboveCents: 16_000, exemptCents: 100_000, dropCents: 4_000, worstDropCents: 14_000, cliffCount: 2 }
    });
  });

  it('cada aviso indica los ajustes que hay que tocar', () => {
    expect(alertOf(defaults, 'HUCHA_FEE_BELOW_GATEWAY_COST')?.settingKeys).toEqual(expect.arrayContaining(['topupFeeCents', 'topupFeeBps', 'gatewayPctBps', 'gatewayFixedCents']));
    expect(alertOf(defaults, 'BRACKET_CLIFF')?.settingKeys).toEqual(expect.arrayContaining(['bracketMode', 't1MaxCents', 't2MaxCents', 'exemptLimitCents']));
  });
});

describe('cada código salta cuando debe y solo cuando debe', () => {
  it('Mi Hucha con 1,25 % + 0,13 € no avisa: sin IVA sigue por encima de la pasarela en todos los cargos', () => {
    // Con 5 €: 13 + 6 = 19 con el IVA dentro = 16 de base, frente a 14 de pasarela (+2); con 100 €: 138 = 114 de base, frente a 110 de pasarela sobre los
    // 101,38 € cobrados (+4).
    expect(codes({ ...defaults, topupFeeCents: 13, topupFeeBps: 125 })).not.toContain('HUCHA_FEE_BELOW_GATEWAY_COST');
    // La de antes, 1 % + 0,10 €, ya no basta: sin su IVA, un cargo de 5 € deja 15 = 12 de base frente a 14 de pasarela. Con 50 €: 60 = 50 de base, frente a
    // 51 + 9 = 60 de pasarela sobre los 50,60 € cobrados (−10).
    expect(alertOf({ ...defaults, topupFeeCents: 10, topupFeeBps: 100 }, 'HUCHA_FEE_BELOW_GATEWAY_COST')?.params).toMatchObject({ amountCents: 5_000, feeCents: 60, feeBaseCents: 50, gatewayCostCents: 60, lossCents: 10 });
  });

  it('Mi Hucha justo a coste no avisa: no pierde dinero', () => {
    // 1,22 % + 0,11 €: la pasarela (1 % + 0,09 €) con su IVA encima y lo justo para pagarla también sobre la propia gestión. Con 5 €: 17 = 14 de base, frente a
    // 14; con 10 €: 23 = 19, frente a 19; con 25 €: 42 = 35, frente a 34 (+1); con 50 €: 72 = 60, frente a 60; con 100 €: 133 = 110, frente a 110. Nunca negativo.
    expect(codes({ ...defaults, topupFeeCents: 11, topupFeeBps: 122 })).not.toContain('HUCHA_FEE_BELOW_GATEWAY_COST');
    // Con 1,21 % ya no llega en el cargo de 100 €: 132 = 109 de base, frente a 101 + 9 = 110 sobre los 101,32 € cobrados (−1).
    expect(alertOf({ ...defaults, topupFeeCents: 11, topupFeeBps: 121 }, 'HUCHA_FEE_BELOW_GATEWAY_COST')?.params).toMatchObject({ amountCents: 10_000, feeCents: 132, feeBaseCents: 109, gatewayCostCents: 110, lossCents: 1 });
  });

  it('Mi Hucha con porcentaje alto y sin fijo pierde en los cargos bajos: rentable desde, no hasta', () => {
    // 2 % sin fijo: con 5 €, 10 = 8 de base frente a 14 (−6); con 10 €, 20 = 17 frente a 19 (−2), el último que pierde; con 14 €, 28 = 23 frente a 23 (0);
    // con 13 €, 26 = 21 frente a 22 (−1). Rentable desde 14 €.
    expect(alertOf({ ...defaults, topupFeeCents: 0, topupFeeBps: 200 }, 'HUCHA_FEE_BELOW_GATEWAY_COST')?.params).toMatchObject({ amountCents: 1_000, feeCents: 20, feeBaseCents: 17, lossCents: 2, profitableUpToCents: 0, profitableFromCents: 1_400 });
  });

  it('si no se llega a cubrir nunca, ni desde ni hasta', () => {
    expect(alertOf({ ...defaults, topupFeeCents: 0, topupFeeBps: 0 }, 'HUCHA_FEE_BELOW_GATEWAY_COST')?.params).toMatchObject({ profitableUpToCents: 0, profitableFromCents: 0 });
  });

  it('los gastos de gestión digital por debajo de la pasarela avisan con el peor precio', () => {
    expect(alertOf({ ...defaults, ticketFeeFixedCents: 5, ticketFeeBps: 0 }, 'TICKET_FEE_BELOW_GATEWAY_COST')).toMatchObject({
      severity: 'CRITICAL',
      // Entrada de 50 € + 0,05 €: 50 cts + 9 cts de pasarela, frente a 4 cts de gestión sin IVA (5 − 1 de cuota).
      params: { priceCents: 5_000, feeCents: 5, feeBaseCents: 4, gatewayCostCents: 59, lossCents: 55 }
    });
  });

  it('una entrada a margen cero también avisa (la Regla 02 §6 exige margen positivo)', () => {
    // 2 € + 0,13 €: 2 cts + 9 cts de pasarela = 11 cts de coste, justo la base de los 13 cts de gestión (13 − 2 de IVA). Margen 0 en el precio de prueba más bajo y
    // negativo en los altos.
    expect(alertOf({ ...defaults, ticketFeeFixedCents: 13, ticketFeeBps: 0 }, 'TICKET_FEE_BELOW_GATEWAY_COST')?.params).toMatchObject({ priceCents: 5_000, feeCents: 13, feeBaseCents: 11, gatewayCostCents: 59, lossCents: 48 });
    // Con pasarela fija de 10 cts: 0,13 € + 1 % deja, sin IVA, de 12 cts (entrada de 2 €: 15 − 3) a 52 cts (50 €: 63 − 11). Siempre por encima: no avisa.
    expect(alertOf({ ...defaults, ticketFeeFixedCents: 13, ticketFeeBps: 100, gatewayFixedCents: 10, gatewayPctBps: 0 }, 'TICKET_FEE_BELOW_GATEWAY_COST')).toBeUndefined();
    // 0,12 € fijos = 10 de base (cuota 2), justo los 10 cts de la pasarela en todos los precios: margen 0, avisa sin pérdida.
    expect(alertOf({ ...defaults, ticketFeeFixedCents: 12, ticketFeeBps: 0, gatewayFixedCents: 10, gatewayPctBps: 0 }, 'TICKET_FEE_BELOW_GATEWAY_COST')?.params).toMatchObject({ feeCents: 12, feeBaseCents: 10, gatewayCostCents: 10, lossCents: 0 });
    // La combinación que antes no avisaba (0,10 € + 1 %) ya tiene margen 0 en la entrada de 2 €: 12 = 10 de base, frente a 10 de pasarela.
    expect(alertOf({ ...defaults, ticketFeeFixedCents: 10, ticketFeeBps: 100, gatewayFixedCents: 10, gatewayPctBps: 0 }, 'TICKET_FEE_BELOW_GATEWAY_COST')?.params).toMatchObject({ priceCents: 200, feeCents: 12, feeBaseCents: 10, lossCents: 0 });
  });

  it('sin fee de patrocinio se pierde la pasarela de cada comercio', () => {
    // En publicidad la pasarela se paga sobre todo lo cobrado, con el IVA de la entidad (Sprint 5.16a): 500 € + 105 € → 6,05 € + 0,09 €.
    expect(alertOf({ ...defaults, sponsorFeeBps: 0 }, 'SPONSOR_FEE_BELOW_GATEWAY_COST')).toMatchObject({ severity: 'CRITICAL', params: { tierCents: 50_000, advertising: 1, feeCents: 0, gatewayCostCents: 614, lossCents: 614 } });
    // En donación, sin IVA de la entidad: 500 € → 5,00 € + 0,09 €.
    expect(alertOf({ ...defaults, sponsorDonationFeeBps: 0 }, 'SPONSOR_FEE_BELOW_GATEWAY_COST')).toMatchObject({ severity: 'CRITICAL', params: { tierCents: 50_000, advertising: 0, feeCents: 0, gatewayCostCents: 509, lossCents: 509 } });
    expect(codes(defaults)).not.toContain('SPONSOR_FEE_BELOW_GATEWAY_COST');
  });

  it('en MARGINAL no hay escalón', () => {
    expect(codes({ ...defaults, bracketMode: 'MARGINAL' })).not.toContain('BRACKET_CLIFF');
  });

  it('en FLAT con tarifas iguales tampoco hay escalón; con un exento enorme, ninguno', () => {
    expect(codes({ ...defaults, t1Bps: 400, t2Bps: 400, t3Bps: 400 })).not.toContain('BRACKET_CLIFF');
    expect(codes({ ...defaults, exemptLimitCents: 2_000_000 })).not.toContain('BRACKET_CLIFF');
    expect(alertOf({ ...defaults, exemptLimitCents: 600_000 }, 'BRACKET_CLIFF')?.params).toMatchObject({ thresholdCents: 1_500_000, cliffCount: 1 });
  });

  it('avisa si las tarifas no bajan al subir de tramo', () => {
    expect(alertOf({ ...defaults, t1Bps: 300, t2Bps: 400, t3Bps: 200 }, 'BRACKET_RATES_NOT_DECREASING')).toMatchObject({ severity: 'WARNING', params: { t1Bps: 300, t2Bps: 400, t3Bps: 200 } });
    expect(codes({ ...defaults, t2Bps: 400, t3Bps: 500 })).toContain('BRACKET_RATES_NOT_DECREASING');
    expect(codes({ ...defaults, t1Bps: 400, t2Bps: 400, t3Bps: 400 })).not.toContain('BRACKET_RATES_NOT_DECREASING');
  });

  it('SOURCE_NEGATIVE_MARGIN solo salta con un margen real negativo, un aviso por fuente', () => {
    const alerts = evaluatePricingHealth(defaults, { huchaTopupFeeCents: -816, sponsorFeeCents: 0, bracketFeeCents: 5_000, digitalTicketFeeCents: -1 });
    const negative = alerts.filter((alert) => alert.code === 'SOURCE_NEGATIVE_MARGIN');
    expect(negative.map((alert) => alert.source)).toEqual(['huchaTopupFeeCents', 'digitalTicketFeeCents']);
    expect(negative[0]).toMatchObject({ severity: 'CRITICAL', params: { marginCents: -816 } });
    expect(negative[0]?.settingKeys).toContain('topupFeeCents');
    expect(evaluatePricingHealth(defaults, { huchaTopupFeeCents: 0 }).some((alert) => alert.code === 'SOURCE_NEGATIVE_MARGIN')).toBe(false);
  });

  it('umbrales cruzados: avisa en los dos modos, no lanza y no calcula un escalón sin sentido', () => {
    for (const bracketMode of ['FLAT', 'MARGINAL'] as const) {
      for (const t1MaxCents of [2_000_000, 1_500_001]) {
        const found = codes({ ...defaults, bracketMode, t1MaxCents });
        expect(found).toContain('BRACKET_THRESHOLDS_INVALID');
        expect(found).not.toContain('BRACKET_CLIFF');
      }
    }
    expect(alertOf({ ...defaults, t1MaxCents: 2_000_000 }, 'BRACKET_THRESHOLDS_INVALID')).toMatchObject({ severity: 'CRITICAL', params: { t1MaxCents: 2_000_000, t2MaxCents: 1_500_000 } });
  });

  it('umbrales iguales: el tramo 2 está vacío, no es un error y el salto se cuenta una sola vez', () => {
    const rules = { ...defaults, t1MaxCents: 1_500_000 };
    expect(codes(rules)).not.toContain('BRACKET_THRESHOLDS_INVALID');
    expect(alertOf(rules, 'BRACKET_CLIFF')?.params.cliffCount).toBe(1);
  });

  it('un valor editado imposible nunca lanza: avisa y señala el campo', () => {
    for (const value of [Number.NaN, -1, 12.5, 2_000_000_000, Number.POSITIVE_INFINITY]) {
      for (const key of ['t1MaxCents', 'gatewayFixedCents', 'gatewayPctBps', 'topupFeeBps', 'ticketFeeBps', 'exemptLimitCents'] as const) {
        const alerts = evaluatePricingHealth({ ...defaults, [key]: value });
        expect(alerts.map((alert) => alert.code)).toEqual(['RULE_VALUE_INVALID']);
        expect(alerts[0]?.settingKeys).toEqual([key]);
      }
    }
    expect(codes(defaults)).not.toContain('RULE_VALUE_INVALID');
  });

  it('los críticos van siempre antes que los avisos', () => {
    const severities = evaluatePricingHealth({ ...defaults, t1Bps: 100, sponsorFeeBps: 0, t2MaxCents: 400_000 }, { maintFeeCents: -1 }).map((alert) => alert.severity);
    expect(severities).toEqual([...severities].sort());
    expect(severities).toContain('WARNING');
  });
});

describe('huella y aceptación de avisos', () => {
  const ack = (code: PricingAlertCode, fingerprint: string): PricingAcknowledgement => ({
    code,
    fingerprint,
    acknowledgedById: 'superadmin',
    acknowledgedAt: '2026-10-30T10:00:00.000Z',
    note: 'La Hucha es coste de captación'
  });

  it('cambiar un valor implicado cambia la huella; cambiar otro no', () => {
    const fingerprint = alertOf(defaults, 'HUCHA_FEE_BELOW_GATEWAY_COST')!.fingerprint;
    expect(alertOf({ ...defaults, topupFeeCents: 26 }, 'HUCHA_FEE_BELOW_GATEWAY_COST')!.fingerprint).not.toBe(fingerprint);
    expect(alertOf({ ...defaults, gatewayFixedCents: 10 }, 'HUCHA_FEE_BELOW_GATEWAY_COST')!.fingerprint).not.toBe(fingerprint);
    expect(alertOf({ ...defaults, t1Bps: 450 }, 'HUCHA_FEE_BELOW_GATEWAY_COST')!.fingerprint).toBe(fingerprint);
  });

  it('el aviso de margen real conserva la huella aunque cambie el margen, y la cambia con la configuración', () => {
    const fingerprintOf = (margin: number, rules = defaults) => evaluatePricingHealth(rules, { huchaTopupFeeCents: margin }).find((alert) => alert.code === 'SOURCE_NEGATIVE_MARGIN')!.fingerprint;
    expect(fingerprintOf(-100)).toBe(fingerprintOf(-999));
    expect(fingerprintOf(-100, { ...defaults, topupFeeCents: 30 })).not.toBe(fingerprintOf(-100));
    const other = evaluatePricingHealth(defaults, { maintFeeCents: -100 }).find((alert) => alert.code === 'SOURCE_NEGATIVE_MARGIN')!.fingerprint;
    expect(other).not.toBe(fingerprintOf(-100));
  });

  it('un aviso aceptado no desaparece: queda marcado y deja de contar como abierto', () => {
    const alerts = evaluatePricingHealth(defaults);
    const hucha = alerts.find((alert) => alert.code === 'HUCHA_FEE_BELOW_GATEWAY_COST')!;
    const reviewed = reviewPricingAlerts(alerts, [ack(hucha.code, hucha.fingerprint)]);
    expect(reviewed).toHaveLength(2);
    expect(reviewed.find((alert) => alert.code === hucha.code)?.acknowledgement?.note).toBe('La Hucha es coste de captación');
    expect(reviewed.find((alert) => alert.code === 'BRACKET_CLIFF')?.acknowledgement).toBeNull();
    expect(countOpenPricingAlerts(reviewed)).toEqual({ open: 1, openCritical: 0 });
  });

  it('si cambia la configuración, el aviso aceptado vuelve a saltar como nuevo', () => {
    const hucha = alertOf(defaults, 'HUCHA_FEE_BELOW_GATEWAY_COST')!;
    const reviewed = reviewPricingAlerts(evaluatePricingHealth({ ...defaults, topupFeeCents: 20 }), [ack(hucha.code, hucha.fingerprint)]);
    expect(reviewed.find((alert) => alert.code === hucha.code)?.acknowledgement).toBeNull();
    expect(countOpenPricingAlerts(reviewed)).toEqual({ open: 2, openCritical: 1 });
  });

  it('una aceptación de otro código con la misma huella no vale', () => {
    const hucha = alertOf(defaults, 'HUCHA_FEE_BELOW_GATEWAY_COST')!;
    expect(reviewPricingAlerts([hucha], [ack('BRACKET_CLIFF', hucha.fingerprint)])[0]?.acknowledgement).toBeNull();
  });

  it('evaluar nunca bloquea ni modifica las reglas: una configuración mala solo devuelve avisos', () => {
    const bad = { ...defaults, topupFeeCents: 0, ticketFeeFixedCents: 0, ticketFeeBps: 0, sponsorFeeBps: 0, t1Bps: 0, t2Bps: 100, t3Bps: 200 };
    const snapshot = JSON.stringify(bad);
    expect(evaluatePricingHealth(bad).length).toBeGreaterThanOrEqual(4);
    expect(JSON.stringify(bad)).toBe(snapshot);
  });
});
