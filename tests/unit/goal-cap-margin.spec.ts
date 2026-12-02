import { describe, expect, it } from 'vitest';
import { digitalFeeShortfall } from '@/core/finance/pricing-health';
import { calculateStudioTicketingTCO } from '@/core/finance/tco.service';
import { effectiveGoalCapCents, goalAboveCap, goalCapSchema, goalCapSource, MAX_GOAL_CENTS } from '@/core/studio/goal-cap';
import { computeStudioBoard, publishBlockers, saveProblems, type StudioContext } from '@/core/studio/studio-board';
import { blankStudioDraft, TICKETING_CATEGORY, type StudioDraft } from '@/core/studio/studio-draft';
import { computeVoucherBoard, worstVoucherMarginCents } from '@/core/studio/voucher-board';
import { voucherCharge } from '@/core/ticketing/voucher-rules';

/**
 * QA-FIN10 (Sprint 5.18b) · reglas puras del tope de la meta (decisiones 77 y 146) y del margen negativo de entradas y vales (decisiones 74 y 147).
 */

const NOW = new Date('2026-11-20T10:00:00.000Z');
const CLOSES_ON = '2026-12-10';

const context = (overrides: Partial<StudioContext> = {}): StudioContext => ({
  vertical: 'SCHOOL',
  bracket: { mode: 'FLAT', t1MaxCents: 500_000, t2MaxCents: 1_500_000, ratesBps: { t1: 500, t2: 400, t3: 300 } },
  gateway: { pctBps: 100, fixedCents: 9 },
  donationTicketCents: 2500,
  exemptRemainingCents: 0,
  medalGrantAvailableCents: 0,
  medalRank: 0,
  maint: { active: false, perInitCents: 4900, annualCapCents: 14_700, paidCents: 0 },
  ticketFee: { fixedCents: 45, pctBps: 200 },
  voucherFee: { fixedCents: 45, pctBps: 200 },
  forProfitSchool: false,
  maxCampaignDays: 60,
  categories: [
    { name: 'Excursiones', icon: '🚌', rule: 'BRACKETS' },
    { name: TICKETING_CATEGORY, icon: '🎟️', rule: 'EXEMPT' }
  ],
  kybVerified: true,
  ...overrides
});

const describedDraft = (draft: StudioDraft): StudioDraft => ({ ...draft, title: 'Fiesta de fin de curso', description: 'Para todo el cole.', stage: draft.stage || 'Recaudando' });
const budget = (costMatCents: number): StudioDraft => describedDraft({ ...blankStudioDraft('BUDGET', 'SCHOOL', CLOSES_ON), category: 'Excursiones', costMatCents });
const tickets = (overrides: Partial<StudioDraft> = {}): StudioDraft => describedDraft({ ...blankStudioDraft('TICKETING', 'SCHOOL', CLOSES_ON), ticketPriceCents: 100, ticketMax: 200, ...overrides });
const vouchers = (overrides: Partial<StudioDraft> = {}): StudioDraft => describedDraft({ ...blankStudioDraft('TICKETING', 'SCHOOL', CLOSES_ON, 'VOUCHER'), ...overrides });

const blockersOf = (ctx: StudioContext, draft: StudioDraft) => publishBlockers(ctx, draft, computeStudioBoard(ctx, draft), NOW);

describe('tope de la meta (decisiones 77 y 146)', () => {
  it('manda el de la entidad, más alto o más bajo que el global; sin el suyo, el global; sin ninguno, sin límite', () => {
    expect(effectiveGoalCapCents(300_000, 2_000_000)).toBe(300_000);
    expect(effectiveGoalCapCents(5_000_000, 2_000_000)).toBe(5_000_000);
    expect(effectiveGoalCapCents(null, 2_000_000)).toBe(2_000_000);
    expect(effectiveGoalCapCents(null, null)).toBeNull();
    expect(effectiveGoalCapCents(undefined, undefined)).toBeNull();
    expect(goalCapSource(300_000, 2_000_000)).toBe('OWN');
    expect(goalCapSource(null, 2_000_000)).toBe('GLOBAL');
    expect(goalCapSource(null, null)).toBe('NONE');
  });

  it('una meta igual al tope se publica; un céntimo más, no; sin tope, cualquiera', () => {
    expect(goalAboveCap(300_000, 300_000)).toBe(false);
    expect(goalAboveCap(300_001, 300_000)).toBe(true);
    expect(goalAboveCap(MAX_GOAL_CENTS, null)).toBe(false);
  });

  it('la consola admite vacío o de 1 € al techo técnico; ni 0, ni decimales, ni más', () => {
    expect(goalCapSchema.safeParse(null).success).toBe(true);
    expect(goalCapSchema.safeParse(100).success).toBe(true);
    expect(goalCapSchema.safeParse(MAX_GOAL_CENTS).success).toBe(true);
    for (const wrong of [0, 99, 150.5, -100, MAX_GOAL_CENTS + 1, '3000']) expect(goalCapSchema.safeParse(wrong).success, String(wrong)).toBe(false);
  });

  it('QA-FIN10: con un tope propio de 3.000 €, ni una campaña, ni una taquilla, ni una venta de vales de 3.500 € de meta se publican', () => {
    const own = context({ goalCapCents: 300_000 });
    // Campaña con presupuesto: la meta de la pizarra pasa de 3.000 €.
    const campaign = budget(300_000);
    expect(computeStudioBoard(own, campaign).goalCents).toBeGreaterThan(300_000);
    expect(blockersOf(own, campaign)).toContain('GOAL_ABOVE_CAP');
    // Taquilla de 350 entradas de 10 €, gestión encima: meta de 3.500 €.
    const event = tickets({ ticketPriceCents: 1000, ticketMax: 350, ticketFeeMode: 'ADD' });
    expect(computeStudioBoard(own, event).goalCents).toBe(350_000);
    expect(blockersOf(own, event)).toContain('GOAL_ABOVE_CAP');
    // Venta de 350 vales de 10 €, gestión encima: meta de 3.500 €.
    const sale = vouchers({ ticketPriceCents: 1000, ticketMax: 350, ticketFeeMode: 'ADD' });
    expect(computeStudioBoard(own, sale).goalCents).toBe(350_000);
    expect(blockersOf(own, sale)).toContain('GOAL_ABOVE_CAP');
    // Las demás tienen el global (20.000 €) y, sin ninguno, no hay límite.
    for (const draft of [campaign, event, sale]) {
      expect(blockersOf(context({ goalCapCents: 2_000_000 }), draft)).not.toContain('GOAL_ABOVE_CAP');
      expect(blockersOf(context(), draft)).not.toContain('GOAL_ABOVE_CAP');
      expect(blockersOf(context({ goalCapCents: null }), draft)).toEqual([]);
    }
  });

  it('una venta sin tope se mide con su objetivo: es la meta que se publica', () => {
    const open = vouchers({ ticketPriceCents: 1000, voucherCapped: false, voucherTargetCount: 400, ticketFeeMode: 'ADD' });
    expect(blockersOf(context({ goalCapCents: 300_000 }), open)).toContain('GOAL_ABOVE_CAP');
    expect(blockersOf(context({ goalCapCents: 400_000 }), open)).not.toContain('GOAL_ABOVE_CAP');
  });

  it('pasar la gestión encima del precio sube la meta de una taquilla (va el precio entero) y puede chocar con el tope', () => {
    const inc = tickets({ ticketPriceCents: 1000, ticketMax: 300, ticketFeeMode: 'INC' });
    const capped = context({ goalCapCents: 290_000 });
    expect(computeStudioBoard(capped, inc).goalCents).toBeLessThan(290_000);
    expect(blockersOf(capped, inc)).not.toContain('GOAL_ABOVE_CAP');
    expect(blockersOf(capped, { ...inc, ticketFeeMode: 'ADD' })).toContain('GOAL_ABOVE_CAP');
  });
});

describe('validez de una venta de vales ya publicada (decisión 76; auditoría financiera del 5.18b, H1)', () => {
  it('una venta publicada antes con más de 3 meses guarda su texto: conserva su validez; un borrador no puede, ni una venta nueva alargarla', () => {
    // Cierre el 20 de diciembre y validez hasta el 31 de agosto: la de antes del sprint, más de 3 meses.
    const legacy = vouchers({ closesOn: '2026-12-20', voucherValidOn: '2027-08-31' });
    const published = { closesAt: new Date('2026-12-20T22:59:00.000Z'), voucherValidUntil: new Date('2027-08-31T21:59:00.000Z') };
    expect(saveProblems(context(), legacy, NOW)).toContain('VALIDITY_TOO_LATE');
    expect(saveProblems(context(), legacy, NOW, published)).not.toContain('VALIDITY_TOO_LATE');
    // Una venta publicada con 3 meses no gana más al guardar otra fecha.
    const recent = { closesAt: new Date('2026-12-20T22:59:00.000Z'), voucherValidUntil: new Date('2027-03-20T22:59:00.000Z') };
    expect(saveProblems(context(), vouchers({ closesOn: '2026-12-20', voucherValidOn: '2027-03-21' }), NOW, recent)).toContain('VALIDITY_TOO_LATE');
  });
});

describe('margen negativo de entradas y vales (decisiones 74 y 147)', () => {
  // La tarifa de la semilla para una entidad con la gestión mínima: 0,05 € por entrada o compra, sin porcentaje.
  const lowFee = context({ ticketFee: { fixedCents: 5, pctBps: 0 }, voucherFee: { fixedCents: 5, pctBps: 0 } });

  it('QA-FIN10: con la tarifa normal, unas entradas de 1 € con la gestión incluida se publican; con una que no cubre PAYCOMET, no, ni dentro ni encima', () => {
    expect(blockersOf(context(), tickets({ ticketFeeMode: 'INC' }))).toEqual([]);
    expect(blockersOf(lowFee, tickets({ ticketFeeMode: 'INC' }))).toContain('GATEWAY_NOT_COVERED');
    expect(blockersOf(lowFee, tickets({ ticketFeeMode: 'ADD' }))).toContain('GATEWAY_NOT_COVERED');
  });

  it('un margen de 0 tampoco se publica (Regla 02 §6: margen positivo)', () => {
    // 1 € encima con 0,12 € de gestión, que sin IVA son 0,10 € (cuota 2 cts): el cobro de 1,12 € cuesta 0,01 + 0,09 = 0,10 €.
    const zero = context({ ticketFee: { fixedCents: 12, pctBps: 0 } });
    const draft = tickets({ ticketFeeMode: 'ADD' });
    expect(computeStudioBoard(zero, draft)).toMatchObject({ marginPerTicketCents: 0, isGatewayCovered: false });
    expect(blockersOf(zero, draft)).toContain('GATEWAY_NOT_COVERED');
    // 0,13 € son 0,11 € sin IVA: un céntimo por encima de la pasarela, ya se publica.
    expect(blockersOf(context({ ticketFee: { fixedCents: 13, pctBps: 0 } }), draft)).not.toContain('GATEWAY_NOT_COVERED');
    // La de antes, 0,10 € (0,08 € sin IVA), ya no cubre el cobro de 1,10 €: pierde 2 cts y no se publica.
    expect(computeStudioBoard(context({ ticketFee: { fixedCents: 10, pctBps: 0 } }), draft)).toMatchObject({ marginPerTicketCents: -2, isGatewayCovered: false });
  });

  it('una entrada cuya gestión se come el precio sigue diciendo eso, no el margen', () => {
    const blockers = blockersOf(context(), tickets({ ticketPriceCents: 40, ticketFeeMode: 'INC' }));
    expect(blockers).toContain('TICKET_FEE_EXCEEDS_PRICE');
    expect(blockers).not.toContain('GATEWAY_NOT_COVERED');
  });

  it('vales: se mide con el modo real de la venta, en toda compra posible, y no se publican si alguna pierde', () => {
    expect(blockersOf(context(), vouchers({ ticketFeeMode: 'INC' }))).toEqual([]);
    expect(blockersOf(context(), vouchers({ ticketFeeMode: 'ADD' }))).toEqual([]);
    expect(blockersOf(lowFee, vouchers({ ticketFeeMode: 'INC' }))).toContain('GATEWAY_NOT_COVERED');
    expect(blockersOf(lowFee, vouchers({ ticketFeeMode: 'ADD' }))).toContain('GATEWAY_NOT_COVERED');
    // El peor margen es el de alguna compra concreta, recalculado a mano: la gestión sin su IVA (cuota = redondeo de gestión × 21 / 121) menos la pasarela.
    const draft = vouchers({ ticketPriceCents: 300, ticketFeeMode: 'INC' });
    const expected = Math.min(
      ...Array.from({ length: 50 }, (_, index) => {
        const charge = voucherCharge({ priceCents: 300, quantity: index + 1, feeMode: 'INC', fee: { fixedCents: 45, pctBps: 200 } });
        const feeBaseCents = charge.serviceFeeCents - Math.round((charge.serviceFeeCents * 21) / 121);
        return feeBaseCents - (Math.round((charge.totalChargedCents * 100) / 10_000) + 9);
      })
    );
    // 1 vale de 3 € con la gestión dentro: 45 + 6 = 51 = 42 de base (cuota 9), y el cobro de 3 € cuesta 3 + 9 = 12: +30, el peor de las 50 compras.
    expect(expected).toBe(30);
    expect(worstVoucherMarginCents(context(), draft)).toBe(expected);
    expect(computeVoucherBoard(context(), draft).worstMarginCents).toBe(expected);
    // Sin precio no hay compra que medir.
    expect(worstVoucherMarginCents(context(), vouchers({ ticketPriceCents: 0 }))).toBeNull();
  });

  it('decisión 147: pasar la gestión encima del precio nunca arregla un margen negativo (si la gestión no se come el precio, el margen encima es igual o peor)', () => {
    let checked = 0;
    for (const fixedCents of [0, 3, 5, 9, 10, 20, 45]) {
      for (const pctBps of [0, 50, 100, 200, 500]) {
        for (const ticketPriceCents of [10, 50, 100, 101, 250, 999, 5000, 25_000]) {
          const base = { ticketPriceCents, ticketMax: 1, digitalFeeConfig: { fixedCents, pctBps }, gatewayConfig: { pctBps: 100, fixedCents: 9 }, maintFeeCents: 0 };
          const inc = calculateStudioTicketingTCO({ ...base, feeMode: 'INC' });
          if (ticketPriceCents <= inc.digitalFeeUnitCents) continue; // Ya lo bloquea `TICKET_FEE_EXCEEDS_PRICE`.
          const add = calculateStudioTicketingTCO({ ...base, feeMode: 'ADD' });
          expect(add.netKorumMarginPerTicketCents, `${fixedCents}+${pctBps} · ${ticketPriceCents}`).toBeLessThanOrEqual(inc.netKorumMarginPerTicketCents);
          checked += 1;
        }
      }
    }
    expect(checked).toBeGreaterThan(200);
  });

  it('la ficha 360º detecta la tarifa de una entidad que no cubre PAYCOMET, con el peor importe de prueba', () => {
    expect(digitalFeeShortfall('TICKET', { fixedCents: 45, pctBps: 200 }, { pctBps: 100, fixedCents: 9 })).toBeNull();
    expect(digitalFeeShortfall('VOUCHER', { fixedCents: 45, pctBps: 200 }, { pctBps: 100, fixedCents: 9 })).toBeNull();
    // 0,05 € por entrada, que sin IVA son 0,04 € (cuota 1 ct): una de 50 € cuesta 0,50 + 0,09 = 0,59 € de cobro y se pierden 0,55 €.
    expect(digitalFeeShortfall('TICKET', { fixedCents: 5, pctBps: 0 }, { pctBps: 100, fixedCents: 9 })).toEqual({ amountCents: 5000, feeCents: 5, feeBaseCents: 4, gatewayCostCents: 59, lossCents: 55 });
    // Vales: la compra de 5.000 € cobra 5.000,05 €, que cuestan 50,00 + 0,09 €; con 4 cts de base se pierden 50,05 €.
    expect(digitalFeeShortfall('VOUCHER', { fixedCents: 5, pctBps: 0 }, { pctBps: 100, fixedCents: 9 })).toEqual({ amountCents: 500_000, feeCents: 5, feeBaseCents: 4, gatewayCostCents: 5_009, lossCents: 5_005 });
  });
});
