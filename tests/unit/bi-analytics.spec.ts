import { describe, expect, it } from 'vitest';
import {
  analyzeInitiativeProfitabilityAndSelfBoost,
  calculateRealRevenueFromLedger,
  calculateRevenueBreakdown6Sources,
  guaranteeActivationBps,
  projectGuaranteeContributionsAt100,
  REVENUE_SOURCE_KEYS,
  sumRevenueBreakdowns,
  type GuaranteeSample,
  type InitiativeRevenueInput
} from '@/core/finance/bi-analytics.service';
import { calculateStudioTicketingTCO } from '@/core/finance/tco.service';
import { planAllFunding } from '@/seed/funding-plan';
import { createRandom } from '@/seed/random';
import { loadSeedData } from '@/seed/seed-types';

const seed = loadSeedData();
const plans = planAllFunding(seed);
const EMPTY_SAMPLE: GuaranteeSample = { contributions: 0, contributionsWithGuarantee: 0, guaranteeCents: 0 };

function sampleFrom(initiativeIds: number[]): GuaranteeSample {
  const donations = plans.filter((plan) => initiativeIds.includes(plan.initiativeId)).flatMap((plan) => plan.payments.filter((payment) => payment.type === 'DONATION'));
  return {
    contributions: donations.length,
    contributionsWithGuarantee: donations.filter((payment) => payment.guaranteeCents > 0).length,
    guaranteeCents: donations.reduce((total, payment) => total + payment.guaranteeCents, 0)
  };
}

/** Métricas de una iniciativa de la semilla con el mismo cálculo que hará la consola, sin ninguna cifra escrita a mano. */
function analyzeSeedInitiative(id: number) {
  const initiative = seed.initiatives.find((candidate) => candidate.id === id)!;
  const org = seed.schools.find((school) => school.id === initiative.organizationId)!;
  const sameOrg = seed.initiatives.filter((candidate) => candidate.organizationId === org.id).map((candidate) => candidate.id);
  const realized = sampleFrom([id]).guaranteeCents;
  const donations = plans.find((plan) => plan.initiativeId === id)!.payments.filter((payment) => payment.type === 'DONATION');
  const projection = projectGuaranteeContributionsAt100({
    goalCents: initiative.goalCents,
    raisedCents: initiative.raisedCents,
    donationsCount: donations.length,
    donationsCents: donations.reduce((total, payment) => total + payment.amountCents, 0),
    realizedGuaranteeCents: realized,
    defaultDonationTicketCents: org.donationPresetsCents[org.defaultDonationIdx]!,
    entitySample: sampleFrom(sameOrg),
    platformSample: sampleFrom(seed.initiatives.map((candidate) => candidate.id))
  });
  const ticketMargin =
    initiative.format === 'TICKETING'
      ? calculateStudioTicketingTCO({
          ticketPriceCents: initiative.ticketPriceCents!,
          ticketMax: initiative.ticketMax!,
          feeMode: initiative.ticketFeeMode!,
          digitalFeeConfig: { fixedCents: org.ticketFeeFixedCents, pctBps: org.ticketFeeBps },
          gatewayConfig: { pctBps: seed.globalRules.gatewayPctBps, fixedCents: seed.globalRules.gatewayFixedCents },
          maintFeeCents: initiative.maintFeeCents
        }).netKorumMarginAt100Cents
      : 0;
  return {
    projection,
    realized,
    result: analyzeInitiativeProfitabilityAndSelfBoost({
      format: initiative.format,
      status: initiative.status,
      goalCents: initiative.goalCents,
      raisedCents: initiative.raisedCents,
      bracketFeeCents: initiative.bracketFeeCents,
      maintFeeCents: initiative.maintFeeCents,
      gatewayFeeCents: initiative.gatewayFeeCents,
      absorbsGatewayCostByKorum: initiative.absorbsGatewayCostByKorum ?? false,
      gatewayVatOnTop: false,
      realizedGuaranteeContributionsCents: realized,
      projectedGuaranteeContributionsAt100Cents: projection.projectedCents,
      approvedSponsorsFeeCents: seed.sponsors.filter((sponsor) => sponsor.initiativeId === id && sponsor.status === 'APPROVED').reduce((total, sponsor) => total + sponsor.feeGeneratedCents, 0),
      netDigitalTicketMarginAt100Cents: ticketMargin,
      netDigitalTicketMarginRealizedCents: initiative.format === 'TICKETING' ? (ticketMargin / initiative.ticketMax!) * initiative.ticketsSold! : 0,
      allocatedHuchaTopupNetCents: 0
    })
  };
}

const baseInput: InitiativeRevenueInput = {
  format: 'BUDGET',
  bracketFeeCents: 0,
  maintFeeCents: 0,
  gatewayFeeCents: 0,
  absorbsGatewayCostByKorum: false,
  gatewayVatOnTop: false,
  realizedGuaranteeContributionsCents: 0,
  projectedGuaranteeContributionsAt100Cents: 0,
  approvedSponsorsFeeCents: 0,
  netDigitalTicketMarginAt100Cents: 0,
  allocatedHuchaTopupNetCents: 0
};

describe('QA-FIN05 · BI cuadrado y alertas con las 8 iniciativas de la semilla', () => {
  const ids = seed.initiatives.map((initiative) => initiative.id);

  it('las 6 fuentes menos la pérdida de pasarela suman netRevenueCents al céntimo', () => {
    for (const id of ids) {
      const { result } = analyzeSeedInitiative(id);
      const total = REVENUE_SOURCE_KEYS.reduce((sum, key) => sum + result.sourcesCents[key], 0);
      expect(total, `iniciativa ${id}`).toBe(result.sourcesTotalCents);
      expect(total - result.gatewayLossCents, `iniciativa ${id}`).toBe(result.netRevenueCents);
      expect(Object.keys(result.sourcesCents)).toHaveLength(6);
    }
  });

  it('#1 al 97,4 %: lo que falta (150,00 €) pasa del tope de la bonificación (127,90 €), así que no hay 💎 (Sprint 5.21, decisión 81)', () => {
    const { result } = analyzeSeedInitiative(1);
    // 144,40 € de tramos con el IVA dentro = 119,34 € de base (cuota round(14.440 × 21 / 121) = 2.506) + 127,50 € de patrocinios (ya sin IVA) + 83,56 € de
    // aportación voluntaria, que no lleva IVA (81,00 € cobrados y 2,56 € proyectados).
    expect(result.sourcesCents).toEqual({ bracketFeeCents: 11_934, supportGuaranteeCents: 8_356, sponsorFeeCents: 12_750, digitalTicketFeeCents: 0, maintFeeCents: 0, huchaTopupFeeCents: 0 });
    // La línea de la pasarela de la meta (78,60 €) lleva 13,64 € de IVA que KORUM asume al liquidar (decisión 161): 33.040 − 1.364 = 31.676.
    expect(result).toMatchObject({ sourcesTotalCents: 33_040, gatewayLossCents: 1_364, gatewayVatCents: 1_364 });
    expect(result.netRevenueCents).toBe(31_676);
    expect(result.missingTo100Cents).toBe(15_000);
    // Tope: la comisión que queda tiene que pagar, con su IVA, esos 13,64 € que asume KORUM: 16,50 € (base 13,64 €). 14.440 − 1.650 = 12.790 < 15.000.
    expect(result.selfBoostCapCents).toBe(12_790);
    // Sin bonificación posible, el retorno es lo ya cobrado tal cual: 11.934 + 8.100 − 1.364 = 18.670, sin los 2,56 € proyectados ni el fee de patrocinio.
    expect(result.collectedNetRevenueCents).toBe(18_670);
    expect(result.isProfitableSelfBoost).toBe(false);
    expect(result.isNegativeReturnAlert).toBe(false);
  });

  it('#8 exenta de IES Mediterráneo: KORUM cubre los 62,50 € de su pasarela (decisión 174), lo cuenta como coste y no enciende el 🚨', () => {
    const { result } = analyzeSeedInitiative(8);
    expect(result.sourcesTotalCents).toBe(0);
    // Cubre la pasarela: la pérdida es la línea entera (no solo su IVA), pero es una decisión del Super-Admin, no un precio mal puesto.
    expect(result.gatewayLossCents).toBe(6_250);
    expect(result.gatewayVatCents).toBe(0);
    expect(result.netRevenueCents).toBe(-6_250);
    expect(result.isNegativeReturnAlert).toBe(false);
    expect(result.isProfitableSelfBoost).toBe(false);
  });

  it('solo las campañas con presupuesto que recaudan pueden disparar 💎 y ninguna de la semilla dispara 🚨 (la #8 la cubre KORUM)', () => {
    const alerts = ids.map((id) => ({ id, ...analyzeSeedInitiative(id).result }));
    expect(alerts.filter((row) => row.isNegativeReturnAlert).map((row) => row.id)).toEqual([]);
    expect(alerts.filter((row) => row.isProfitableSelfBoost).map((row) => row.id)).toEqual([7]);
    // #2, taquilla de 200 entradas: rentable, pero una taquilla no tiene comisión por tramos sobre la que bonificar (decisión 33): tope 0 y sin 💎.
    expect(alerts.find((row) => row.id === 2)).toMatchObject({ netRevenueCents: 6_000, selfBoostCapCents: 0, isProfitableSelfBoost: false });
    // #5: tramos 34.563 y faltan 45.000: lo que falta pasa de la comisión entera, así que no cabe ninguna bonificación.
    expect(alerts.find((row) => row.id === 5)).toMatchObject({ netRevenueCents: 50_192, collectedNetRevenueCents: 42_298, missingTo100Cents: 45_000, isProfitableSelfBoost: false });
    // #7: tramos 30.220 (cuota 5.245), aportación voluntaria 15.884 (15.480 cobrados), IVA de la pasarela round(14.280 × 21 / 121) = 2.478. Faltan 22.000, que
    // caben en el tope (30.220 − 2.998 = 27.222). Con la comisión rebajada a 8.220 (base 6.793), el retorno es 6.793 + 15.480 − 2.478 = +197,95 €.
    expect(alerts.find((row) => row.id === 7)).toMatchObject({ netRevenueCents: 38_381, missingTo100Cents: 22_000, selfBoostCapCents: 27_222, collectedNetRevenueCents: 37_977, netProfitAfterBoostCents: 19_795 });
  });

  it('la campaña ya lograda no dispara 💎 aunque sea rentable', () => {
    expect(analyzeSeedInitiative(3).result).toMatchObject({ missingTo100Cents: 0, isProfitableSelfBoost: false });
    expect(analyzeInitiativeProfitabilityAndSelfBoost({ ...baseInput, status: 'BUDGETING', goalCents: 100, raisedCents: 0, bracketFeeCents: 500, netDigitalTicketMarginRealizedCents: 0 }).isProfitableSelfBoost).toBe(false);
  });

  it('💎 no cuenta lo que aún no se ha cobrado: la aportación proyectada no justifica renunciar a la comisión', () => {
    // Faltan 50,00 € y la comisión es de 50,00 € con el IVA dentro: la bonificación se la lleva entera y a KORUM solo le quedaría lo ya cobrado.
    const boost = { ...baseInput, status: 'FUNDRAISING', goalCents: 10_000, raisedCents: 5_000, bracketFeeCents: 5_000, netDigitalTicketMarginRealizedCents: 0 } as const;
    const projected = analyzeInitiativeProfitabilityAndSelfBoost({ ...boost, projectedGuaranteeContributionsAt100Cents: 1_700 });
    // Al 100 %: 41,32 € de base (cuota round(5.000 × 21 / 121) = 868) + 17,00 € proyectados. Con la bonificación, 0 €: no compensa (hace falta más de 0).
    expect(projected).toMatchObject({ netRevenueCents: 5_832, selfBoostCapCents: 5_000, netProfitAfterBoostCents: 0, isProfitableSelfBoost: false });
    // Con esos mismos 17 € ya cobrados, sí.
    expect(analyzeInitiativeProfitabilityAndSelfBoost({ ...boost, realizedGuaranteeContributionsCents: 1_700 })).toMatchObject({ netProfitAfterBoostCents: 1_700, isProfitableSelfBoost: true });
  });

  it('💎 no cuenta el fee de patrocinio ya cobrado: KORUM lo conserva haya bonificación o no', () => {
    // Faltan 100,00 €, la comisión es de 100,00 € con el IVA dentro (82,64 € de base) y hay 100 € de fee de comercios: el neto los cuenta, el retorno no.
    const boost = { ...baseInput, status: 'FUNDRAISING', goalCents: 10_000, raisedCents: 0, netDigitalTicketMarginRealizedCents: 0, bracketFeeCents: 10_000, approvedSponsorsFeeCents: 10_000 } as const;
    expect(analyzeInitiativeProfitabilityAndSelfBoost(boost)).toMatchObject({ netRevenueCents: 18_264, netProfitAfterBoostCents: 0, isProfitableSelfBoost: false });
    // Con 121,00 € de comisión (100 € de base), tras bonificar los 100 € faltantes quedan 21,00 €: 17,36 € de base (cuota round(2.100 × 21 / 121) = 364).
    expect(analyzeInitiativeProfitabilityAndSelfBoost({ ...boost, approvedSponsorsFeeCents: 0, bracketFeeCents: 12_100 })).toMatchObject({ netProfitAfterBoostCents: 1_736, isProfitableSelfBoost: true });
  });

  it('con la bonificación ya aplicada al cerrar no falta nada ni hay 💎, y lo que KORUM deja de ingresar no enciende el 🚨 (decisiones 81 y 239)', () => {
    // Meta 10.000 €, 9.700 € de las familias y 300 € de bonificación sobre una comisión de 350 €: KORUM cobra 50 € (41,32 € de base).
    const applied = { ...baseInput, status: 'GOAL_REACHED', goalCents: 1_000_000, raisedCents: 970_000, bracketFeeCents: 35_000, selfBoostCents: 30_000, netDigitalTicketMarginRealizedCents: 0 } as const;
    expect(analyzeInitiativeProfitabilityAndSelfBoost(applied)).toMatchObject({ missingTo100Cents: 0, netRevenueCents: 4_132, selfBoostForgoneCents: 28_926 - 4_132, isProfitableSelfBoost: false, isNegativeReturnAlert: false });
    // La bonificación que se lleva la comisión entera, con la cuota de la línea de la pasarela que asume KORUM (1.364): el neto queda en negativo, sin 🚨.
    const whole = analyzeInitiativeProfitabilityAndSelfBoost({ ...applied, raisedCents: 965_000, selfBoostCents: 35_000, gatewayFeeCents: 7_860 });
    expect(whole).toMatchObject({ netRevenueCents: -1_364, selfBoostForgoneCents: 28_926, isNegativeReturnAlert: false });
    // Más que la comisión, nunca.
    expect(() => analyzeInitiativeProfitabilityAndSelfBoost({ ...applied, selfBoostCents: 35_001 })).toThrow(RangeError);
  });

  it('🚨 no cuenta lo que KORUM asume a propósito de la pasarela (decisiones 165 y 174): ni la cuota de IVA de la línea ni la pasarela entera que decide cubrir', () => {
    // Campaña al 0 % de 700 € con 10,00 € de línea de PAYCOMET: KORUM asume 1,74 € de cuota (round(1.000 × 21 / 121) = 174). Neto −1,74 €, pero sin 🚨.
    const exempt = { ...baseInput, status: 'FUNDRAISING', goalCents: 70_000, raisedCents: 20_000, gatewayFeeCents: 1_000, netDigitalTicketMarginRealizedCents: 0 } as const;
    expect(analyzeInitiativeProfitabilityAndSelfBoost(exempt)).toMatchObject({ netRevenueCents: -174, gatewayLossCents: 174, gatewayVatCents: 174, isNegativeReturnAlert: false, isProfitableSelfBoost: false });
    // La misma campaña, si KORUM cubre la pasarela entera (10,00 €): es su decisión, cuenta como coste y tampoco enciende el 🚨.
    expect(analyzeInitiativeProfitabilityAndSelfBoost({ ...exempt, absorbsGatewayCostByKorum: true })).toMatchObject({ netRevenueCents: -1_000, gatewayVatCents: 0, coveredGatewayCents: 1_000, isNegativeReturnAlert: false });
    // Y una taquilla con margen negativo, también: no tiene cuota asumida que descontar.
    expect(analyzeInitiativeProfitabilityAndSelfBoost({ ...exempt, format: 'TICKETING', netDigitalTicketMarginAt100Cents: -50 })).toMatchObject({ netRevenueCents: -50, gatewayVatCents: 0, isNegativeReturnAlert: true });
  });

  it('💎 con la bonificación sobre la comisión: el ejemplo oficial de la decisión 81 (comisión de 350,00 € y 300,00 € por completar) da +41,32 €', () => {
    // Sin mantenimiento, aportación voluntaria ni comercios, y sin pasarela que pague KORUM (P = 0): el tope es la comisión entera.
    const official = { ...baseInput, status: 'FUNDRAISING', goalCents: 1_000_000, raisedCents: 970_000, bracketFeeCents: 35_000, netDigitalTicketMarginRealizedCents: 0 } as const;
    // KORUM cobra 350 − 300 = 50,00 € de comisión: 41,32 € de base y 8,68 € de IVA.
    expect(analyzeInitiativeProfitabilityAndSelfBoost(official)).toMatchObject({ missingTo100Cents: 30_000, selfBoostCapCents: 35_000, netProfitAfterBoostCents: 4_132, isProfitableSelfBoost: true });
    // Con una línea de pasarela de 78,60 € con el IVA dentro, KORUM asume su cuota (1.364) y el tope la deja pagada: 35.000 − 1.650; el retorno, 4.132 − 1.364.
    expect(analyzeInitiativeProfitabilityAndSelfBoost({ ...official, gatewayFeeCents: 7_860 })).toMatchObject({ selfBoostCapCents: 33_350, netProfitAfterBoostCents: 2_768, isProfitableSelfBoost: true });
    // Caso 3: falta 1 céntimo más que la comisión: no cabe y no hay 💎.
    expect(analyzeInitiativeProfitabilityAndSelfBoost({ ...official, raisedCents: 964_999 })).toMatchObject({ missingTo100Cents: 35_001, isProfitableSelfBoost: false });
    // Caso 4: KORUM paga 50,00 € de PAYCOMET (cubre la pasarela): tope 350,00 − 60,50 = 289,50 €. Justo en el tope cabe, pero no deja nada (no compensa); 300 € no cabe.
    const covered = { ...official, gatewayFeeCents: 5_000, absorbsGatewayCostByKorum: true };
    expect(analyzeInitiativeProfitabilityAndSelfBoost({ ...covered, raisedCents: 971_050 })).toMatchObject({ selfBoostCapCents: 28_950, missingTo100Cents: 28_950, netProfitAfterBoostCents: 0, isProfitableSelfBoost: false });
    expect(analyzeInitiativeProfitabilityAndSelfBoost(covered)).toMatchObject({ missingTo100Cents: 30_000, isProfitableSelfBoost: false });
  });

  it('una taquilla o una venta de vales nunca dan 💎: no tienen comisión por tramos sobre la que bonificar (decisión 33)', () => {
    const tickets = { ...baseInput, format: 'TICKETING', status: 'FUNDRAISING', goalCents: 10_000, raisedCents: 9_000, netDigitalTicketMarginAt100Cents: 2_000, netDigitalTicketMarginRealizedCents: 1_900 } as const;
    expect(analyzeInitiativeProfitabilityAndSelfBoost(tickets)).toMatchObject({ netRevenueCents: 2_000, selfBoostCapCents: 0, isProfitableSelfBoost: false });
  });

  it('el gráfico suma exactamente lo mismo que las filas de la tabla', () => {
    const rows = ids.map((id) => analyzeSeedInitiative(id).result);
    const totals = sumRevenueBreakdowns(rows);
    expect(totals.netRevenueCents).toBe(rows.reduce((sum, row) => sum + row.netRevenueCents, 0));
    for (const key of REVENUE_SOURCE_KEYS) expect(totals.sourcesCents[key]).toBe(rows.reduce((sum, row) => sum + row.sourcesCents[key], 0));
  });

  it('la proyección de la aportación voluntaria usa la tasa real de la entidad', () => {
    const { projection, realized } = analyzeSeedInitiative(1);
    expect(projection.basedOn).toBe('ENTITY');
    const cervantes = sampleFrom(seed.initiatives.filter((initiative) => initiative.organizationId === 'CERVANTES').map((initiative) => initiative.id));
    expect(projection.activationBps).toBe(guaranteeActivationBps(cervantes));
    // Con el check desmarcado por defecto, la tasa observada (28,44 %) está lejos del 72 % fijo del prototipo.
    expect(projection).toMatchObject({ activationBps: 2_844, remainingContributions: 5, projectedCents: 8_356 });
    expect(realized).toBe(8_100);
  });
});

describe('projectGuaranteeContributionsAt100 · sin constantes inventadas', () => {
  const base = { goalCents: 583_300, raisedCents: 568_300, donationsCount: 162, donationsCents: 493_300, realizedGuaranteeCents: 9_000, defaultDonationTicketCents: 2_500, platformSample: EMPTY_SAMPLE };

  it('faltan 5 aportaciones al importe medio y aportan según lo observado', () => {
    // 150 € ÷ (4.933 € ÷ 162) = 4,93 → 5 aportaciones; 54 cts por aportación observada (30 % × 1,80 €).
    const result = projectGuaranteeContributionsAt100({ ...base, entitySample: { contributions: 100, contributionsWithGuarantee: 30, guaranteeCents: 5_400 } });
    expect(result).toEqual({ projectedCents: 9_270, remainingContributions: 5, activationBps: 3_000, basedOn: 'ENTITY' });
  });

  it('si la tasa observada se duplica, también lo proyectado', () => {
    const result = projectGuaranteeContributionsAt100({ ...base, entitySample: { contributions: 100, contributionsWithGuarantee: 60, guaranteeCents: 10_800 } });
    expect(result.projectedCents).toBe(9_540);
    expect(result.activationBps).toBe(6_000);
  });

  it('sin datos de la entidad usa los de la plataforma, y sin ninguno no proyecta nada', () => {
    const platform = projectGuaranteeContributionsAt100({ ...base, entitySample: EMPTY_SAMPLE, platformSample: { contributions: 200, contributionsWithGuarantee: 20, guaranteeCents: 3_600 } });
    expect(platform).toMatchObject({ basedOn: 'PLATFORM', activationBps: 1_000, projectedCents: 9_090 });
    expect(projectGuaranteeContributionsAt100({ ...base, entitySample: EMPTY_SAMPLE })).toEqual({ projectedCents: 9_000, remainingContributions: 0, activationBps: 0, basedOn: 'NONE' });
  });

  it('una iniciativa sin cobros estima con el importe sugerido; una lograda ya no suma nada', () => {
    const sample = { contributions: 100, contributionsWithGuarantee: 50, guaranteeCents: 10_000 };
    const fresh = projectGuaranteeContributionsAt100({ ...base, raisedCents: 0, donationsCount: 0, donationsCents: 0, realizedGuaranteeCents: 0, goalCents: 100_000, entitySample: sample });
    expect(fresh.remainingContributions).toBe(40);
    expect(fresh.projectedCents).toBe(4_000);
    const done = projectGuaranteeContributionsAt100({ ...base, raisedCents: 583_300, entitySample: sample });
    expect(done).toMatchObject({ remainingContributions: 0, projectedCents: 9_000 });
  });

  it('patrocinios y bolsa no inflan la donación media: la estimación usa solo donaciones', () => {
    // 10 donaciones de 100 € en total y 900 € de patrocinio; faltan 1.000 €: son 100 donaciones, no 10.
    const result = projectGuaranteeContributionsAt100({ ...base, goalCents: 200_000, raisedCents: 100_000, donationsCount: 10, donationsCents: 10_000, realizedGuaranteeCents: 0, entitySample: { contributions: 10, contributionsWithGuarantee: 5, guaranteeCents: 500 } });
    expect(result).toMatchObject({ remainingContributions: 100, projectedCents: 5_000 });
  });

  it('un importe sugerido a cero o bajo usa el mismo respaldo que el motor TCO, sin tirar la tabla', () => {
    const fresh = { ...base, raisedCents: 0, donationsCount: 0, donationsCents: 0, realizedGuaranteeCents: 0, goalCents: 100_000, entitySample: { contributions: 1, contributionsWithGuarantee: 1, guaranteeCents: 100 } };
    expect(projectGuaranteeContributionsAt100({ ...fresh, defaultDonationTicketCents: 0 }).remainingContributions).toBe(40);
    expect(projectGuaranteeContributionsAt100({ ...fresh, defaultDonationTicketCents: 100 }).remainingContributions).toBe(200);
  });

  it('rechaza muestras imposibles o incoherentes', () => {
    expect(() => guaranteeActivationBps({ contributions: 5, contributionsWithGuarantee: 6, guaranteeCents: 600 })).toThrow(RangeError);
    expect(() => guaranteeActivationBps({ contributions: 100, contributionsWithGuarantee: 0, guaranteeCents: 5_000 })).toThrow(/incoherente/);
    expect(() => guaranteeActivationBps({ contributions: 100, contributionsWithGuarantee: 5, guaranteeCents: 0 })).toThrow(/incoherente/);
  });
});

describe('calculateRevenueBreakdown6Sources · cada fuente en su sitio', () => {
  it('si KORUM cubre la pasarela, la aportación voluntaria se sigue proyectando (el pago la sigue ofreciendo) y la pasarela cuenta como coste', () => {
    const result = calculateRevenueBreakdown6Sources({ ...baseInput, absorbsGatewayCostByKorum: true, gatewayFeeCents: 1_000, realizedGuaranteeContributionsCents: 300, projectedGuaranteeContributionsAt100Cents: 900 });
    expect(result.sourcesCents.supportGuaranteeCents).toBe(900);
    expect(result).toMatchObject({ gatewayLossCents: 1_000, coveredGatewayCents: 1_000, netRevenueCents: -100 });
  });

  it('la proyección nunca baja de lo ya cobrado', () => {
    expect(calculateRevenueBreakdown6Sources({ ...baseInput, realizedGuaranteeContributionsCents: 500, projectedGuaranteeContributionsAt100Cents: 400 }).sourcesCents.supportGuaranteeCents).toBe(500);
  });

  it('en taquilla no hay comisión por tramos y un margen negativo pasa a pérdida, no a fuente', () => {
    const positive = calculateRevenueBreakdown6Sources({ ...baseInput, format: 'TICKETING', bracketFeeCents: 999, netDigitalTicketMarginAt100Cents: 8_000 });
    expect(positive.sourcesCents).toMatchObject({ bracketFeeCents: 0, digitalTicketFeeCents: 8_000 });
    const negative = calculateRevenueBreakdown6Sources({ ...baseInput, format: 'TICKETING', netDigitalTicketMarginAt100Cents: -2_000 });
    expect(negative).toMatchObject({ gatewayLossCents: 2_000, netRevenueCents: -2_000 });
    expect(negative.sourcesCents.digitalTicketFeeCents).toBe(0);
  });

  it('en taquilla «absorber» no resta la pasarela otra vez: el margen ya la descuenta', () => {
    const absorbing = { ...baseInput, format: 'TICKETING', absorbsGatewayCostByKorum: true, gatewayFeeCents: 1_000 } as const;
    expect(calculateRevenueBreakdown6Sources({ ...absorbing, netDigitalTicketMarginAt100Cents: -2_000 })).toMatchObject({ gatewayLossCents: 2_000, netRevenueCents: -2_000 });
    expect(calculateRevenueBreakdown6Sources({ ...absorbing, netDigitalTicketMarginAt100Cents: 8_000 })).toMatchObject({ gatewayLossCents: 0, netRevenueCents: 8_000 });
  });

  it('cada fuente de entrada acaba en su sitio y suma al neto, la comisión y el mantenimiento por su base', () => {
    const result = calculateRevenueBreakdown6Sources({ ...baseInput, bracketFeeCents: 1_000, maintFeeCents: 4_900, approvedSponsorsFeeCents: 300, projectedGuaranteeContributionsAt100Cents: 20, allocatedHuchaTopupNetCents: 7 });
    // Tramos 1.000 = 826 de base (cuota round(1.000 × 21 / 121) = 174); mantenimiento 4.900 = 4.050 (cuota 850). La aportación voluntaria, los comercios y
    // Mi Hucha ya llegan sin IVA. Sin línea de pasarela no hay IVA que asumir: 826 + 20 + 300 + 4.050 + 7 = 5.203.
    expect(result.sourcesCents).toEqual({ bracketFeeCents: 826, supportGuaranteeCents: 20, sponsorFeeCents: 300, digitalTicketFeeCents: 0, maintFeeCents: 4_050, huchaTopupFeeCents: 7 });
    expect(result).toMatchObject({ gatewayLossCents: 0, gatewayVatCents: 0 });
    expect(result.netRevenueCents).toBe(5_203);
  });

  it('el mantenimiento ya asentado sin IVA se suma tal cual, sin quitarle otra vez la cuota', () => {
    const result = calculateRevenueBreakdown6Sources({ ...baseInput, format: 'TICKETING', maintFeeCents: 0, maintFeeSettledBaseCents: 4_050 });
    expect(result.sourcesCents.maintFeeCents).toBe(4_050);
    // Con el proyectado a la vez: 4.900 = 4.050 de base, más los 1.000 ya asentados.
    expect(calculateRevenueBreakdown6Sources({ ...baseInput, maintFeeCents: 4_900, maintFeeSettledBaseCents: 1_000 }).sourcesCents.maintFeeCents).toBe(5_050);
  });

  it('la línea de la pasarela: entera si KORUM la absorbe; si la retiene al liquidar, KORUM asume su IVA (decisión 161); en taquilla, nada', () => {
    // 78,60 € con el IVA dentro: cuota round(7.860 × 21 / 121) = 1.364.
    expect(calculateRevenueBreakdown6Sources({ ...baseInput, gatewayFeeCents: 7_860 })).toMatchObject({ gatewayLossCents: 1_364, gatewayVatCents: 1_364, netRevenueCents: -1_364 });
    expect(calculateRevenueBreakdown6Sources({ ...baseInput, gatewayFeeCents: 7_860, absorbsGatewayCostByKorum: true })).toMatchObject({ gatewayLossCents: 7_860, gatewayVatCents: 0, netRevenueCents: -7_860 });
    expect(calculateRevenueBreakdown6Sources({ ...baseInput, format: 'TICKETING', gatewayFeeCents: 7_860, netDigitalTicketMarginAt100Cents: 500 })).toMatchObject({ gatewayLossCents: 0, gatewayVatCents: 0, netRevenueCents: 500 });
  });

  it('una iniciativa de presupuesto ignora el margen de taquilla', () => {
    expect(calculateRevenueBreakdown6Sources({ ...baseInput, netDigitalTicketMarginAt100Cents: -500 })).toMatchObject({ gatewayLossCents: 0, netRevenueCents: 0 });
  });

  it('Mi Hucha con margen negativo resta del neto sin esconderse', () => {
    // Tramos 100 = 83 de base (cuota round(100 × 21 / 121) = 17); 83 − 30 = 53.
    expect(calculateRevenueBreakdown6Sources({ ...baseInput, bracketFeeCents: 100, allocatedHuchaTopupNetCents: -30 }).netRevenueCents).toBe(53);
  });

  it('rechaza importes que no son enteros o negativos', () => {
    expect(() => calculateRevenueBreakdown6Sources({ ...baseInput, bracketFeeCents: 1.5 })).toThrow(RangeError);
    expect(() => calculateRevenueBreakdown6Sources({ ...baseInput, approvedSponsorsFeeCents: -1 })).toThrow(RangeError);
  });

  it('el neto cuadra con las fuentes en 1.000 combinaciones (semilla fija)', () => {
    const random = createRandom(5);
    const amount = () => Math.floor(random() * 1_000_000);
    for (let i = 0; i < 1_000; i += 1) {
      const result = calculateRevenueBreakdown6Sources({
        format: random() < 0.5 ? 'BUDGET' : 'TICKETING',
        bracketFeeCents: amount(),
        maintFeeCents: amount(),
        gatewayFeeCents: amount(),
        absorbsGatewayCostByKorum: random() < 0.3,
        gatewayVatOnTop: false,
        realizedGuaranteeContributionsCents: amount(),
        projectedGuaranteeContributionsAt100Cents: amount(),
        approvedSponsorsFeeCents: amount(),
        netDigitalTicketMarginAt100Cents: amount() - 500_000,
        allocatedHuchaTopupNetCents: amount() - 500_000
      });
      expect(REVENUE_SOURCE_KEYS.reduce((sum, key) => sum + result.sourcesCents[key], 0) - result.gatewayLossCents).toBe(result.netRevenueCents);
    }
  });
});

describe('calculateRealRevenueFromLedger · ingresos reales desde el libro mayor', () => {
  it('reparte cada cuenta en su fuente y descuenta los costes reales', () => {
    const real = calculateRealRevenueFromLedger([
      { account: 'KORUM_REVENUE_GUARANTEE', balanceCents: 100 },
      { account: 'KORUM_REVENUE_BRACKET', balanceCents: 200 },
      { account: 'KORUM_REVENUE_SPONSOR_FEE', balanceCents: 300 },
      { account: 'KORUM_REVENUE_TICKET_FEE', balanceCents: 400 },
      { account: 'KORUM_REVENUE_MAINTENANCE', balanceCents: 500 },
      { account: 'KORUM_REVENUE_TOPUP_FEE', balanceCents: 600 },
      { account: 'GATEWAY_FEES_EXPENSE', balanceCents: 700 },
      { account: 'GATEWAY_FEES_RECOVERED', balanceCents: 250 },
      { account: 'AUTO_BOOST_EXPENSE', balanceCents: 80 },
      { account: 'CHARGEBACK_LOSSES', balanceCents: 20 },
      // Coste por devolución de PAYCOMET (Sprint 5.20a3, decisión 175): un coste aparte de los contracargos.
      { account: 'REFUND_FEES_EXPENSE', balanceCents: 30 },
      { account: 'INITIATIVE_ESCROW', balanceCents: 999_999 }
    ]);
    expect(real.sourcesCents).toEqual({ bracketFeeCents: 200, supportGuaranteeCents: 100, sponsorFeeCents: 300, digitalTicketFeeCents: 400, maintFeeCents: 500, huchaTopupFeeCents: 600 });
    expect(real).toMatchObject({ sourcesTotalCents: 2_100, gatewayNetCostCents: 450, autoBoostExpenseCents: 80, chargebackLossesCents: 20, refundFeesCents: 30, netRevenueCents: 1_520 });
  });

  it('sin movimientos, todo es cero: ningún ingreso inventado', () => {
    expect(calculateRealRevenueFromLedger([])).toMatchObject({ sourcesTotalCents: 0, netRevenueCents: 0 });
  });
});
