import { describe, expect, it } from 'vitest';
import { tariffNoticeChanges } from '@/core/admin/tariff-notice';
import { analyzeInitiativeProfitabilityAndSelfBoost, type InitiativeRevenueInput } from '@/core/finance/bi-analytics.service';
import { gatewayLineInGoal } from '@/core/finance/gateway-cover-rules';
import { effectiveGatewayRates, organizationGatewayRatesSchema, ownGatewayRates } from '@/core/finance/gateway-rates';
import { surplusFigures, type SurplusInput, surplusGatewayWithVatOnTop } from '@/core/finance/over-goal';
import { calculateStudioBudgetTCO, type BudgetTcoInputCents } from '@/core/finance/tco.service';
import { vatOnTopOf, withoutVat, withVatOnTop } from '@/core/finance/vat';
import { effectiveExemptCampaignsPerYear, exemptCampaignsPerYearSchema, exemptSlotAvailable, exemptSlotsLeft, type ExemptSlots } from '@/core/studio/exempt-slots';
import { computeBudgetBoard, evaluateStudioLock, type StudioContext } from '@/core/studio/studio-board';
import { blankStudioDraft, type StudioDraft } from '@/core/studio/studio-draft';

/**
 * QA-FIN15 y QA-FIN16 · Sprint 5.20a2 (decisiones 166 a 174): el IVA de PAYCOMET encima de la línea de la pasarela en toda campaña con presupuesto nueva, las
 * campañas al 0 % con su tope por curso, el coste de PAYCOMET propio de una entidad y «KORUM cubre la pasarela» en el BI. Las cifras de los ejemplos del promotor
 * se comprueban al céntimo.
 */

const FLAT = { mode: 'FLAT' as const, t1MaxCents: 500_000, t2MaxCents: 1_500_000, ratesBps: { t1: 500, t2: 400, t3: 300 } };

const tco = (overrides: Partial<BudgetTcoInputCents>): ReturnType<typeof calculateStudioBudgetTCO> =>
  calculateStudioBudgetTCO({
    costMatCents: 0,
    costInstCents: 0,
    contingencyBps: 0,
    isCategoryExempt: false,
    baseExemptRemainingCents: 0,
    medalGrantAvailableCents: 0,
    bracketConfig: FLAT,
    maintConfig: { active: false, perInitCents: 0, annualCapCents: 0, alreadyChargedOrReservedCents: 0 },
    gatewayConfig: { pctBps: 100, fixedCents: 9, defaultDonationTicketCents: 2_500 },
    gatewayVatOnTop: true,
    ...overrides
  });

describe('QA-FIN16 · IVA de PAYCOMET encima de la línea de la pasarela (decisión 173)', () => {
  it('el ejemplo del promotor: una excursión de 690 € al 0 % pasa de 700 € a 702 € de meta', () => {
    // 690,00 € + 6,90 € de variable + 28 cobros × 0,09 € = 9,42 € de PAYCOMET; su IVA (21 %) son 1,98 €; 701,40 € → 702,00 € con el redondeo al euro.
    const now = tco({ costMatCents: 69_000, isCategoryExempt: true });
    expect(now).toMatchObject({ bracketFeeCents: 0, gatewayVatOnTopCents: 198, finalGoalCents: 70_200 });
    expect(now.netGuaranteedForSchoolCents + now.bracketFeeCents + now.maintFeeCents + now.gatewayFeeCents).toBe(now.finalGoalCents);
    expect(tco({ costMatCents: 69_000, isCategoryExempt: true, gatewayVatOnTop: false })).toMatchObject({ gatewayVatOnTopCents: 0, finalGoalCents: 70_000 });
  });

  it('el ejemplo del promotor: 3.000 € netos con comisión (1.000 € exentos, 5 %) pasan de 3.143 € a 3.152 € de meta', () => {
    const now = tco({ costMatCents: 300_000, baseExemptRemainingCents: 100_000 });
    // 100,00 € de comisión; 31,00 € de variable + 124 cobros × 0,09 € = 42,16 € de PAYCOMET; su IVA, 8,85 €.
    expect(now).toMatchObject({ bracketFeeCents: 10_000, gatewayVatOnTopCents: 885, finalGoalCents: 315_200 });
    expect(tco({ costMatCents: 300_000, baseExemptRemainingCents: 100_000, gatewayVatOnTop: false }).finalGoalCents).toBe(314_300);
  });

  it('el IVA encima es neutro para KORUM: quitarle el IVA incluido a la línea devuelve el coste exacto, en 200.001 importes', () => {
    for (let cost = 0; cost <= 200_000; cost += 1) {
      expect(withoutVat(withVatOnTop(cost))).toBe(cost);
    }
    expect(vatOnTopOf(942)).toBe(198);
  }, 60_000);

  it('la reserva adicional de una campaña nueva paga también el IVA de la pasarela de lo recaudado de más; la de una ya publicada, no', () => {
    const base: SurplusInput = { format: 'BUDGET', raisedCents: 350_000, goalCents: 300_000, overGoalCents: 50_000, overGoalGatewayCents: 680, bracketRateAppliedBps: 500, absorbsGatewayCostByKorum: false, gatewayVatOnTop: true, gatewayFeeCents: 5_200 };
    // 680 + su IVA (143) = 823; comisión 2.500; neto 46.677.
    expect(surplusFigures(base)).toEqual({ surplusCents: 50_000, surplusFeeCents: 2_500, surplusGatewayCents: 823, surplusNetCents: 46_677 });
    expect(surplusFigures({ ...base, gatewayVatOnTop: false }).surplusGatewayCents).toBe(680);
    // Si KORUM cubre la pasarela, tampoco se retiene la de la reserva adicional.
    expect(surplusFigures({ ...base, absorbsGatewayCostByKorum: true }).surplusGatewayCents).toBe(0);
  });

  it('la línea de la meta y la de la reserva se asientan juntas con una sola cuota: la base de la suma cubre siempre los dos costes, sin perder el céntimo', () => {
    // El caso de la auditoría: 45 de coste en la meta (línea 54) y 45 en la reserva. Con 54 + 54 = 108, la cuota común es 19 y la base 89, un céntimo menos que 90.
    expect(withoutVat(54 + 54)).toBe(89);
    expect(surplusGatewayWithVatOnTop(54, 45)).toBe(55);
    expect(withoutVat(54 + 55)).toBe(90);
    expect(surplusGatewayWithVatOnTop(54, 0)).toBe(0);
    let seed = 1_731;
    const next = (max: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % max;
    };
    for (let i = 0; i < 50_000; i += 1) {
      const goalCost = next(200_000);
      const goalLine = withVatOnTop(goalCost) + next(100);
      const cost = 1 + next(20_000);
      const gateway = surplusGatewayWithVatOnTop(goalLine, cost);
      // La base de la línea entera sube exactamente lo que cuesta PAYCOMET en la reserva (KORUM ni gana ni pierde el céntimo) y con el menor importe posible.
      expect(withoutVat(goalLine + gateway) - withoutVat(goalLine)).toBe(cost);
      expect(withoutVat(goalLine + gateway - 1) - withoutVat(goalLine)).toBeLessThan(cost);
      expect(Math.abs(gateway - withVatOnTop(cost))).toBeLessThanOrEqual(1);
    }
    // Los dos casos de la auditoría final: con 2.400 de línea y 109 de coste, 131 (no 132, que recuperaba 110); con 121 y 12, 14 (no 15, que era solo IVA).
    expect(surplusGatewayWithVatOnTop(2_400, 109)).toBe(131);
    expect(withoutVat(2_400 + 131) - withoutVat(2_400)).toBe(109);
    expect(surplusGatewayWithVatOnTop(121, 12)).toBe(14);
  }, 60_000);
});

describe('QA-FIN15 · campañas al 0 % por curso (decisiones 166 y 169 a 171)', () => {
  const slots = (overrides: Partial<ExemptSlots> = {}): ExemptSlots => ({ cap: 3, usedCount: 0, holderIds: [], ...overrides });

  it('manda el tope de la entidad si lo tiene; si no, el global; bajar el tope nunca deja plazas negativas', () => {
    expect(effectiveExemptCampaignsPerYear(null, 3)).toBe(3);
    expect(effectiveExemptCampaignsPerYear(5, 3)).toBe(5);
    expect(effectiveExemptCampaignsPerYear(0, 3)).toBe(0);
    expect(exemptSlotsLeft(slots({ usedCount: 1 }))).toBe(2);
    expect(exemptSlotsLeft(slots({ cap: 1, usedCount: 3 }))).toBe(0);
    expect(exemptCampaignsPerYearSchema.safeParse(101).success).toBe(false);
    expect(exemptCampaignsPerYearSchema.safeParse(1.5).success).toBe(false);
    expect(exemptCampaignsPerYearSchema.safeParse(0).success).toBe(true);
  });

  it('con plazas, la campaña va al 0 %; sin ellas, no; la que ya tiene la suya no se cuenta contra sí misma', () => {
    expect(exemptSlotAvailable(slots({ usedCount: 2 }), null)).toBe(true);
    expect(exemptSlotAvailable(slots({ usedCount: 3, holderIds: [10, 11, 12] }), null)).toBe(false);
    expect(exemptSlotAvailable(slots({ usedCount: 3, holderIds: [10, 11, 12] }), 11)).toBe(true);
    expect(exemptSlotAvailable(undefined, null)).toBe(true);
  });

  const context = (exemptSlots: ExemptSlots): StudioContext => ({
    vertical: 'SCHOOL',
    bracket: FLAT,
    gateway: { pctBps: 100, fixedCents: 9 },
    donationTicketCents: 2500,
    exemptRemainingCents: 100_000,
    medalGrantAvailableCents: 0,
    medalRank: 0,
    maint: { active: false, perInitCents: 4900, annualCapCents: 14_700, paidCents: 0 },
    ticketFee: { fixedCents: 45, pctBps: 200 },
    voucherFee: { fixedCents: 45, pctBps: 200 },
    forProfitSchool: false,
    maxCampaignDays: 60,
    categories: [
      { name: 'Comunidad y Viajes', icon: '🎒', rule: 'EXEMPT' },
      { name: 'Patios y Deporte', icon: '🏀', rule: 'BRACKETS' }
    ],
    kybVerified: true,
    exemptSlots
  });
  const trip = (overrides: Partial<StudioDraft> = {}): StudioDraft => ({
    ...blankStudioDraft('BUDGET', 'SCHOOL', '2026-12-10'),
    title: 'Excursión a la granja escuela',
    description: 'Autobús y entradas para toda la clase',
    category: 'Comunidad y Viajes',
    costMatCents: 300_000,
    costInstCents: 0,
    contingencyBps: 0,
    ...overrides
  });

  it('la cuarta del curso se calcula como una campaña normal: comisión de su tramo con lo que quede de importe exento, sin revisión', () => {
    const free = computeBudgetBoard(context(slots({ usedCount: 2 })), trip());
    expect(free).toMatchObject({ categoryExempt: true, bracketFeeCents: 0, defaultExemptCents: 0 });
    expect(free.lock).toMatchObject({ requested: true, blocked: false, slotsExhausted: false });

    const fourth = computeBudgetBoard(context(slots({ usedCount: 3, holderIds: [1, 2, 3] })), trip());
    expect(fourth.lock.slotsExhausted).toBe(true);
    // Igual que el ejemplo de los 3.000 €: 1.000 € exentos y el 5 % del resto.
    expect(fourth).toMatchObject({ categoryExempt: false, defaultExemptCents: 100_000, bracketFeeCents: 10_000, goalCents: 315_200 });

    // La que ya tiene su plaza (en revisión o aprobada) sigue al 0 % aunque el curso esté lleno.
    const holder = computeBudgetBoard(context(slots({ usedCount: 3, holderIds: [1, 2, 3] })), trip({ initiativeId: 2 }));
    expect(holder).toMatchObject({ categoryExempt: true, bracketFeeCents: 0 });
  });

  it('el candado semántico manda sobre las plazas: si el texto habla de equipamiento, va con tramos y no dice nada de plazas', () => {
    const lock = evaluateStudioLock(context(slots({ usedCount: 3 })), { category: 'Comunidad y Viajes', title: 'Toldos para el patio', description: 'Toldos', initiativeId: null });
    expect(lock).toMatchObject({ requested: true, blocked: true, slotsExhausted: false });
  });
});

describe('Coste de PAYCOMET propio de una entidad (decisiones 167 y 172)', () => {
  const global = { gatewayPctBps: 100, gatewayFixedCents: 9 };

  it('con los dos valores, el suyo; con ninguno (o uno solo, que la base no admite), el global', () => {
    expect(effectiveGatewayRates(global, { gatewayPctBps: 120, gatewayFixedCents: 12 })).toEqual({ pctBps: 120, fixedCents: 12 });
    expect(effectiveGatewayRates(global, { gatewayPctBps: null, gatewayFixedCents: null })).toEqual({ pctBps: 100, fixedCents: 9 });
    expect(effectiveGatewayRates(global, { gatewayPctBps: 120, gatewayFixedCents: null })).toEqual({ pctBps: 100, fixedCents: 9 });
    expect(effectiveGatewayRates(global)).toEqual({ pctBps: 100, fixedCents: 9 });
    expect(ownGatewayRates({ gatewayPctBps: 0, gatewayFixedCents: 0 })).toEqual({ pctBps: 0, fixedCents: 0 });
    expect(ownGatewayRates({ gatewayPctBps: null, gatewayFixedCents: null })).toBeNull();
  });

  it('rechaza valores imposibles y admite quitarlo', () => {
    expect(organizationGatewayRatesSchema.safeParse({ pctBps: 10_001, fixedCents: 9 }).success).toBe(false);
    expect(organizationGatewayRatesSchema.safeParse({ pctBps: 100, fixedCents: 10_001 }).success).toBe(false);
    expect(organizationGatewayRatesSchema.safeParse({ pctBps: 100.5, fixedCents: 9 }).success).toBe(false);
    expect(organizationGatewayRatesSchema.safeParse(null).success).toBe(true);
  });

  it('el coste propio cambia la pasarela de la pizarra y el aviso de tarifas dice el de antes y el de ahora', () => {
    const own = tco({ costMatCents: 69_000, isCategoryExempt: true, gatewayConfig: { pctBps: 150, fixedCents: 15, defaultDonationTicketCents: 2_500 } });
    // 10,35 € + 28 × 0,15 € = 14,55 €; IVA 3,06 €; 690 + 17,61 = 707,61 → 708 €.
    expect(own).toMatchObject({ gatewayVatOnTopCents: 306, finalGoalCents: 70_800 });
    expect(tariffNoticeChanges({ gatewayPctBps: 100, gatewayFixedCents: 9 }, { gatewayPctBps: 150, gatewayFixedCents: 9 }, ['gatewayPctBps', 'gatewayFixedCents'])).toEqual([{ key: 'gatewayPctBps', from: 100, to: 150 }]);
  });
});

describe('«KORUM cubre la pasarela»: solo con la línea de la pasarela dentro de la meta (decisión 174)', () => {
  it('la #8 de la semilla (pasarela fuera de la meta) no; una campaña publicada con sus cuatro líneas, sí', () => {
    const base = { costInstCents: 0, contingencyBps: 0, bracketFeeCents: 0, maintFeeCents: 0 };
    expect(gatewayLineInGoal({ ...base, goalCents: 450_000, costMatCents: 450_000, gatewayFeeCents: 6_250 })).toBe(false);
    expect(gatewayLineInGoal({ ...base, goalCents: 456_300, costMatCents: 450_000, gatewayFeeCents: 6_300 })).toBe(true);
    // El ejemplo del promotor: 690 € al 0 % con el IVA de PAYCOMET encima, 702 € de meta.
    const board = tco({ costMatCents: 69_000, isCategoryExempt: true });
    expect(gatewayLineInGoal({ goalCents: board.finalGoalCents, costMatCents: 69_000, costInstCents: 0, contingencyBps: 0, bracketFeeCents: board.bracketFeeCents, maintFeeCents: board.maintFeeCents, gatewayFeeCents: board.gatewayFeeCents })).toBe(true);
    // La reserva se redondea como en la pizarra: con 10 % sobre 1.000,05 € son 100,01 €, y la meta exacta sigue dentro.
    expect(gatewayLineInGoal({ ...base, contingencyBps: 1_000, goalCents: 110_006 + 500, costMatCents: 100_005, gatewayFeeCents: 500 })).toBe(true);
    expect(gatewayLineInGoal({ ...base, contingencyBps: 1_000, goalCents: 110_006 + 499, costMatCents: 100_005, gatewayFeeCents: 500 })).toBe(false);
  });
});

describe('BI · IVA encima y «KORUM cubre la pasarela» (decisiones 173 y 174)', () => {
  const base: InitiativeRevenueInput & { status: 'FUNDRAISING'; goalCents: number; raisedCents: number; netDigitalTicketMarginRealizedCents: number } = {
    format: 'BUDGET',
    status: 'FUNDRAISING',
    goalCents: 70_200,
    raisedCents: 20_000,
    bracketFeeCents: 0,
    maintFeeCents: 0,
    gatewayFeeCents: 1_200,
    absorbsGatewayCostByKorum: false,
    gatewayVatOnTop: true,
    realizedGuaranteeContributionsCents: 0,
    projectedGuaranteeContributionsAt100Cents: 0,
    approvedSponsorsFeeCents: 0,
    netDigitalTicketMarginAt100Cents: 0,
    netDigitalTicketMarginRealizedCents: 0,
    allocatedHuchaTopupNetCents: 0
  };

  it('las cuatro combinaciones: lo que asume KORUM y si se enciende el 🚨', () => {
    // IVA encima, sin cubrir: la campaña paga el IVA de su pasarela; KORUM no asume nada.
    expect(analyzeInitiativeProfitabilityAndSelfBoost(base)).toMatchObject({ gatewayVatCents: 0, coveredGatewayCents: 0, gatewayLossCents: 0, netRevenueCents: 0, isNegativeReturnAlert: false });
    // Publicada antes (IVA dentro), sin cubrir: KORUM asume la cuota (decisión 161), sin 🚨.
    expect(analyzeInitiativeProfitabilityAndSelfBoost({ ...base, gatewayVatOnTop: false })).toMatchObject({ gatewayVatCents: 208, coveredGatewayCents: 0, netRevenueCents: -208, isNegativeReturnAlert: false });
    // IVA encima y KORUM la cubre: asume el coste de PAYCOMET (la línea sin su IVA: 992), sin 🚨.
    expect(analyzeInitiativeProfitabilityAndSelfBoost({ ...base, absorbsGatewayCostByKorum: true })).toMatchObject({ gatewayVatCents: 0, coveredGatewayCents: 992, gatewayLossCents: 992, netRevenueCents: -992, isNegativeReturnAlert: false });
    // Publicada antes y KORUM la cubre: asume la línea entera, sin 🚨.
    expect(analyzeInitiativeProfitabilityAndSelfBoost({ ...base, gatewayVatOnTop: false, absorbsGatewayCostByKorum: true })).toMatchObject({ coveredGatewayCents: 1_200, gatewayLossCents: 1_200, netRevenueCents: -1_200, isNegativeReturnAlert: false });
  });

  it('cubrir la pasarela no tapa un precio mal puesto: con una pérdida de otra fuente, el 🚨 sigue saliendo', () => {
    const ticketLoss = { ...base, format: 'TICKETING' as const, absorbsGatewayCostByKorum: true, gatewayFeeCents: 0, netDigitalTicketMarginAt100Cents: -500 };
    expect(analyzeInitiativeProfitabilityAndSelfBoost(ticketLoss)).toMatchObject({ isNegativeReturnAlert: true });
  });
});
