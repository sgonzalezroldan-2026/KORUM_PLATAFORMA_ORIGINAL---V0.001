import { describe, expect, it } from 'vitest';
import { globalOnlyChanges, TARIFF_NOTICE_FORMAT, TARIFF_NOTICE_KEYS, tariffNoticeChanges } from '@/core/admin/tariff-notice';
import { computeStudioBoard, type StudioContext } from '@/core/studio/studio-board';
import { blankStudioDraft, TICKETING_CATEGORY, type StudioDraft } from '@/core/studio/studio-draft';
import { digitalFeeOf, tariffRatesKey, tariffTermsOf, tariffTermsSchema, termsFingerprint, termsMismatch } from '@/core/studio/tariff-terms';

/**
 * QA-FIN07 · Sprint 5.18 (decisión 87): condiciones económicas que se aceptan al publicar. Salen de la misma pizarra del Estudio, suman lo que retiene KORUM al
 * céntimo y su huella solo cambia con las cifras; un cambio de tarifas se distingue de un cambio de cupos.
 */

const CATEGORIES: StudioContext['categories'] = [
  { name: 'Infraestructura y Confort', icon: '🌡️', rule: 'BRACKETS' },
  { name: 'Comunidad y Viajes', icon: '🎒', rule: 'EXEMPT' },
  { name: TICKETING_CATEGORY, icon: '🎟️', rule: 'EXEMPT' }
];

function context(overrides: Partial<StudioContext> = {}): StudioContext {
  return {
    vertical: 'SCHOOL',
    bracket: { mode: 'FLAT', t1MaxCents: 500_000, t2MaxCents: 1_500_000, ratesBps: { t1: 500, t2: 400, t3: 300 } },
    gateway: { pctBps: 100, fixedCents: 9 },
    donationTicketCents: 2500,
    exemptRemainingCents: 100_000,
    medalGrantAvailableCents: 0,
    medalRank: 0,
    maint: { active: true, perInitCents: 4900, annualCapCents: 14_700, paidCents: 0 },
    ticketFee: { fixedCents: 45, pctBps: 200 },
    voucherFee: { fixedCents: 60, pctBps: 150 },
    forProfitSchool: false,
    maxCampaignDays: 60,
    categories: CATEGORIES,
    kybVerified: true,
    tariffsChangedAt: '2026-11-01T09:00:00.000Z',
    ...overrides
  };
}

const budget = (overrides: Partial<StudioDraft> = {}): StudioDraft => ({
  ...blankStudioDraft('BUDGET', 'SCHOOL', '2026-12-10'),
  title: 'Aulas más frescas',
  description: 'Ventilación para las aulas',
  category: 'Infraestructura y Confort',
  costMatCents: 380_000,
  costInstCents: 130_000,
  ...overrides
});
const event = (overrides: Partial<StudioDraft> = {}): StudioDraft => ({ ...blankStudioDraft('TICKETING', 'SCHOOL', '2026-12-10'), title: 'Festival', description: 'Entradas con QR', ticketPriceCents: 800, ticketMax: 200, ...overrides });
const vouchers = (overrides: Partial<StudioDraft> = {}): StudioDraft => ({ ...blankStudioDraft('TICKETING', 'SCHOOL', '2026-12-10', 'VOUCHER'), title: 'Vales del bar', description: 'Vales', ticketPriceCents: 300, ticketMax: 100, ...overrides });

const termsFor = (ctx: StudioContext, draft: StudioDraft) => tariffTermsOf(ctx, draft, computeStudioBoard(ctx, draft));

describe('QA-FIN07 · condiciones económicas aceptadas al publicar (Sprint 5.18, decisión 87)', () => {
  it('presupuesto: comisión, mantenimiento y pasarela de la pizarra; lo que retiene KORUM es su suma exacta y la meta la cuadra', () => {
    const ctx = context();
    const draft = budget();
    const board = computeStudioBoard(ctx, draft);
    if (board.kind !== 'BUDGET') throw new Error('se esperaba presupuesto');
    const terms = tariffTermsOf(ctx, draft, board);
    expect(terms).toMatchObject({ kind: 'BUDGET', bracketBps: board.rateBps, goalCents: board.goalCents, commissionCents: board.bracketFeeCents, maintFeeCents: board.maintFeeCents, gatewayCents: board.gatewayFeeCents, exemptUsedCents: 100_000, digitalFeeFixedCents: null });
    expect(terms.totalRetainedCents).toBe(board.bracketFeeCents + board.maintFeeCents + board.gatewayFeeCents);
    // La meta pública es lo que recibe la entidad más lo que retiene KORUM, al céntimo.
    expect(board.netCents + terms.totalRetainedCents).toBe(terms.goalCents);
    expect(terms.maintFeeCents).toBe(4900);
    expect(Number.isSafeInteger(terms.totalRetainedCents)).toBe(true);
  });

  it('una categoría al 0 % acepta un 0 % de comisión y no depende de los tramos', () => {
    const ctx = context();
    const exempt = termsFor(ctx, budget({ category: 'Comunidad y Viajes', title: 'Colonias de 5º', description: 'Albergue y autobús' }));
    expect(exempt).toMatchObject({ bracketBps: 0, commissionCents: 0 });
    // Cambiar los tramos no cambia las cifras de una campaña que no los paga: su huella sigue siendo la misma.
    const cheaper = termsFor(context({ bracket: { mode: 'FLAT', t1MaxCents: 500_000, t2MaxCents: 1_500_000, ratesBps: { t1: 300, t2: 300, t3: 300 } } }), budget({ category: 'Comunidad y Viajes', title: 'Colonias de 5º', description: 'Albergue y autobús' }));
    expect(termsFingerprint(cheaper)).toBe(termsFingerprint(exempt));
  });

  it('evento: Gastos de gestión digital por entrada y con el aforo completo, la pasarela que pagan y el total sin restar dos veces la pasarela', () => {
    const ctx = context();
    const draft = event();
    const board = computeStudioBoard(ctx, draft);
    if (board.kind !== 'TICKETING') throw new Error('se esperaba taquilla');
    const terms = tariffTermsOf(ctx, draft, board);
    expect(terms).toMatchObject({ kind: 'EVENT', feeMode: draft.ticketFeeMode, digitalFeeFixedCents: 45, digitalFeeBps: 200, units: 200, digitalFeeUnitCents: board.digitalFeeUnitCents, commissionCents: board.totalDigitalFeesCents, gatewayCents: board.totalGatewayCostCents, bracketBps: null });
    expect(terms.totalRetainedCents).toBe(board.totalDigitalFeesCents + board.maintFeeCents);
    expect(terms.commissionCents).toBe(terms.digitalFeeUnitCents! * 200);
  });

  it('vales: la tarifa propia de los vales, por compra, y el máximo si cada vale fuera una compra', () => {
    const ctx = context();
    const draft = vouchers();
    const board = computeStudioBoard(ctx, draft);
    if (board.kind !== 'VOUCHER') throw new Error('se esperaba una venta de vales');
    const terms = tariffTermsOf(ctx, draft, board);
    expect(terms).toMatchObject({ kind: 'VOUCHER', digitalFeeFixedCents: 60, digitalFeeBps: 150, units: 100, digitalFeeUnitCents: board.feeOneCents, commissionCents: board.totalDigitalFeesCents });
    expect(digitalFeeOf(ctx, draft)).toEqual(ctx.voucherFee);
    expect(digitalFeeOf(ctx, event())).toEqual(ctx.ticketFee);
    expect(digitalFeeOf(ctx, budget())).toBeNull();
  });

  it('la huella solo cambia con las cifras: la fecha de las tarifas no entra, pero dice si lo que cambió fue la tarifa o los cupos', () => {
    const before = termsFor(context(), budget());
    const sameFiguresNewDate = termsFor(context({ tariffsChangedAt: '2026-12-01T09:00:00.000Z' }), budget());
    expect(termsFingerprint(sameFiguresNewDate)).toBe(termsFingerprint(before));
    expect(termsMismatch(before, sameFiguresNewDate)).toBeNull();
    // KORUM sube el tramo 1, que esta campaña (5.610 € netos, en el tramo 2) no paga: sus cifras no cambian y no hay nada que volver a aceptar.
    const otherTier = termsFor(context({ bracket: { mode: 'FLAT', t1MaxCents: 500_000, t2MaxCents: 1_500_000, ratesBps: { t1: 600, t2: 400, t3: 300 } }, tariffsChangedAt: '2026-12-01T09:00:00.000Z' }), budget());
    expect(termsMismatch(before, otherTier)).toBeNull();
    // KORUM sube el tramo 2: cambian la comisión y la meta, y cambió la fecha de las tarifas.
    const tariffChanged = termsFor(context({ bracket: { mode: 'FLAT', t1MaxCents: 500_000, t2MaxCents: 1_500_000, ratesBps: { t1: 500, t2: 450, t3: 300 } }, tariffsChangedAt: '2026-12-01T09:00:00.000Z' }), budget());
    expect(termsMismatch(before, tariffChanged)).toBe('TARIFF_CHANGED');
    // Con las mismas tarifas, otra campaña gastó el exento: cambian las cifras por los cupos.
    const quotaChanged = termsFor(context({ exemptRemainingCents: 0 }), budget());
    expect(termsMismatch(before, quotaChanged)).toBe('STALE_BOARD');
  });

  it('lo que manda el navegador se valida entero y sin campos de más; nunca se calcula con ello', () => {
    const terms = termsFor(context(), event());
    expect(tariffTermsSchema.parse(terms)).toEqual(terms);
    expect(tariffTermsSchema.safeParse({ ...terms, extra: 1 }).success).toBe(false);
    expect(tariffTermsSchema.safeParse({ ...terms, goalCents: 1.5 }).success).toBe(false);
    expect(tariffTermsSchema.safeParse({ ...terms, commissionCents: -1 }).success).toBe(false);
  });

  it('la clave de las tarifas cambia con cualquier tarifa, pero no con lo ya gastado del mantenimiento (eso son cupos)', () => {
    const base = context();
    const key = tariffRatesKey(base);
    const spent: StudioContext = { ...base, maint: { ...base.maint, paidCents: 4900 } };
    expect(tariffRatesKey(spent)).toBe(key);
    for (const changed of [
      { ...base, gateway: { pctBps: 120, fixedCents: 9 } },
      { ...base, ticketFee: { fixedCents: 50, pctBps: 200 } },
      { ...base, voucherFee: { fixedCents: 60, pctBps: 175 } },
      { ...base, maint: { ...base.maint, perInitCents: 5900 } },
      { ...base, bracket: { ...base.bracket, mode: 'MARGINAL' as const } }
    ]) {
      expect(tariffRatesKey(changed)).not.toBe(key);
    }
  });
});

describe('QA-FIN07 · aviso de un cambio de tarifas (Sprint 5.18)', () => {
  it('solo lo que cambia, en el orden de la lista, y nunca lo que no es una tarifa de la entidad', () => {
    const before = { t1Bps: 500, maintActive: false, ticketFeeFixedCents: 45, topupFeeCents: 10, maxCampaignDays: 60, gatewayPctBps: 100 };
    const after = { t1Bps: 450, maintActive: true, ticketFeeFixedCents: 45, topupFeeCents: 25, maxCampaignDays: 45, gatewayPctBps: 110 };
    expect(tariffNoticeChanges(before, after)).toEqual([
      { key: 't1Bps', from: 500, to: 450 },
      { key: 'maintActive', from: false, to: true },
      { key: 'gatewayPctBps', from: 100, to: 110 }
    ]);
    // A una entidad con tarifa propia solo le llega lo que se lee de las reglas globales.
    expect(globalOnlyChanges(tariffNoticeChanges(before, after))).toEqual([{ key: 'gatewayPctBps', from: 100, to: 110 }]);
    expect(tariffNoticeChanges(before, before)).toEqual([]);
  });

  it('cada clave que se avisa tiene su forma de escribirse', () => {
    for (const key of TARIFF_NOTICE_KEYS) expect(['cents', 'bps', 'bool', 'mode', 'months']).toContain(TARIFF_NOTICE_FORMAT[key]);
  });
});

describe('QA-FIN07 · el «como mucho» de los vales es un máximo de verdad (auditoría financiera del 5.18)', () => {
  /** Por fuerza bruta: el máximo de gastos repartiendo `units` vales en compras de 1 a `limit`. */
  function brute(fee: (quantity: number) => number, units: number, limit: number): number {
    const best = [0];
    for (let n = 1; n <= units; n += 1) {
      let value = 0;
      for (let q = 1; q <= Math.min(limit, n); q += 1) value = Math.max(value, fee(q) + best[n - q]!);
      best.push(value);
    }
    return best[units]!;
  }

  it('sin fijo por compra, el redondeo puede hacer que varios vales juntos paguen más: el máximo lo cuenta', async () => {
    const { maxDigitalFeesCents } = await import('@/core/studio/voucher-board');
    const { voucherCharge, MAX_VOUCHERS_PER_ORDER } = await import('@/core/ticketing/voucher-rules');
    const ctx = context({ voucherFee: { fixedCents: 0, pctBps: 150 } });
    const draft = vouchers({ ticketPriceCents: 290, ticketFeeMode: 'ADD' });
    const fee = (quantity: number) => voucherCharge({ priceCents: 290, quantity, feeMode: 'ADD', fee: ctx.voucherFee }).serviceFeeCents;
    // 1 vale paga 4 céntimos y 2 vales, 9: más que 2 × 4.
    expect([fee(1), fee(2)]).toEqual([4, 9]);
    for (const units of [1, 2, 3, 7, 60, 137]) expect(maxDigitalFeesCents(ctx, draft, units)).toBe(brute(fee, units, MAX_VOUCHERS_PER_ORDER));
    // Por encima de 50 × 50 vales sigue siendo el máximo (se comprueba contra la fuerza bruta).
    expect(maxDigitalFeesCents(ctx, draft, 2_600)).toBe(brute(fee, 2_600, MAX_VOUCHERS_PER_ORDER));
    expect(maxDigitalFeesCents(ctx, draft, 2_600)).toBeGreaterThan(fee(1) * 2_600);
    // Con un fijo por compra, el máximo es un vale por compra.
    const fixed = context();
    expect(maxDigitalFeesCents(fixed, vouchers(), 100)).toBe(computeStudioBoard(fixed, vouchers()).kind === 'VOUCHER' ? (computeStudioBoard(fixed, vouchers()) as { feeOneCents: number }).feeOneCents * 100 : -1);
  });

  it('una venta sin tope lo dice: sus vales son un objetivo, no un tope', () => {
    const ctx = context();
    const open = termsFor(ctx, vouchers({ voucherCapped: false, voucherTargetCount: 80 }));
    expect(open).toMatchObject({ kind: 'VOUCHER', capped: false, units: 80 });
    expect(termsFor(ctx, vouchers())).toMatchObject({ capped: true });
    expect(termsFor(ctx, budget()).capped).toBeNull();
  });
});
