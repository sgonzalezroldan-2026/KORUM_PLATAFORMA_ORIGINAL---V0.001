import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { confirmedAfterClose, effectiveCloseAt, PAYMENTS_CLOSE_MINUTES_BEFORE, paymentsCloseAt, paymentsCloseAtFor, paymentsOpen } from '@/core/checkout/payment-cutoff';
import { matchingBonusCents, overGoalGatewayCents, overGoalPortionCents, surplusFigures, type SurplusInput } from '@/core/finance/over-goal';
import { canPay } from '@/components/portal/initiative-card';
import { publicSurplus, toCardData, type InitiativeRow } from '@/core/public/view-model';

vi.mock('@/i18n/navigation', () => ({
  Link: ({ href, children, ...rest }: { href: string; children: ReactNode }) => <a href={href} {...rest}>{children}</a>
}));

/**
 * Sprint 5.17b · campañas que superan la meta (decisiones 68, 79, 128 y 129). Reglas puras: el cierre de los pagos 20 minutos antes, la parte de cada donación que
 * pasa de la meta con su pasarela, la bolsa Matching 2x que deja de duplicar en la meta, la reserva adicional del proyecto con su comisión y su pasarela, y lo que
 * ven la tarjeta y la ficha.
 */

const MINUTE = 60_000;
const close = new Date('2026-12-15T19:00:00.000Z'); // 20:00 en España

describe('QA-PAY21 · los pagos se cierran 20 minutos antes del cierre', () => {
  it('el plazo es un valor único de 20 minutos', () => {
    expect(PAYMENTS_CLOSE_MINUTES_BEFORE).toBe(20);
    expect(paymentsCloseAt(close).toISOString()).toBe('2026-12-15T18:40:00.000Z');
    expect(paymentsCloseAtFor(new Date('2026-12-15T18:40:00.000Z')).toISOString()).toBe(close.toISOString());
  });

  it('quien abre el pago 21 minutos antes paga; quien lo abre 19 minutos antes, o justo a los 20, ya no', () => {
    expect(paymentsOpen(close, new Date(close.getTime() - 21 * MINUTE))).toBe(true);
    expect(paymentsOpen(close, new Date(close.getTime() - 20 * MINUTE))).toBe(false);
    expect(paymentsOpen(close, new Date(close.getTime() - 19 * MINUTE))).toBe(false);
    expect(paymentsOpen(close, close)).toBe(false);
  });

  it('un cobro que el banco confirma con la iniciativa ya cerrada se devuelve; uno confirmado antes, aunque el aviso llegue tarde, no', () => {
    expect(confirmedAfterClose({ closesAt: close }, new Date(close.getTime() - 1))).toBe(false);
    expect(confirmedAfterClose({ closesAt: close }, close)).toBe(true);
    expect(confirmedAfterClose({ closesAt: close }, new Date(close.getTime() + MINUTE))).toBe(true);
  });

  it('una campaña cerrada antes de tiempo por la entidad se cierra en ese instante, sin los 20 minutos', () => {
    const early = new Date('2026-12-01T10:00:00.000Z');
    expect(effectiveCloseAt({ closesAt: close, closedEarlyAt: early })).toEqual(early);
    expect(effectiveCloseAt({ closesAt: close, closedEarlyAt: null })).toEqual(close);
    // Un cierre anticipado posterior a la fecha (no ocurre, pero si ocurriera) no la alarga.
    expect(effectiveCloseAt({ closesAt: close, closedEarlyAt: new Date(close.getTime() + MINUTE) })).toEqual(close);
    expect(confirmedAfterClose({ closesAt: close, closedEarlyAt: early }, new Date(early.getTime() + 1))).toBe(true);
    expect(confirmedAfterClose({ closesAt: close, closedEarlyAt: early }, new Date(early.getTime() - 1))).toBe(false);
  });
});

describe('QA-PAY18 · lo que pasa de la meta y su pasarela', () => {
  it('la donación que cruza la meta solo cuenta lo que la pasa; las siguientes, enteras', () => {
    expect(overGoalPortionCents({ raisedAfterCents: 299_000, amountCents: 2_500, goalCents: 300_000 })).toBe(0);
    expect(overGoalPortionCents({ raisedAfterCents: 300_000, amountCents: 2_500, goalCents: 300_000 })).toBe(0);
    expect(overGoalPortionCents({ raisedAfterCents: 301_000, amountCents: 2_500, goalCents: 300_000 })).toBe(1_000);
    expect(overGoalPortionCents({ raisedAfterCents: 305_000, amountCents: 2_500, goalCents: 300_000 })).toBe(2_500);
    expect(overGoalPortionCents({ raisedAfterCents: 10_000, amountCents: 2_500, goalCents: 0 })).toBe(0);
  });

  it('la pasarela de esa parte es la real del cobro, en proporción; la de la aportación voluntaria a KORUM no se carga a la entidad', () => {
    // 25 € enteros por encima de la meta: 1 % + 0,09 € = 0,34 €.
    expect(overGoalGatewayCents({ gatewayFeeCents: 34, overGoalCents: 2_500, totalChargedCents: 2_500 })).toBe(34);
    // Con 1,80 € de aportación voluntaria el cobro es de 26,80 € (0,36 € de pasarela): a la donación le tocan 0,34 €.
    expect(overGoalGatewayCents({ gatewayFeeCents: 36, overGoalCents: 2_500, totalChargedCents: 2_680 })).toBe(34);
    // La donación que cruza: 10 € de 25 € por encima.
    expect(overGoalGatewayCents({ gatewayFeeCents: 34, overGoalCents: 1_000, totalChargedCents: 2_500 })).toBe(14);
    expect(overGoalGatewayCents({ gatewayFeeCents: 34, overGoalCents: 0, totalChargedCents: 2_500 })).toBe(0);
    // Nunca más que la propia parte.
    expect(overGoalGatewayCents({ gatewayFeeCents: 50, overGoalCents: 3, totalChargedCents: 3 })).toBe(3);
  });

  it('la bolsa Matching 2x deja de duplicar al llegar a la meta: solo completa lo que falta', () => {
    expect(matchingBonusCents({ amountCents: 2_000, poolRemainingCents: 50_000, raisedAfterCents: 200_000, goalCents: 300_000 })).toBe(2_000);
    expect(matchingBonusCents({ amountCents: 6_000, poolRemainingCents: 50_000, raisedAfterCents: 296_000, goalCents: 300_000 })).toBe(4_000);
    expect(matchingBonusCents({ amountCents: 2_000, poolRemainingCents: 50_000, raisedAfterCents: 300_000, goalCents: 300_000 })).toBe(0);
    expect(matchingBonusCents({ amountCents: 2_000, poolRemainingCents: 500, raisedAfterCents: 100_000, goalCents: 300_000 })).toBe(500);
  });
});

describe('QA-PAY18 · la reserva adicional del proyecto (decisión 128)', () => {
  const base: SurplusInput = { format: 'BUDGET', raisedCents: 350_000, goalCents: 300_000, overGoalCents: 50_000, overGoalGatewayCents: 680, bracketRateAppliedBps: 500, absorbsGatewayCostByKorum: false, gatewayVatOnTop: false, gatewayFeeCents: 5_200 };

  it('el ejemplo del promotor: 500 € de más al 5 % en 20 aportaciones de 25 € → la entidad recibe 468,20 €', () => {
    expect(surplusFigures(base)).toEqual({ surplusCents: 50_000, surplusFeeCents: 2_500, surplusGatewayCents: 680, surplusNetCents: 46_820 });
  });

  it('el dinero de un comercio por encima de la meta paga la comisión, pero no la pasarela (la cubre su gestión)', () => {
    expect(surplusFigures({ ...base, raisedCents: 360_000 })).toEqual({ surplusCents: 60_000, surplusFeeCents: 3_000, surplusGatewayCents: 680, surplusNetCents: 56_320 });
  });

  it('si un contracargo baja lo recaudado, la pasarela se reparte en proporción a lo que queda por encima de la meta', () => {
    expect(surplusFigures({ ...base, raisedCents: 325_000 })).toEqual({ surplusCents: 25_000, surplusFeeCents: 1_250, surplusGatewayCents: 340, surplusNetCents: 23_410 });
    expect(surplusFigures({ ...base, raisedCents: 290_000 }).surplusCents).toBe(0);
  });

  it('sin nada de más, en taquilla o con meta 0, no hay reserva adicional', () => {
    const none = { surplusCents: 0, surplusFeeCents: 0, surplusGatewayCents: 0, surplusNetCents: 0 };
    expect(surplusFigures({ ...base, raisedCents: 300_000 })).toEqual(none);
    expect(surplusFigures({ ...base, format: 'TICKETING' })).toEqual(none);
    expect(surplusFigures({ ...base, goalCents: 0 })).toEqual(none);
  });

  it('2.000 casos al azar: comisión + pasarela + neto = reserva, nada negativo y nunca más pasarela que la real', () => {
    let seed = 517;
    const next = (max: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % max;
    };
    for (let i = 0; i < 2_000; i += 1) {
      const overGoalCents = next(300_000);
      const input: SurplusInput = {
        format: 'BUDGET',
        goalCents: 1 + next(2_000_000),
        raisedCents: 0,
        overGoalCents,
        overGoalGatewayCents: Math.min(overGoalCents, next(10_000)),
        bracketRateAppliedBps: next(10_001),
        absorbsGatewayCostByKorum: next(4) === 0,
        gatewayVatOnTop: false,
        gatewayFeeCents: next(100_000)
      };
      input.raisedCents = input.goalCents + next(400_000);
      const figures = surplusFigures(input);
      expect(figures.surplusFeeCents + figures.surplusGatewayCents + figures.surplusNetCents).toBe(figures.surplusCents);
      expect(figures.surplusNetCents).toBeGreaterThanOrEqual(0);
      expect(figures.surplusGatewayCents).toBeLessThanOrEqual(input.overGoalGatewayCents);
      expect(Number.isSafeInteger(figures.surplusNetCents)).toBe(true);
    }
  });
});

const row = (overrides: Partial<InitiativeRow> = {}): InitiativeRow => ({
  id: 1,
  status: 'FUNDRAISING',
  // Sin tarifa guardada: la ficha usa la de la entidad (Sprint 5.18).
  digitalFeeFixedCents: null,
  digitalFeeBps: null,
  walletEscrowId: 'WLT-ESC-101',
  format: 'BUDGET',
  title: 'Toldos para el patio',
  category: 'Infraestructura y Confort',
  stage: 'Primaria',
  description: '',
  closesAt: close,
  raisedCents: 350_000,
  goalCents: 300_000,
  totalContributions: 120,
  showPublicBreakdown: true,
  matchingPoolRemainingCents: 20_000,
  selfBoostCents: 0,
  matchingSponsorName: 'Ferretería Sol',
  ticketSubtype: null,
  ticketPriceCents: null,
  ticketMax: null,
  ticketsSold: 0,
  ticketsHeld: 0,
  ticketFeeMode: null,
  ticketVenue: null,
  plaqueEnabled: true,
  rewardEnabled: false,
  rewardText: null,
  targetFamiliesPerCourse: 35,
  costMatCents: 250_000,
  costInstCents: 20_000,
  contingencyBps: 500,
  bracketFeeCents: 10_000,
  maintFeeCents: 0,
  quotaReservedAt: new Date('2026-11-01T10:00:00.000Z'),
  courses: [],
  bracketRateAppliedBps: 500,
  absorbsGatewayCostByKorum: false,
  gatewayVatOnTop: false,
  overGoalCents: 50_000,
  overGoalGatewayCents: 680,
  ...overrides
});

describe('QA-PAY18 · la tarjeta y la ficha de una campaña que superó su meta', () => {
  const now = new Date('2026-12-01T10:00:00.000Z');

  it('sigue «Recaudando» con «¡Meta superada!», se puede aportar y ya no anuncia la bolsa Matching 2x', () => {
    const card = toCardData(row(), now);
    expect(card).toMatchObject({ achieved: true, surpassed: true, closed: false, matching: false, pct: 100, closesAtIso: close.toISOString() });
    expect(canPay(card)).toBe(true);
  });

  it('a 19 minutos del cierre ya no se puede pagar desde la tarjeta', () => {
    const card = toCardData(row(), new Date(close.getTime() - 19 * MINUTE));
    expect(card.closed).toBe(true);
    expect(canPay(card)).toBe(false);
  });

  it('cerrada (liquidable) ya no es «superada» ni admite pagos', () => {
    const card = toCardData(row({ status: 'GOAL_REACHED' }), now);
    expect(card).toMatchObject({ achieved: true, surpassed: false, closed: true });
    expect(canPay(card)).toBe(false);
  });

  it('un evento agotado no es una meta superada', () => {
    const card = toCardData(row({ format: 'TICKETING', ticketSubtype: 'EVENT', ticketMax: 100, ticketsSold: 100, ticketPriceCents: 500, ticketFeeMode: 'ADD' }), now);
    expect(card.surpassed).toBe(false);
    expect(canPay(card)).toBe(false);
  });

  it('el sello «0 % de comisión» deja de salir cuando lo recaudado de más paga el porcentaje de la campaña (auditoría financiera del 5.17b, H6)', () => {
    const exempt = { bracketFeeCents: 0, maintFeeCents: 0, bracketRateAppliedBps: 400 };
    expect(toCardData(row({ ...exempt, raisedCents: 300_000 }), now).zeroCommission).toBe(true);
    expect(toCardData(row({ ...exempt, raisedCents: 350_000 }), now).zeroCommission).toBe(false);
    expect(toCardData(row({ ...exempt, bracketRateAppliedBps: 0, raisedCents: 350_000 }), now).zeroCommission).toBe(true);
  });

  it('la quinta línea del desglose: la reserva adicional en bruto y lo que lleva de comisión y pasarela (decisión 129)', () => {
    expect(publicSurplus(row())).toEqual({ surplusCents: 50_000, costsCents: 3_180, gatewayCovered: false });
    expect(publicSurplus(row({ raisedCents: 300_000 }))).toBeNull();
    // KORUM cubre la pasarela (decisión 174): la reserva solo paga la comisión y la ficha dice que la pasarela la paga KORUM.
    expect(publicSurplus(row({ absorbsGatewayCostByKorum: true }))).toEqual({ surplusCents: 50_000, costsCents: 2_500, gatewayCovered: true });
  });
});
