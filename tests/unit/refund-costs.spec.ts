import { describe, expect, it } from 'vitest';
import {
  ENTITY_CAUSED_REFUND_CAUSES,
  entityRiskBreaches,
  forgivenWholeRefundGateway,
  reachesThreshold,
  REFUND_FEE_MAX_CENTS,
  refundFeeKey,
  refundFeeLines,
  refundFeeSchema,
  riskThresholdsSchema,
  summarizeRefundCosts,
  type RefundCostFacts
} from '@/core/finance/refund-costs';

const DEFAULTS = { chargebackAlertBps: 100, chargebackAlertMin: 2, refundAlertBps: 1_000, refundAlertMin: 5 };

describe('QA-PAY25 · coste por devolución de PAYCOMET (decisión 175)', () => {
  it('es un gasto de KORUM que sale de su saldo en PAYCOMET y cuadra', () => {
    const lines = refundFeeLines('org_1', 35);
    expect(lines).toEqual([
      { account: 'REFUND_FEES_EXPENSE', direction: 'DEBIT', amountCents: 35, organizationId: 'org_1' },
      { account: 'PSP_CLEARING', direction: 'CREDIT', amountCents: 35, organizationId: 'org_1' }
    ]);
  });

  it('la devolución entera y la parcial de un mismo cobro tienen claves distintas', () => {
    expect(refundFeeKey(7, false)).toBe('payment:refund-fee:7');
    expect(refundFeeKey(7, true)).toBe('payment:refund-fee:partial:7');
  });

  it('el campo admite de 0 € a 1.000 € en céntimos enteros', () => {
    expect(refundFeeSchema.safeParse(0).success).toBe(true);
    expect(refundFeeSchema.safeParse(REFUND_FEE_MAX_CENTS).success).toBe(true);
    for (const wrong of [-1, REFUND_FEE_MAX_CENTS + 1, 1.5, Number.NaN, '35']) expect(refundFeeSchema.safeParse(wrong).success).toBe(false);
  });
});

describe('QA-PAY26 · aviso de riesgo por entidad (decisiones 176 y 177)', () => {
  it('contracargos: 1 % de los cobros y al menos 2', () => {
    // 2 de 200 = 1 %: salta. 1 de 50 = 2 %, pero no llega al mínimo.
    expect(reachesThreshold(2, 200, 100, 2)).toBe(true);
    expect(reachesThreshold(1, 50, 100, 2)).toBe(false);
    // 2 de 201 se queda justo por debajo del 1 %: sin redondear hacia arriba.
    expect(reachesThreshold(2, 201, 100, 2)).toBe(false);
  });

  it('sin cobros en la ventana no hay aviso', () => {
    expect(reachesThreshold(3, 0, 100, 2)).toBe(false);
  });

  it('cada tipo salta por separado y dice sus cifras', () => {
    const breaches = entityRiskBreaches({ charges: 40, chargebacks: 1, refunds: 5 }, DEFAULTS);
    expect(breaches).toEqual([{ kind: 'REFUNDS', count: 5, charges: 40, rateBps: 1_250, thresholdBps: 1_000, minimum: 5 }]);
    expect(entityRiskBreaches({ charges: 40, chargebacks: 2, refunds: 4 }, DEFAULTS).map((breach) => breach.kind)).toEqual(['CHARGEBACKS']);
    expect(entityRiskBreaches({ charges: 40, chargebacks: 0, refunds: 0 }, DEFAULTS)).toEqual([]);
  });

  it('el porcentaje que se enseña se redondea hacia abajo', () => {
    const [breach] = entityRiskBreaches({ charges: 3, chargebacks: 2, refunds: 0 }, DEFAULTS);
    expect(breach?.rateBps).toBe(6_666);
  });

  it('nunca cuentan las devoluciones de una campaña que no se consigue ni las que decide KORUM', () => {
    for (const cause of ['CAMPAIGN_FAILED', 'RESIZE_VOTE', 'LATE_CHARGE', 'PAYMENT_PROVIDER', 'KORUM_SUSPENSION', 'SPONSOR_DUPLICATE'] as const) expect(ENTITY_CAUSED_REFUND_CAUSES).not.toContain(cause);
    expect([...ENTITY_CAUSED_REFUND_CAUSES].sort()).toEqual(['EVENT_CANCELLED', 'EVENT_RESCHEDULED', 'SPONSOR_REJECTED', 'VOUCHER_SALE_CANCELLED', 'VOUCHER_WITHDRAWAL']);
  });

  it('los umbrales del motor de reglas: porcentaje de 0,01 % a 100 % y mínimo de 1 a 1.000', () => {
    expect(riskThresholdsSchema.safeParse(DEFAULTS).success).toBe(true);
    for (const wrong of [{ ...DEFAULTS, chargebackAlertBps: 0 }, { ...DEFAULTS, refundAlertBps: 10_001 }, { ...DEFAULTS, refundAlertMin: 0 }, { ...DEFAULTS, chargebackAlertMin: 1_001 }, { ...DEFAULTS, extra: 1 }]) {
      expect(riskThresholdsSchema.safeParse(wrong).success).toBe(false);
    }
  });
});

const facts = (overrides: Partial<RefundCostFacts> = {}): RefundCostFacts => ({
  refundedGatewayCents: 0,
  refundLossesCents: 0,
  refundFeesCents: 0,
  recoveredFromEntitiesCents: 0,
  chargebackLossesCents: 0,
  chargebackFeesCents: 0,
  failedCampaigns: 0,
  failedCampaignsCostCents: 0,
  achievedCommissionCents: 0,
  ...overrides
});

describe('QA-FIN11 · coste de devoluciones y contracargos (decisión 72)', () => {
  it('suma lo de devolver y lo de los contracargos, y lo compara con la comisión', () => {
    const summary = summarizeRefundCosts(facts({ refundedGatewayCents: 1_200, refundFeesCents: 300, chargebackLossesCents: 2_680, chargebackFeesCents: 1_500, achievedCommissionCents: 10_000 }));
    expect(summary.refundsCostCents).toBe(1_500);
    expect(summary.chargebacksCostCents).toBe(4_180);
    expect(summary.totalCostCents).toBe(5_680);
    expect(summary.uncoveredCents).toBe(0);
  });

  it('lo que KORUM pone al devolver PAYCOMET un cobro ya liquidado cuenta como devolución, no como contracargo', () => {
    const summary = summarizeRefundCosts(facts({ refundedGatewayCents: 200, refundLossesCents: 10_000, chargebackLossesCents: 2_500 }));
    expect(summary.refundsCostCents).toBe(10_200);
    expect(summary.chargebacksCostCents).toBe(2_500);
    expect(summary.totalCostCents).toBe(12_700);
  });

  it('lo que pagan las entidades por las devoluciones que provocan rebaja su coste, sin bajar nunca de 0 (Sprint 5.20b2)', () => {
    expect(summarizeRefundCosts(facts({ refundedGatewayCents: 900, refundFeesCents: 200, recoveredFromEntitiesCents: 700 })).refundsCostCents).toBe(400);
    // La pasarela de lo no gastado de unos vales se recupera y no estaba en `refundedGatewayCents`: el coste se queda en 0.
    const summary = summarizeRefundCosts(facts({ refundedGatewayCents: 100, recoveredFromEntitiesCents: 160, chargebackFeesCents: 50 }));
    expect(summary.refundsCostCents).toBe(0);
    expect(summary.totalCostCents).toBe(50);
  });

  it('si la comisión no lo cubre, dice cuánto falta', () => {
    expect(summarizeRefundCosts(facts({ refundedGatewayCents: 900, achievedCommissionCents: 250 })).uncoveredCents).toBe(650);
  });

  it('la campaña fallida media: su coste entre cuántas son, al céntimo; sin ninguna, null', () => {
    expect(summarizeRefundCosts(facts()).averageFailedCampaignCents).toBeNull();
    expect(summarizeRefundCosts(facts({ failedCampaigns: 3, failedCampaignsCostCents: 1_000 })).averageFailedCampaignCents).toBe(333);
    expect(summarizeRefundCosts(facts({ failedCampaigns: 2, failedCampaignsCostCents: 1_001 })).averageFailedCampaignCents).toBe(501);
  });
});

describe('Sprint 5.20c · la pasarela que una rebaja de la deuda deshace, en el coste de devolver', () => {
  it('solo cuenta la parte de los cobros devueltos enteros, en proporción y hacia abajo; nunca más de lo recuperado de esa venta', () => {
    // Una venta de vales: su cargo cobró 3,00 € de pasarela, 2,00 € de dos compras devueltas enteras y 1,00 € de lo no gastado (devoluciones de solo una parte).
    // Rebajar 1,50 € de esa pasarela deshace 1,00 € de lo que el coste de devolver había restado como recuperado (1,50 × 2/3), no 1,50 €.
    expect(forgivenWholeRefundGateway([{ forgivenCents: 150, wholeRefundGatewayCents: 200, chargeGatewayCents: 300 }])).toBe(100);
    // Hacia abajo: 1 céntimo × 2/3 → 0.
    expect(forgivenWholeRefundGateway([{ forgivenCents: 1, wholeRefundGatewayCents: 200, chargeGatewayCents: 300 }])).toBe(0);
    // Toda la pasarela del cargo: lo recuperado entero, nunca más (ni aunque el libro diga más de lo que cobró el cargo).
    expect(forgivenWholeRefundGateway([{ forgivenCents: 300, wholeRefundGatewayCents: 200, chargeGatewayCents: 300 }])).toBe(200);
    expect(forgivenWholeRefundGateway([{ forgivenCents: 300, wholeRefundGatewayCents: 400, chargeGatewayCents: 300 }])).toBe(300);
    // Una venta sin devoluciones enteras (solo lo no gastado) no resta nada; varias ventas se suman.
    expect(forgivenWholeRefundGateway([{ forgivenCents: 90, wholeRefundGatewayCents: 0, chargeGatewayCents: 90 }])).toBe(0);
    expect(
      forgivenWholeRefundGateway([
        { forgivenCents: 150, wholeRefundGatewayCents: 200, chargeGatewayCents: 300 },
        { forgivenCents: 50, wholeRefundGatewayCents: 50, chargeGatewayCents: 50 }
      ])
    ).toBe(150);
    // Rebajada toda la pasarela del cargo, KORUM vuelve a pagar la de las dos compras devueltas enteras (2,00 €), no 3,00 €: lo recuperado queda en 0, no en −1,00 €.
    const recovered = 200 - forgivenWholeRefundGateway([{ forgivenCents: 300, wholeRefundGatewayCents: 200, chargeGatewayCents: 300 }]);
    expect(recovered).toBe(0);
    expect(summarizeRefundCosts(facts({ refundedGatewayCents: 200, recoveredFromEntitiesCents: recovered })).refundsCostCents).toBe(200);
  });
});
