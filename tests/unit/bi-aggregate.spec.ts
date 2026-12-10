import { describe, expect, it } from 'vitest';
import { type BiInitiativeFacts, type BiOrganizationFacts, buildBiInitiativeRow, buildBiOrganizationRows, progressPercent, settledGatewayVatCents } from '@/core/finance/bi-aggregate';
import { filterByStatus, filterInitiatives, filterOrganizations, forecastByQuarter, summarizeProjection, sumRealRevenues } from '@/core/finance/bi-summary';
import { REVENUE_SOURCE_KEYS } from '@/core/finance/bi-analytics.service';
import type { InitiativeStatus } from '@/types/korum.types';

const facts = (overrides: Partial<BiInitiativeFacts> = {}): BiInitiativeFacts => ({
  id: 1,
  walletEscrowId: 'WLT-ESC-001',
  title: 'Patio cubierto',
  organizationId: 'ORG-A',
  organizationName: 'CEIP A',
  organizationSlug: 'ceip-a',
  province: 'Barcelona',
  status: 'FUNDRAISING',
  format: 'BUDGET',
  quarter: '2026-Q4',
  closesAt: '2026-12-15T10:00:00.000Z',
  goalCents: 100_000,
  raisedCents: 50_000,
  totalContributions: 12,
  bracketFeeCents: 4_000,
  maintFeeCents: 0,
  gatewayFeeCents: 1_500,
  absorbsGatewayCostByKorum: false,
  gatewayVatOnTop: false,
  realizedGuaranteeCents: 300,
  projectedGuaranteeAt100Cents: 900,
  approvedSponsorsFeeCents: 3_750,
  ticketMarginAt100Cents: 0,
  ticketMarginRealizedCents: 0,
  huchaTopupNetCents: 0,
  settled: { sourcesCents: { bracketFeeCents: 0, supportGuaranteeCents: 0, sponsorFeeCents: 0, digitalTicketFeeCents: 0, maintFeeCents: 0, huchaTopupFeeCents: 0 }, costsCents: 0 },
  ...overrides
});

describe('QA-A01 · fila del BI de una iniciativa', () => {
  it('una campaña abierta proyecta tramos, mantenimiento y aportación voluntaria al 100 %, sin IVA', () => {
    const row = buildBiInitiativeRow(facts({ maintFeeCents: 4_900 }));
    // Tramos 4.000 con el IVA dentro = 3.306 de base (cuota round(4.000 × 21 / 121) = 694); mantenimiento 4.900 = 4.050 (cuota 850). La aportación voluntaria
    // y el fee de comercios ya van sin IVA.
    expect(row.sourcesCents).toEqual({ bracketFeeCents: 3_306, supportGuaranteeCents: 900, sponsorFeeCents: 3_750, digitalTicketFeeCents: 0, maintFeeCents: 4_050, huchaTopupFeeCents: 0 });
    // KORUM retiene la línea de la pasarela (15,00 €) al liquidar y asume su IVA: round(1.500 × 21 / 121) = 260 (decisión 161).
    expect(row.gatewayLossCents).toBe(260);
    expect(row.netRevenueCents).toBe(3_306 + 900 + 3_750 + 4_050 - 260);
    expect(row.progressPct).toBe(50);
    // Ponderado: el neto (11.746) por el avance (50 %), redondeado al céntimo.
    expect(row.weightedNetCents).toBe(Math.round((11_746 * 50_000) / 100_000));
    // El mantenimiento ya asentado (sin IVA) de una venta de vales pasa tal cual a la fila.
    expect(buildBiInitiativeRow(facts({ maintFeeCents: 0, maintFeeSettledBaseCents: 4_050 })).sourcesCents.maintFeeCents).toBe(4_050);
  });

  const settledSources = { ...{ bracketFeeCents: 4_000, supportGuaranteeCents: 300, sponsorFeeCents: 3_750, digitalTicketFeeCents: 0, maintFeeCents: 0, huchaTopupFeeCents: 0 } };

  it('una campaña cerrada es lo asentado en su libro: fuentes menos costes, sin proyectar nada (ni la comisión ni la pasarela del plan)', () => {
    const row = buildBiInitiativeRow(facts({ status: 'CLOSED', raisedCents: 100_000, projectedGuaranteeAt100Cents: 9_999, bracketFeeCents: 99_999, settled: { sourcesCents: settledSources, costsCents: 120 } }));
    expect(row.sourcesCents).toEqual(settledSources);
    expect(row.gatewayLossCents).toBe(120);
    expect(row.netRevenueCents).toBe(4_000 + 300 + 3_750 - 120);
    expect(row.collectedNetRevenueCents).toBe(row.netRevenueCents);
    expect(row.isProfitableSelfBoost).toBe(false);
  });

  it.each<InitiativeStatus>(['EXPIRED', 'RESIZE_VOTING', 'REFUNDING', 'REFUNDED'])('una campaña %s no proyecta nada: lleva lo asentado, incluida la pasarela que KORUM pagó y no recupera', (status) => {
    const row = buildBiInitiativeRow(facts({ status, maintFeeCents: 4_900, absorbsGatewayCostByKorum: true, projectedGuaranteeAt100Cents: 9_999, settled: { sourcesCents: { ...settledSources, bracketFeeCents: 0, sponsorFeeCents: 0 }, costsCents: 331 } }));
    expect(row.sourcesCents.bracketFeeCents).toBe(0);
    expect(row.sourcesCents.maintFeeCents).toBe(0);
    expect(row.sourcesCents.supportGuaranteeCents).toBe(300);
    expect(row.gatewayLossCents).toBe(331);
    expect(row.netRevenueCents).toBe(-31);
    expect(row.isNegativeReturnAlert).toBe(true);
    expect(row.isProfitableSelfBoost).toBe(false);
  });

  it('una campaña abierta con fee de patrocinio: el neto lo incluye y el retorno del 💎 no (el fee se conserva haya bonificación o no)', () => {
    // Faltan 100,00 € y la comisión es de 100,00 € con el IVA dentro (82,64 € de base: cuota round(10.000 × 21 / 121) = 1.736); sin línea de pasarela.
    const row = buildBiInitiativeRow(facts({ goalCents: 100_000, raisedCents: 90_000, bracketFeeCents: 10_000, gatewayFeeCents: 0, realizedGuaranteeCents: 0, projectedGuaranteeAt100Cents: 0, approvedSponsorsFeeCents: 10_000 }));
    expect(row.sourcesCents.sponsorFeeCents).toBe(10_000);
    expect(row.sourcesCents.bracketFeeCents).toBe(8_264);
    expect(row.netRevenueCents).toBe(18_264);
    // La bonificación de lo que falta se lleva la comisión entera: a KORUM solo le quedaría el fee, que no cuenta. Retorno 0: no hay 💎.
    expect(row.selfBoostCapCents).toBe(10_000);
    expect(row.netProfitAfterBoostCents).toBe(0);
    expect(row.isProfitableSelfBoost).toBe(false);
  });

  it('una campaña cerrada separa la pasarela de lo ya gastado en Auto-Impulso y contracargos: el neto no cambia, pero la causa se ve (auditoría financiera del 5.2, H2)', () => {
    const closed = buildBiInitiativeRow(facts({ status: 'CLOSED', raisedCents: 100_000, settled: { sourcesCents: { bracketFeeCents: 35_000, supportGuaranteeCents: 0, sponsorFeeCents: 0, digitalTicketFeeCents: 0, maintFeeCents: 0, huchaTopupFeeCents: 0 }, costsCents: 0, sunkCostsCents: 60_000 } }));
    expect(closed).toMatchObject({ gatewayLossCents: 0, sunkCostsCents: 60_000, netRevenueCents: -25_000, isNegativeReturnAlert: true });
    const withGateway = buildBiInitiativeRow(facts({ status: 'REFUNDED', settled: { sourcesCents: { bracketFeeCents: 0, supportGuaranteeCents: 0, sponsorFeeCents: 0, digitalTicketFeeCents: 0, maintFeeCents: 0, huchaTopupFeeCents: 0 }, costsCents: 31, sunkCostsCents: 100 } }));
    expect(withGateway).toMatchObject({ gatewayLossCents: 31, sunkCostsCents: 100, netRevenueCents: -131 });
  });

  it('la bonificación del Auto-Impulso ya aplicada (Sprint 5.21, decisiones 81 y 240): no falta nada, lo recaudado sigue siendo solo dinero real y no enciende el 🚨', () => {
    // Meta 10.000 €, 9.700 € de las familias y 300 € de bonificación sobre una comisión de 350 €, sin línea de pasarela: KORUM cobrará 50 € (41,32 € de base).
    const applied = { status: 'GOAL_REACHED' as const, goalCents: 1_000_000, raisedCents: 970_000, bracketFeeCents: 35_000, gatewayFeeCents: 0, realizedGuaranteeCents: 0, projectedGuaranteeAt100Cents: 0, approvedSponsorsFeeCents: 0, selfBoostArmed: true, selfBoostCents: 30_000 };
    const row = buildBiInitiativeRow(facts(applied));
    expect(row).toMatchObject({ missingTo100Cents: 0, raisedCents: 970_000, selfBoostArmed: true, selfBoostCents: 30_000, isProfitableSelfBoost: false, isNegativeReturnAlert: false });
    expect(row.sourcesCents.bracketFeeCents).toBe(4_132);
    // El avance es el del dinero real (decisión 240); el neto ponderado sí cuenta la campaña como completa, porque se liquida entera.
    expect(row.progressPct).toBe(97);
    expect(row.weightedNetCents).toBe(row.netRevenueCents);
    // La bonificación que se lleva la comisión entera deja el neto en 0: es una decisión de KORUM, no un precio mal puesto.
    expect(buildBiInitiativeRow(facts({ ...applied, raisedCents: 965_000, selfBoostCents: 35_000 }))).toMatchObject({ netRevenueCents: 0, isNegativeReturnAlert: false });
    // Armado y sin aplicar todavía: la fila lo dice y lo que falta sigue contando.
    expect(buildBiInitiativeRow(facts({ ...applied, status: 'FUNDRAISING', selfBoostCents: 0 }))).toMatchObject({ selfBoostArmed: true, selfBoostCents: 0, missingTo100Cents: 30_000, isProfitableSelfBoost: true, netProfitAfterBoostCents: 4_132 });
  });

  it('el diagnóstico «Faltan X» solo se enseña en las campañas que recaudan (ver InitiativeDiagnosis)', () => {
    const expired = buildBiInitiativeRow(facts({ status: 'EXPIRED', raisedCents: 50_000, settled: { sourcesCents: { ...settledSources, sponsorFeeCents: 10_000 }, costsCents: 0 } }));
    expect(expired.missingTo100Cents).toBe(50_000);
    expect(expired.isProfitableSelfBoost).toBe(false);
  });

  it('una campaña devuelta sin nada asentado vale 0 (no hay 🚨 por un plan que nunca se cobró)', () => {
    const row = buildBiInitiativeRow(facts({ status: 'REFUNDED', bracketFeeCents: 20_000, absorbsGatewayCostByKorum: true, gatewayFeeCents: 5_000 }));
    expect(row.netRevenueCents).toBe(0);
    expect(row.isNegativeReturnAlert).toBe(false);
  });

  it('una campaña cuya pasarela cubre KORUM (decisión 174) pierde exactamente la pasarela, lo cuenta como coste y no enciende el 🚨', () => {
    const row = buildBiInitiativeRow(facts({ absorbsGatewayCostByKorum: true, bracketFeeCents: 0, realizedGuaranteeCents: 0, projectedGuaranteeAt100Cents: 0, approvedSponsorsFeeCents: 0, gatewayFeeCents: 6_250 }));
    expect(row.netRevenueCents).toBe(-6_250);
    expect(row.gatewayLossCents).toBe(6_250);
    expect(row.coveredGatewayCents).toBe(6_250);
    expect(row.isNegativeReturnAlert).toBe(false);
    expect(row.tariffFixApplies).toBe(false);
    expect(row.isProfitableSelfBoost).toBe(false);
  });

  it('una venta que KORUM canceló por una suspensión (decisión 238, N85) no enciende el 🚨 ni ofrece «Ajustar precios», abierta o cerrada (pasada final del 5.21)', () => {
    const noSources = { bracketFeeCents: 0, supportGuaranteeCents: 0, sponsorFeeCents: 0, digitalTicketFeeCents: 0, maintFeeCents: 0, huchaTopupFeeCents: 0 };
    // Venta de vales cancelada con algo ya gastado: sigue en GOAL_REACHED hasta liquidar lo gastado, y lo devuelto por KORUM la deja en negativo.
    const open = {
      status: 'GOAL_REACHED' as const, format: 'TICKETING' as const, voucherSale: true, bracketFeeCents: 0, gatewayFeeCents: 0, realizedGuaranteeCents: 0, projectedGuaranteeAt100Cents: 0,
      approvedSponsorsFeeCents: 0, ticketMarginAt100Cents: -500, ticketMarginRealizedCents: -500
    };
    expect(buildBiInitiativeRow(facts(open))).toMatchObject({ isNegativeReturnAlert: true, tariffFixApplies: true });
    expect(buildBiInitiativeRow(facts({ ...open, korumCancelled: true }))).toMatchObject({ isNegativeReturnAlert: false, tariffFixApplies: false });
    // Cerrada sin nada gastado: igual.
    const closed = { status: 'CANCELLED' as const, format: 'TICKETING' as const, voucherSale: true, settled: { sourcesCents: { ...noSources, digitalTicketFeeCents: 100 }, costsCents: 400 } };
    expect(buildBiInitiativeRow(facts(closed))).toMatchObject({ isNegativeReturnAlert: true, tariffFixApplies: true });
    expect(buildBiInitiativeRow(facts({ ...closed, korumCancelled: true }))).toMatchObject({ isNegativeReturnAlert: false, tariffFixApplies: false });
  });

  it('una campaña con presupuesto que KORUM devolvió por una suspensión (decisión 241, N117) tampoco: la pasarela pagada sigue en el neto, sin 🚨', () => {
    const noSources = { bracketFeeCents: 0, supportGuaranteeCents: 0, sponsorFeeCents: 0, digitalTicketFeeCents: 0, maintFeeCents: 0, huchaTopupFeeCents: 0 };
    const refunded = { status: 'REFUNDED' as const, format: 'BUDGET' as const, settled: { sourcesCents: noSources, costsCents: 87 } };
    expect(buildBiInitiativeRow(facts(refunded))).toMatchObject({ netRevenueCents: -87, isNegativeReturnAlert: true, tariffFixApplies: true });
    expect(buildBiInitiativeRow(facts({ ...refunded, korumCancelled: true }))).toMatchObject({ netRevenueCents: -87, isNegativeReturnAlert: false, tariffFixApplies: false });
  });

  it('lo perdonado tras un contracargo (N102) apaga el 🚨 por sí mismo, pero no esconde «Ajustar precios» cuando el precio está mal: no se cuenta dos veces (revisión extra del 5.21)', () => {
    const noSources = { bracketFeeCents: 0, supportGuaranteeCents: 0, sponsorFeeCents: 0, digitalTicketFeeCents: 0, maintFeeCents: 0, huchaTopupFeeCents: 0 };
    // Venta cerrada que pierde 1 € por su precio (1 € de gestión, 2 € de PAYCOMET) y un contracargo de 3 € reclamado y perdonado (gastado y deliberado a la vez).
    const closed = { status: 'CLOSED' as const, format: 'TICKETING' as const, settled: { sourcesCents: { ...noSources, digitalTicketFeeCents: 100 }, costsCents: 200, sunkCostsCents: 300 }, forgivenDebtCents: 300, forgivenSunkCents: 300 };
    expect(buildBiInitiativeRow(facts(closed))).toMatchObject({ netRevenueCents: -400, isNegativeReturnAlert: true, tariffFixApplies: true });
    // Con el precio bien puesto, lo perdonado no enciende nada.
    expect(buildBiInitiativeRow(facts({ ...closed, settled: { ...closed.settled, costsCents: 50 } }))).toMatchObject({ isNegativeReturnAlert: false, tariffFixApplies: false });
    // Lo rebajado de un cargo que no estaba en lo gastado (la gestión devuelta) sí cuenta para los dos: así lo decidió el promotor (decisión 200).
    expect(buildBiInitiativeRow(facts({ ...closed, settled: { ...closed.settled, sunkCostsCents: 0 }, forgivenDebtCents: 100, forgivenSunkCents: 0 }))).toMatchObject({ isNegativeReturnAlert: false, tariffFixApplies: false });
  });

  it('💎 Auto-Impulso: solo cuenta lo ya cobrado más la comisión y el mantenimiento; la aportación proyectada no cambia el resultado', () => {
    const base = { goalCents: 100_000, raisedCents: 90_000, bracketFeeCents: 15_000, maintFeeCents: 0, realizedGuaranteeCents: 0, approvedSponsorsFeeCents: 0 };
    const low = buildBiInitiativeRow(facts({ ...base, projectedGuaranteeAt100Cents: 0 }));
    const high = buildBiInitiativeRow(facts({ ...base, projectedGuaranteeAt100Cents: 99_999 }));
    expect(low.missingTo100Cents).toBe(10_000);
    // Tramos 15.000 = 12.397 de base (cuota round(15.000 × 21 / 121) = 2.603), menos el IVA de la línea de la pasarela (260): 12.137 cobrados. Con la
    // bonificación de los 10.000 que faltan, la comisión queda en 5.000 (4.132 de base): 4.132 − 260 = +38,72 € (Sprint 5.21, decisión 81).
    expect(low.collectedNetRevenueCents).toBe(12_137);
    expect(low.netProfitAfterBoostCents).toBe(3_872);
    expect(low.isProfitableSelfBoost).toBe(true);
    expect(high.netProfitAfterBoostCents).toBe(low.netProfitAfterBoostCents);
    expect(high.isProfitableSelfBoost).toBe(true);
    // Pero la proyección sí sube el neto esperado: son dos vistas distintas.
    expect(high.netRevenueCents).toBeGreaterThan(low.netRevenueCents);
  });

  it('💎 no aparece si la campaña no está recaudando ni si ya está completa', () => {
    expect(buildBiInitiativeRow(facts({ status: 'GOAL_REACHED', raisedCents: 90_000, bracketFeeCents: 15_000 })).isProfitableSelfBoost).toBe(false);
    expect(buildBiInitiativeRow(facts({ raisedCents: 100_000, bracketFeeCents: 15_000 })).isProfitableSelfBoost).toBe(false);
  });

  it('el ponderado redondea la mitad hacia fuera de cero y nunca supera la meta', () => {
    // Comisión de 12,11 € con el IVA dentro = 10,01 € de base (cuota round(1.211 × 21 / 121) = 210): la mitad de 1.001 es 500,5 → 501.
    const half = buildBiInitiativeRow(facts({ goalCents: 2, raisedCents: 1, bracketFeeCents: 1_211, realizedGuaranteeCents: 0, projectedGuaranteeAt100Cents: 0, approvedSponsorsFeeCents: 0, gatewayFeeCents: 0 }));
    expect(half.netRevenueCents).toBe(1_001);
    expect(half.weightedNetCents).toBe(501);
    const negative = buildBiInitiativeRow(facts({ goalCents: 2, raisedCents: 1, absorbsGatewayCostByKorum: true, bracketFeeCents: 0, realizedGuaranteeCents: 0, projectedGuaranteeAt100Cents: 0, approvedSponsorsFeeCents: 0, gatewayFeeCents: 1_001 }));
    expect(negative.weightedNetCents).toBe(-501);
    const over = buildBiInitiativeRow(facts({ goalCents: 100, raisedCents: 250 }));
    expect(over.weightedNetCents).toBe(over.netRevenueCents);
    expect(over.progressPct).toBe(100);
  });

  it('el avance nunca pasa de 100 y una meta 0 no divide por cero', () => {
    expect(progressPercent(250, 100)).toBe(100);
    expect(progressPercent(5, 0)).toBe(0);
    expect(progressPercent(2, 3)).toBe(66);
    // Hacia abajo: 99,5 % no se muestra como 100 % mientras quede importe pendiente.
    expect(progressPercent(99_500, 100_000)).toBe(99);
    expect(progressPercent(100_000, 100_000)).toBe(100);
  });

  it('taquilla: el margen de las entradas se proyecta al aforo completo y, mientras no se venden, lo cobrado solo ve las vendidas y nunca hay 💎', () => {
    const row = buildBiInitiativeRow(
      facts({ format: 'TICKETING', bracketFeeCents: 0, approvedSponsorsFeeCents: 0, realizedGuaranteeCents: 0, projectedGuaranteeAt100Cents: 0, ticketMarginAt100Cents: 8_000, ticketMarginRealizedCents: 2_000, goalCents: 10_000, raisedCents: 9_000 })
    );
    expect(row.sourcesCents.digitalTicketFeeCents).toBe(8_000);
    expect(row.netRevenueCents).toBe(8_000);
    expect(row.collectedNetRevenueCents).toBe(2_000);
    // Una taquilla no tiene comisión por tramos sobre la que bonificar (decisión 33): sin tope, el retorno es lo cobrado y no hay 💎.
    expect(row.selfBoostCapCents).toBe(0);
    expect(row.netProfitAfterBoostCents).toBe(2_000);
    expect(row.isProfitableSelfBoost).toBe(false);
  });
});

describe('QA-A02 · las 6 fuentes cuadran al céntimo en todas las vistas', () => {
  /** Generador determinista (LCG) para no depender del azar. */
  const random = (() => {
    let seed = 20_261_111;
    return (max: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % (max + 1);
    };
  })();
  const STATUSES: InitiativeStatus[] = ['FUNDRAISING', 'GOAL_REACHED', 'CLOSED', 'EXPIRED', 'REFUNDED', 'REFUNDING', 'RESIZE_VOTING'];

  const generated = Array.from({ length: 400 }, (_, index) => {
    const goalCents = 100 * (1 + random(500_000));
    const ticketing = random(1) === 1;
    return facts({
      id: index + 1,
      organizationId: `ORG-${random(3)}`,
      status: STATUSES[random(STATUSES.length - 1)]!,
      format: ticketing ? 'TICKETING' : 'BUDGET',
      quarter: random(1) === 0 ? '2026-Q4' : '2027-Q1',
      goalCents,
      raisedCents: random(goalCents + 5_000),
      bracketFeeCents: random(20_000),
      maintFeeCents: random(3) === 0 ? 4_900 : 0,
      gatewayFeeCents: random(3_000),
      absorbsGatewayCostByKorum: random(3) === 0,
      realizedGuaranteeCents: random(1_500),
      projectedGuaranteeAt100Cents: random(3_000),
      approvedSponsorsFeeCents: random(9_000),
      ticketMarginAt100Cents: random(12_000) - 4_000,
      ticketMarginRealizedCents: random(6_000) - 2_000,
      huchaTopupNetCents: random(600) - 200,
      settled: { sourcesCents: { bracketFeeCents: random(9_000), supportGuaranteeCents: random(900), sponsorFeeCents: random(4_000), digitalTicketFeeCents: random(7_000), maintFeeCents: random(2) * 4_900, huchaTopupFeeCents: random(300) }, costsCents: random(6_000) - 500 }
    });
  });
  const rows = generated.map(buildBiInitiativeRow);

  it('en cada fila, Σ 6 fuentes − pérdida de pasarela === neto, y el neto ponderado nunca pasa del neto', () => {
    for (const row of rows) {
      const total = REVENUE_SOURCE_KEYS.reduce((sum, key) => sum + row.sourcesCents[key], 0);
      expect(total - row.gatewayLossCents - row.sunkCostsCents + row.penaltiesCents, `iniciativa ${row.id}`).toBe(row.netRevenueCents);
      expect(Math.abs(row.weightedNetCents), `ponderado ${row.id}`).toBeLessThanOrEqual(Math.abs(row.netRevenueCents));
      expect(Number.isSafeInteger(row.weightedNetCents)).toBe(true);
    }
  });

  it('la proyección suma exactamente las filas abiertas: KPIs, gráfico y neto salen de lo mismo', () => {
    const projection = summarizeProjection(rows);
    const open = rows.filter((row) => row.status === 'FUNDRAISING' || row.status === 'GOAL_REACHED');
    expect(projection.kpis.expectedNetCents).toBe(open.reduce((sum, row) => sum + row.netRevenueCents, 0));
    expect(projection.netRevenueCents).toBe(projection.kpis.expectedNetCents);
    expect(projection.kpis.weightedNetCents).toBe(open.reduce((sum, row) => sum + row.weightedNetCents, 0));
    expect(projection.kpis.potentialGoalCents).toBe(open.reduce((sum, row) => sum + row.goalCents, 0));
    expect(projection.sourcesTotalCents - projection.gatewayLossCents - projection.sunkCostsCents + projection.penaltiesCents).toBe(projection.netRevenueCents);
    for (const key of REVENUE_SOURCE_KEYS) expect(projection.sourcesCents[key]).toBe(open.reduce((sum, row) => sum + row.sourcesCents[key], 0));
  });

  it('la previsión por trimestre y las filas por entidad suman lo mismo que la proyección', () => {
    const projection = summarizeProjection(rows);
    const forecast = forecastByQuarter(rows);
    expect(forecast.map((quarter) => quarter.quarter)).toEqual([...forecast.map((quarter) => quarter.quarter)].sort());
    expect(forecast.reduce((sum, quarter) => sum + quarter.unweightedNetCents, 0)).toBe(projection.kpis.expectedNetCents);
    expect(forecast.reduce((sum, quarter) => sum + quarter.weightedNetCents, 0)).toBe(projection.kpis.weightedNetCents);
    expect(forecast.reduce((sum, quarter) => sum + quarter.goalCents, 0)).toBe(projection.kpis.potentialGoalCents);

    const organizations: BiOrganizationFacts[] = [0, 1, 2, 3].map((index) => ({
      id: `ORG-${index}`, slug: `org-${index}`, name: `Entidad ${index}`, province: 'Barcelona', health: 'OK', medalRank: index, completedThisYear: index, completedHistorical: index * 2, activeSponsorsCount: index, historicalSponsorsCount: index * 3
    }));
    const byOrganization = buildBiOrganizationRows(organizations, rows);
    expect(byOrganization.reduce((sum, row) => sum + row.expectedNetCents, 0)).toBe(projection.kpis.expectedNetCents);
    expect(byOrganization.reduce((sum, row) => sum + row.currentRaisedCents, 0)).toBe(projection.kpis.raisedCents);
    expect(byOrganization.reduce((sum, row) => sum + row.openCount, 0)).toBe(rows.filter((row) => row.status === 'FUNDRAISING' || row.status === 'GOAL_REACHED').length);
  });
});

describe('QA-A01 · filtros del BI', () => {
  const organizations: BiOrganizationFacts[] = [
    { id: 'A', slug: 'a', name: 'A', province: 'Barcelona', health: 'OK', medalRank: 0, completedThisYear: 0, completedHistorical: 0, activeSponsorsCount: 0, historicalSponsorsCount: 0 },
    { id: 'B', slug: 'b', name: 'B', province: 'Madrid', health: 'CALL', medalRank: 1, completedThisYear: 0, completedHistorical: 0, activeSponsorsCount: 0, historicalSponsorsCount: 0 },
    { id: 'C', slug: 'c', name: 'C', province: 'Madrid', health: 'OK', medalRank: 2, completedThisYear: 0, completedHistorical: 0, activeSponsorsCount: 0, historicalSponsorsCount: 0 }
  ];
  const rows = [
    buildBiInitiativeRow(facts({ id: 1, organizationId: 'A', quarter: '2026-Q4' })),
    buildBiInitiativeRow(facts({ id: 2, organizationId: 'B', quarter: '2027-Q1' })),
    buildBiInitiativeRow(facts({ id: 3, organizationId: 'C', quarter: '2026-Q4', status: 'CLOSED' })),
    buildBiInitiativeRow(facts({ id: 4, organizationId: 'C', quarter: '2026-Q4', status: 'GOAL_REACHED' }))
  ];

  it('filtra entidades por provincia, entidad y estado de acompañamiento, y las iniciativas por esas entidades y el trimestre', () => {
    expect(filterOrganizations(organizations, {}).map((organization) => organization.id)).toEqual(['A', 'B', 'C']);
    expect(filterOrganizations(organizations, { province: 'Madrid' }).map((organization) => organization.id)).toEqual(['B', 'C']);
    expect(filterOrganizations(organizations, { province: 'Madrid', health: 'OK' }).map((organization) => organization.id)).toEqual(['C']);
    expect(filterOrganizations(organizations, { organizationId: 'A', province: 'Madrid' })).toEqual([]);

    const madrid = new Set(['B', 'C']);
    expect(filterInitiatives(rows, madrid, {}).map((row) => row.id)).toEqual([2, 3, 4]);
    expect(filterInitiatives(rows, madrid, { quarter: '2026-Q4' }).map((row) => row.id)).toEqual([3, 4]);
    expect(filterInitiatives(rows, new Set(), {})).toEqual([]);
  });

  it('el listado global separa activas (recaudando) de terminadas (logro conseguido y cerradas)', () => {
    expect(filterByStatus(rows, 'ACTIVE').map((row) => row.id)).toEqual([1, 2]);
    expect(filterByStatus(rows, 'FINISHED').map((row) => row.id)).toEqual([3, 4]);
    expect(filterByStatus(rows, 'ALL')).toHaveLength(4);
    expect(filterByStatus(rows, undefined)).toHaveLength(4);
  });
});

describe('QA-FIN05 · ingresos reales por entidad', () => {
  const part = (sources: Partial<Record<(typeof REVENUE_SOURCE_KEYS)[number], number>>, costs: { gateway?: number; boost?: number; chargebacks?: number; refundFees?: number; writeOffs?: number } = {}) => ({
    sourcesCents: { bracketFeeCents: 0, supportGuaranteeCents: 0, sponsorFeeCents: 0, digitalTicketFeeCents: 0, maintFeeCents: 0, huchaTopupFeeCents: 0, ...sources },
    gatewayNetCostCents: costs.gateway ?? 0,
    autoBoostExpenseCents: costs.boost ?? 0,
    chargebackLossesCents: costs.chargebacks ?? 0,
    refundFeesCents: costs.refundFees ?? 0,
    debtWriteOffsCents: costs.writeOffs ?? 0
  });

  it('suma fuentes y costes de varias entidades y el neto sale de la misma identidad', () => {
    const total = sumRealRevenues([part({ supportGuaranteeCents: 1_000, digitalTicketFeeCents: 10_780 }, { gateway: 1_500, boost: 200 }), part({ bracketFeeCents: 4_000, sponsorFeeCents: 3_750 }, { gateway: 500, chargebacks: 100, refundFees: 40, writeOffs: 25 })]);
    expect(total.sourcesTotalCents).toBe(19_530);
    expect(total.gatewayNetCostCents).toBe(2_000);
    expect(total.autoBoostExpenseCents).toBe(200);
    expect(total.chargebackLossesCents).toBe(100);
    // El coste por devolución de PAYCOMET (Sprint 5.20a3, decisión 175) es un coste más del neto.
    expect(total.refundFeesCents).toBe(40);
    // Lo que se da por perdido de un cargo que la entidad no paga (Sprint 5.20c, decisión 193), también.
    expect(total.debtWriteOffsCents).toBe(25);
    expect(total.netRevenueCents).toBe(19_530 - 2_365);
  });

  it('sin entidades no hay ingresos ni costes (nunca una cifra inventada)', () => {
    const total = sumRealRevenues([]);
    expect(total.sourcesTotalCents).toBe(0);
    expect(total.netRevenueCents).toBe(0);
    expect(Object.values(total.sourcesCents).every((cents) => cents === 0)).toBe(true);
  });
});

describe('Sprint 5.20a · 🚨 sin la cuota de IVA de la pasarela que asume KORUM (decisión 165)', () => {
  const emptySources = { bracketFeeCents: 0, supportGuaranteeCents: 0, sponsorFeeCents: 0, digitalTicketFeeCents: 0, maintFeeCents: 0, huchaTopupFeeCents: 0 };

  it('la cuota asumida de una campaña liquidada es exacta: la línea retenida menos lo recuperado en el libro', () => {
    // 78,62 € de línea: 64,98 € recuperados y 13,64 € de cuota. 78,63 € daría la misma base, así que la cuota no se deduce de la base: se lee de las cifras.
    expect(settledGatewayVatCents(7_862, 6_498)).toBe(1_364);
    expect(settledGatewayVatCents(7_863, 6_498)).toBe(1_365);
    // Liquidación anterior al sprint: se recuperó la línea entera, no hay cuota.
    expect(settledGatewayVatCents(7_862, 7_862)).toBe(0);
    // Sin liquidar, o si KORUM absorbe la pasarela, tampoco.
    expect(settledGatewayVatCents(7_862, 0)).toBe(0);
    expect(settledGatewayVatCents(0, 0)).toBe(0);
    // Unas cifras que cambiaran después de liquidar nunca dan más que la cuota de la línea (17,36 € de 100,00 €): no esconden una pérdida.
    expect(settledGatewayVatCents(10_000, 6_498)).toBe(1_736);
    expect(settledGatewayVatCents(5_000, 6_498)).toBe(0);
  });

  it('una campaña cerrada sin comisión no enciende el 🚨 por esa cuota, pero sí por un céntimo más de pérdida; y el botón de tarifas sigue a la alerta', () => {
    const closed = (costsCents: number, sunkCostsCents = 0) =>
      buildBiInitiativeRow(facts({ status: 'CLOSED', settled: { sourcesCents: emptySources, costsCents, sunkCostsCents, gatewayRetainedCents: 7_862, gatewayRecoveredCents: 6_498 } }));
    expect(closed(1_364)).toMatchObject({ netRevenueCents: -1_364, assumedGatewayVatCents: 1_364, isNegativeReturnAlert: false, tariffFixApplies: false });
    expect(closed(1_365)).toMatchObject({ netRevenueCents: -1_365, assumedGatewayVatCents: 1_364, isNegativeReturnAlert: true, tariffFixApplies: true });
    // Si lo negativo es lo ya gastado (un Auto-Impulso o un contracargo), hay 🚨 pero subir tarifas no lo arregla: sin botón.
    expect(closed(1_364, 500)).toMatchObject({ netRevenueCents: -1_864, isNegativeReturnAlert: true, tariffFixApplies: false });
  });

  it('una campaña abierta sin comisión tampoco: la cuota de su línea queda fuera de la alerta, y la pasarela entera si KORUM la cubre (decisión 174)', () => {
    const open = (overrides: Partial<BiInitiativeFacts>) => buildBiInitiativeRow(facts({ status: 'FUNDRAISING', bracketFeeCents: 0, maintFeeCents: 0, gatewayFeeCents: 1_000, realizedGuaranteeCents: 0, projectedGuaranteeAt100Cents: 0, approvedSponsorsFeeCents: 0, ...overrides }));
    expect(open({})).toMatchObject({ netRevenueCents: -174, assumedGatewayVatCents: 174, isNegativeReturnAlert: false, tariffFixApplies: false });
    expect(open({ absorbsGatewayCostByKorum: true })).toMatchObject({ netRevenueCents: -1_000, assumedGatewayVatCents: 0, coveredGatewayCents: 1_000, isNegativeReturnAlert: false, tariffFixApplies: false });
    // Un céntimo más de pérdida que lo cubierto sí avisa: un Auto-Impulso perdido, por ejemplo, sin botón de tarifas.
    expect(open({ absorbsGatewayCostByKorum: true, sunkCostsCents: 1 })).toMatchObject({ netRevenueCents: -1_001, isNegativeReturnAlert: true, tariffFixApplies: false });
    expect(open({ sunkCostsCents: 300 })).toMatchObject({ netRevenueCents: -474, isNegativeReturnAlert: true, tariffFixApplies: false });
  });

  it('cerrada y cubierta: lo cubierto es la pasarela de la meta, no la de Mi Hucha ni la de los comercios, que pagan sus gestiones; su pérdida sigue avisando', () => {
    // El caso de la auditoría final: 40 cobros de Mi Hucha de 10,30 € con 25 céntimos de gestión sin IVA (1.000) y 46 de PAYCOMET cada uno (1.840); 5.000 de la meta.
    const closed = (ownFeeGatewayCents: number) =>
      buildBiInitiativeRow(
        facts({
          status: 'CLOSED',
          absorbsGatewayCostByKorum: true,
          settled: { sourcesCents: { ...emptySources, huchaTopupFeeCents: 1_000 }, costsCents: 6_840, gatewayRetainedCents: 0, gatewayRecoveredCents: 0, ownFeeGatewayCents }
        })
      );
    expect(closed(1_840)).toMatchObject({ netRevenueCents: -5_840, coveredGatewayCents: 5_000, isNegativeReturnAlert: true, tariffFixApplies: true });
    // Sin pérdida en Mi Hucha (su gestión cubre su pasarela), la cobertura no enciende el 🚨.
    const covered = buildBiInitiativeRow(
      facts({ status: 'CLOSED', absorbsGatewayCostByKorum: true, settled: { sourcesCents: { ...emptySources, huchaTopupFeeCents: 2_000 }, costsCents: 6_840, ownFeeGatewayCents: 1_840 } })
    );
    expect(covered).toMatchObject({ netRevenueCents: -4_840, coveredGatewayCents: 5_000, isNegativeReturnAlert: false });
  });

  it('cerrada tras dejar de cubrirla: la pasarela de lo recaudado de más que KORUM cubrió en cada pago sigue sin encender el 🚨, y nada más', () => {
    // El caso de la auditoría final: 942 de PAYCOMET hasta la meta (lo estimado, base 992 recuperada) y 2 × 59 de dos pagos de 50 € por encima de ella hechos con
    // la pasarela cubierta, que no se recuperan: neto −68 (942 + 118 − 992).
    const closed = (costsCents: number, coveredOverGoalGatewayCents?: number) =>
      buildBiInitiativeRow(
        facts({ status: 'CLOSED', gatewayVatOnTop: true, settled: { sourcesCents: emptySources, costsCents, gatewayRetainedCents: 1_200, gatewayRecoveredCents: 992, coveredOverGoalGatewayCents } })
      );
    expect(closed(68, 118)).toMatchObject({ netRevenueCents: -68, coveredGatewayCents: 68, isNegativeReturnAlert: false });
    // Sin pagos cubiertos, la misma pérdida avisa; y un céntimo más de lo cubierto, también.
    expect(closed(68)).toMatchObject({ netRevenueCents: -68, coveredGatewayCents: 0, isNegativeReturnAlert: true });
    expect(closed(119, 118)).toMatchObject({ netRevenueCents: -119, coveredGatewayCents: 118, isNegativeReturnAlert: true });
    // En una campaña que no se consigue, lo pagado es el coste de devolver: avisa igual.
    expect(buildBiInitiativeRow(facts({ status: 'REFUNDED', gatewayVatOnTop: true, settled: { sourcesCents: emptySources, costsCents: 68, coveredOverGoalGatewayCents: 118 } }))).toMatchObject({ coveredGatewayCents: 0, isNegativeReturnAlert: true });
  });
});

describe('Sprint 5.20c2 · N63 · una rebaja de la deuda no enciende el 🚨 (decisión 200)', () => {
  const emptySources = { bracketFeeCents: 0, supportGuaranteeCents: 0, sponsorFeeCents: 0, digitalTicketFeeCents: 0, maintFeeCents: 0, huchaTopupFeeCents: 0 };

  it('la venta cerrada con un cargo rebajado por el Super-Admin baja el neto, pero la rebaja es una decisión: sin 🚨 ni «Ajustar precios»; un céntimo más de pérdida sí avisa', () => {
    // Un cargo de 6,00 € (gestión devuelta y pasarela) del que KORUM rebaja 4,00 €: el neto baja 4,00 €, sin que nada esté mal puesto.
    const closed = (costsCents: number, forgivenDebtCents?: number) => buildBiInitiativeRow(facts({ status: 'CLOSED', format: 'TICKETING', settled: { sourcesCents: emptySources, costsCents }, forgivenDebtCents }));
    expect(closed(400, 400)).toMatchObject({ netRevenueCents: -400, isNegativeReturnAlert: false, tariffFixApplies: false });
    expect(closed(401, 400)).toMatchObject({ netRevenueCents: -401, isNegativeReturnAlert: true });
    // Sin la rebaja, la misma pérdida avisa como siempre.
    expect(closed(400)).toMatchObject({ isNegativeReturnAlert: true, tariffFixApplies: true });
    // Una cifra negativa nunca resta del margen deliberado: se trata como cero.
    expect(closed(400, -50)).toMatchObject({ isNegativeReturnAlert: true });
  });

  it('en una fila abierta, lo rebajado tampoco cuenta para el 🚨 ni para el botón de tarifas', () => {
    const open = (overrides: Partial<BiInitiativeFacts>) =>
      buildBiInitiativeRow(facts({ status: 'FUNDRAISING', bracketFeeCents: 0, maintFeeCents: 0, gatewayFeeCents: 0, realizedGuaranteeCents: 0, projectedGuaranteeAt100Cents: 0, approvedSponsorsFeeCents: 0, ...overrides }));
    expect(open({ sunkCostsCents: 300, forgivenDebtCents: 300 })).toMatchObject({ netRevenueCents: -300, isNegativeReturnAlert: false, tariffFixApplies: false });
    expect(open({ sunkCostsCents: 300 })).toMatchObject({ netRevenueCents: -300, isNegativeReturnAlert: true });
  });
});

describe('Sprint 5.20c3 · una deuda por incumplimiento ni enciende ni apaga el 🚨 (decisión 196)', () => {
  const emptySources = { bracketFeeCents: 0, supportGuaranteeCents: 0, sponsorFeeCents: 0, digitalTicketFeeCents: 0, maintFeeCents: 0, huchaTopupFeeCents: 0 };
  const sixSources = (row: { sourcesCents: Record<(typeof REVENUE_SOURCE_KEYS)[number], number> }) => REVENUE_SOURCE_KEYS.reduce((total, key) => total + row.sourcesCents[key], 0);

  it('una penalización suma al neto de la venta cerrada, pero no tapa su precio mal puesto', () => {
    const closed = (penaltiesCents?: number) =>
      buildBiInitiativeRow(facts({ status: 'CLOSED', format: 'TICKETING', settled: { sourcesCents: emptySources, costsCents: 3_000 }, penaltiesCents, breachRevenueCents: penaltiesCents }));
    expect(closed()).toMatchObject({ netRevenueCents: -3_000, isNegativeReturnAlert: true, tariffFixApplies: true });
    // 100,00 € de penalización por otro incumplimiento: el neto la cuenta (+70,00 €), pero el 🚨 y «Ajustar precios» siguen, porque la tarifa sigue perdiendo.
    const withPenalty = closed(10_000);
    expect(withPenalty).toMatchObject({ penaltiesCents: 10_000, sunkCostsCents: 0, netRevenueCents: 7_000, pricingNetCents: -3_000, isNegativeReturnAlert: true, tariffFixApplies: true });
    expect(sixSources(withPenalty) - withPenalty.gatewayLossCents - withPenalty.sunkCostsCents + withPenalty.penaltiesCents).toBe(withPenalty.netRevenueCents);
  });

  it('dejar de reclamar la comisión que correspondía no enciende el 🚨 por su IVA; una pérdida de verdad en la misma fila, sí', () => {
    // Campaña al 0 % cerrada y sin pérdida, con una comisión de 121,00 € (100,00 € de base en el tramo) que KORUM deja de reclamar entera.
    const exempt = (sunkCostsCents: number) =>
      buildBiInitiativeRow(facts({ status: 'CLOSED', settled: { sourcesCents: { ...emptySources, bracketFeeCents: 10_000 }, costsCents: 0, sunkCostsCents }, breachRevenueCents: 10_000, breachWriteOffsCents: 12_100 }));
    expect(exempt(12_100)).toMatchObject({ netRevenueCents: -2_100, pricingNetCents: 0, pricingSunkCostsCents: 0, isNegativeReturnAlert: false, tariffFixApplies: false });
    // Un céntimo más de lo ya gastado (un contracargo, por ejemplo) sí es una pérdida y avisa, sin «Ajustar precios».
    expect(exempt(12_101)).toMatchObject({ netRevenueCents: -2_101, pricingNetCents: -1, pricingSunkCostsCents: 1, isNegativeReturnAlert: true, tariffFixApplies: false });
  });

  it('en una abierta, la penalización ya asentada suma al neto y a la proyección sin contar para el 🚨, y dejarla de reclamar no cambia nada', () => {
    const open = (overrides: Partial<BiInitiativeFacts>) =>
      buildBiInitiativeRow(
        facts({ status: 'GOAL_REACHED', raisedCents: 100_000, bracketFeeCents: 0, maintFeeCents: 0, gatewayFeeCents: 0, realizedGuaranteeCents: 0, projectedGuaranteeAt100Cents: 0, approvedSponsorsFeeCents: 0, ...overrides })
      );
    expect(open({ sunkCostsCents: 300 })).toMatchObject({ netRevenueCents: -300, isNegativeReturnAlert: true });
    const withPenalty = open({ sunkCostsCents: 300, penaltiesCents: 20_000, breachRevenueCents: 20_000 });
    expect(withPenalty).toMatchObject({ penaltiesCents: 20_000, netRevenueCents: 19_700, pricingNetCents: -300, isNegativeReturnAlert: true });
    const projection = summarizeProjection([withPenalty]);
    expect(projection).toMatchObject({ sunkCostsCents: 300, penaltiesCents: 20_000, netRevenueCents: 19_700 });
    expect(projection.sourcesTotalCents - projection.gatewayLossCents - projection.sunkCostsCents + projection.penaltiesCents).toBe(projection.netRevenueCents);
    expect(open({ sunkCostsCents: 20_000, penaltiesCents: 20_000, breachRevenueCents: 20_000, breachWriteOffsCents: 20_000 })).toMatchObject({ netRevenueCents: 0, isNegativeReturnAlert: false });
  });

  it('el 🚨 de una campaña devuelta con una penalización mayor que su pérdida enseña el neto que lo decide, no el de la fila (auditoría financiera del 5.20c3)', () => {
    // Devuelta: KORUM pagó 15,00 € de pasarela por devolver. Una penalización de 50,00 € deja la fila en +35,00 €, pero el aviso mira −15,00 €.
    const refunded = buildBiInitiativeRow(facts({ status: 'REFUNDED', settled: { sourcesCents: emptySources, costsCents: 1_500 }, penaltiesCents: 5_000, breachRevenueCents: 5_000 }));
    expect(refunded).toMatchObject({ netRevenueCents: 3_500, pricingNetCents: -1_500, pricingSunkCostsCents: 0, isNegativeReturnAlert: true });
    expect(refunded.netRevenueCents).toBeGreaterThan(0);
    expect(refunded.pricingNetCents).toBeLessThan(0);
    // Sin ninguna deuda por incumplimiento, los dos netos coinciden.
    const plain = buildBiInitiativeRow(facts({ status: 'REFUNDED', settled: { sourcesCents: emptySources, costsCents: 1_500, sunkCostsCents: 200 } }));
    expect(plain).toMatchObject({ netRevenueCents: -1_700, pricingNetCents: -1_700, pricingSunkCostsCents: 200 });
  });
});
