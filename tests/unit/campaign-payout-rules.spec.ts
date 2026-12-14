import { describe, expect, it } from 'vitest';
import { NO_DEBT_COLLECTION } from '@/core/finance/entity-debt-rules';
import { NO_DEBT, payoutFigures, payoutFiguresMatch, payoutRequestAgainReason, payoutWindow, requestCampaignPayoutSchema, takenWholeBy } from '@/core/payouts/campaign-payout-rules';

/** Campaña con presupuesto sin nada recaudado de más (Sprint 5.17b): los campos de la reserva adicional, a cero. */
const NO_SURPLUS_INPUT = { format: 'BUDGET' as 'BUDGET' | 'TICKETING', goalCents: 0, bracketRateAppliedBps: 0, overGoalCents: 0, overGoalGatewayCents: 0, gatewayVatOnTop: false, selfBoostCents: 0, entityChargeCents: 0, debt: NO_DEBT };

/**
 * Sprint 4.4a · reglas puras de la liquidación de una campaña: cifras al céntimo y petición estricta. Desde el Sprint 5.19 (decisiones 36 y 149) la petición ya
 * no lleva destino (solo la cuenta de la entidad) ni datos de un proveedor, el justificante es opcional y lleva la casilla del destino del dinero.
 */

const DAY = 86_400_000;

describe('cifras de la liquidación al céntimo', () => {
  it('neto = recaudado − (tramo + mantenimiento) − pasarela de la meta; si KORUM absorbe la pasarela, no se descuenta', () => {
    const base = { ...NO_SURPLUS_INPUT, raisedCents: 583_300, goalCents: 583_300, bracketFeeCents: 14_440, maintFeeCents: 0, gatewayFeeCents: 7_860, absorbsGatewayCostByKorum: false };
    const none = { surplusCents: 0, surplusFeeCents: 0, surplusGatewayCents: 0, surplusNetCents: 0 };
    const noCharge = { totalCents: 0, deductedCents: 0, debtCents: 0 };
    expect(payoutFigures(base)).toEqual({ netPaidCents: 561_000, korumFeeSettledCents: 14_440, selfBoostCents: 0, gatewayInGoalCents: 7_860, surplus: none, entityCharge: noCharge, debt: NO_DEBT_COLLECTION });
    expect(payoutFigures({ ...base, absorbsGatewayCostByKorum: true })).toEqual({ netPaidCents: 568_860, korumFeeSettledCents: 14_440, selfBoostCents: 0, gatewayInGoalCents: 0, surplus: none, entityCharge: noCharge, debt: NO_DEBT_COLLECTION });
  });

  it('desde el Sprint 5.17b lo recaudado de más lleva la comisión de la campaña y la pasarela de esos pagos (decisiones 68 y 128)', () => {
    // QA-PAY18 con el ejemplo del promotor: meta de 3.000 € al 5 % que acaba con 3.500 € en 20 donaciones de 25 €, cada una con 0,34 € de pasarela.
    const campaign = { ...NO_SURPLUS_INPUT, raisedCents: 350_000, goalCents: 300_000, bracketFeeCents: 10_000, maintFeeCents: 0, gatewayFeeCents: 3_000, absorbsGatewayCostByKorum: false, bracketRateAppliedBps: 500, overGoalCents: 50_000, overGoalGatewayCents: 680 };
    const figures = payoutFigures(campaign);
    expect(figures.surplus).toEqual({ surplusCents: 50_000, surplusFeeCents: 2_500, surplusGatewayCents: 680, surplusNetCents: 46_820 });
    expect(figures.korumFeeSettledCents).toBe(12_500);
    expect(figures.netPaidCents).toBe(350_000 - 10_000 - 3_000 - 2_500 - 680);
    // Si KORUM asume la pasarela de la campaña, también la de su reserva adicional; la comisión sigue.
    expect(payoutFigures({ ...campaign, absorbsGatewayCostByKorum: true }).surplus).toEqual({ surplusCents: 50_000, surplusFeeCents: 2_500, surplusGatewayCents: 0, surplusNetCents: 47_500 });
    // Una categoría exenta (0 %) no paga comisión por lo de más; la pasarela, sí.
    expect(payoutFigures({ ...campaign, bracketRateAppliedBps: 0 }).surplus.surplusFeeCents).toBe(0);
    // Un evento con entradas no tiene reserva adicional.
    expect(payoutFigures({ ...campaign, format: 'TICKETING' }).surplus.surplusCents).toBe(0);
  });

  it('1.000 casos aleatorios: neto + comisión + pasarela suman exactamente lo recaudado', () => {
    let seed = 44;
    const next = (max: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % max;
    };
    for (let i = 0; i < 1_000; i += 1) {
      const raisedCents = 100_000 + next(5_000_000);
      const overGoalCents = next(200_000);
      const input = {
        ...NO_SURPLUS_INPUT,
        raisedCents,
        goalCents: Math.max(1, raisedCents - next(300_000)),
        bracketFeeCents: next(50_000),
        maintFeeCents: next(5_000),
        gatewayFeeCents: next(30_000),
        absorbsGatewayCostByKorum: next(2) === 1,
        bracketRateAppliedBps: next(600),
        overGoalCents,
        overGoalGatewayCents: Math.min(overGoalCents, next(5_000))
      };
      const figures = payoutFigures(input);
      expect(figures.netPaidCents + figures.korumFeeSettledCents + figures.gatewayInGoalCents + figures.surplus.surplusGatewayCents).toBe(input.raisedCents);
      expect(figures.surplus.surplusNetCents).toBeGreaterThanOrEqual(0);
      expect(figures.surplus.surplusFeeCents + figures.surplus.surplusGatewayCents + figures.surplus.surplusNetCents).toBe(figures.surplus.surplusCents);
      expect(Number.isSafeInteger(figures.netPaidCents)).toBe(true);
    }
  });

  it('un cobro o un contracargo posterior descuadran lo pedido', () => {
    const initiative = { ...NO_SURPLUS_INPUT, raisedCents: 3_000, goalCents: 3_000, bracketFeeCents: 200, maintFeeCents: 0, gatewayFeeCents: 100, absorbsGatewayCostByKorum: false };
    expect(payoutFiguresMatch({ netPaidCents: 2_700, korumFeeSettledCents: 200, debtCollectedCents: 0 }, initiative)).toBe(true);
    expect(payoutFiguresMatch({ netPaidCents: 2_700, korumFeeSettledCents: 200, debtCollectedCents: 0 }, { ...initiative, raisedCents: 3_500 })).toBe(false);
    expect(payoutFiguresMatch({ netPaidCents: 2_700, korumFeeSettledCents: 200, debtCollectedCents: 0 }, { ...initiative, raisedCents: 2_000 })).toBe(false);
  });

  it('la ventana de 90 días se cuenta desde el primer cobro y no baja de 0', () => {
    const first = new Date('2026-09-01T10:00:00Z');
    expect(payoutWindow(first, new Date(first.getTime() + 75 * DAY + 3_600_000))).toEqual({ deadline: new Date(first.getTime() + 90 * DAY), daysLeft: 14 });
    expect(payoutWindow(first, new Date(first.getTime() + 120 * DAY))?.daysLeft).toBe(0);
    expect(payoutWindow(null, first)).toBeNull();
  });
});

describe('petición de la liquidación (QA-PAY14)', () => {
  it('es estricta: la campaña, el justificante opcional y la casilla del destino; sin campos de más', () => {
    expect(requestCampaignPayoutSchema.safeParse({ initiativeId: 3, invoiceFileId: null, purposeConfirmed: true }).success).toBe(true);
    expect(requestCampaignPayoutSchema.safeParse({ initiativeId: 3, invoiceFileId: 'cm3abcdefghijklmnopqrstuv', purposeConfirmed: true }).success).toBe(true);
    expect(requestCampaignPayoutSchema.safeParse({ initiativeId: 3, invoiceFileId: null, purposeConfirmed: true, netPaidCents: 1 }).success).toBe(false);
    expect(requestCampaignPayoutSchema.safeParse({ initiativeId: 0, invoiceFileId: null, purposeConfirmed: true }).success).toBe(false);
    // La casilla tiene que llegar, marcada o no: que esté marcada lo exige el servicio, con su propio motivo (`PURPOSE_NOT_CONFIRMED`).
    expect(requestCampaignPayoutSchema.safeParse({ initiativeId: 3, invoiceFileId: null }).success).toBe(false);
    expect(requestCampaignPayoutSchema.safeParse({ initiativeId: 3, invoiceFileId: null, purposeConfirmed: 'yes' }).success).toBe(false);
  });

  it('ya no admite un destino ni los datos de un proveedor: el dinero va solo a la cuenta de la entidad (decisión 36)', () => {
    expect(requestCampaignPayoutSchema.safeParse({ destination: 'ORGANIZATION', initiativeId: 3, invoiceFileId: null, purposeConfirmed: true }).success).toBe(false);
    expect(
      requestCampaignPayoutSchema.safeParse({ destination: 'PROVIDER', initiativeId: 3, invoiceFileId: 'cm3abcdefghijklmnopqrstuv', purposeConfirmed: true, providerName: 'Toldos del Sur', providerTaxId: 'B12345674', iban: 'ES9121000418450200051332' })
        .success
    ).toBe(false);
  });
});

describe('qué liquidación se puede firmar y aprobar tal como está (QA-PAY14)', () => {
  it('solo la que va a la cuenta de la entidad y lleva la confirmación del destino; las demás se piden de nuevo, y primero se dice lo del destino', () => {
    const confirmed = new Date('2026-11-30T10:00:00.000Z');
    expect(payoutRequestAgainReason({ destinationType: 'ORGANIZATION', purposeConfirmedAt: confirmed, voidedByReopenAt: null })).toBeNull();
    expect(payoutRequestAgainReason({ destinationType: 'ORGANIZATION', purposeConfirmedAt: null, voidedByReopenAt: null })).toBe('PURPOSE_NOT_CONFIRMED');
    expect(payoutRequestAgainReason({ destinationType: 'PROVIDER', purposeConfirmedAt: confirmed, voidedByReopenAt: null })).toBe('PROVIDER_UNAVAILABLE');
    expect(payoutRequestAgainReason({ destinationType: 'PROVIDER', purposeConfirmedAt: null, voidedByReopenAt: null })).toBe('PROVIDER_UNAVAILABLE');
    // Anulada porque la campaña volvió a recaudar (N114): se dice eso, y no lo del destino.
    expect(payoutRequestAgainReason({ destinationType: 'ORGANIZATION', purposeConfirmedAt: null, voidedByReopenAt: confirmed })).toBe('CAMPAIGN_REOPENED');
  });
});

describe('cuándo el cargo o la deuda se llevan toda la liquidación (decisiones 184 y 191)', () => {
  const figures = (netPaidCents: number, debtCents: number, chargeCents: number) => ({
    netPaidCents,
    debt: { ...NO_DEBT_COLLECTION, collectedCents: debtCents },
    entityCharge: { totalCents: chargeCents, deductedCents: chargeCents, debtCents: 0 }
  });

  it('a la entidad le queda algo: no se cierra sola, haya cargo o deuda', () => {
    expect(takenWholeBy(figures(1, 500, 300))).toBeNull();
  });

  it('se lo lleva la deuda (también si además hay cargo)', () => {
    expect(takenWholeBy(figures(0, 500, 0))).toBe('DEBT');
    expect(takenWholeBy(figures(0, 500, 300))).toBe('DEBT');
  });

  it('se lo lleva solo el cargo de la venta', () => {
    expect(takenWholeBy(figures(0, 0, 300))).toBe('CHARGE');
  });

  it('sin cargo ni deuda, un neto de 0 no es un cierre de la plataforma', () => {
    expect(takenWholeBy(figures(0, 0, 0))).toBeNull();
  });
});
