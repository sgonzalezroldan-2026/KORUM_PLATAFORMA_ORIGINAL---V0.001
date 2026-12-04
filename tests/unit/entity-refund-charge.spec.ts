import { describe, expect, it } from 'vitest';
import {
  CHARGED_PARTIAL_REASONS,
  CHARGED_REFUND_CAUSES,
  chargeEstimate,
  entityChargeAmounts,
  entityChargeInvoiceLines,
  entityChargeLines,
  fixedPartOf,
  isChargedPartialRefund,
  refundGatewayCents,
  settleEntityCharge,
  type RefundForCharge
} from '@/core/finance/entity-refund-charge';

/**
 * QA-PAY19 (Sprint 5.20b2; decisiones 63, 69, 70, 179, 180, 185 y 186): lo que paga la entidad por las devoluciones que provoca, en céntimos enteros. La
 * gestión devuelta con su IVA dentro; la pasarela y el coste de devolver con su IVA encima; el fijo de PAYCOMET entero y su porcentaje en proporción en una
 * devolución de solo una parte; y el asiento y la factura con las mismas bases y cuotas.
 */

const refund = (overrides: Partial<RefundForCharge> = {}): RefundForCharge => ({
  feeGrossCents: 55,
  gatewayCents: 15,
  gatewayFixedCents: 9,
  chargedCents: 555,
  refundedCents: 555,
  refundFeeCents: 0,
  ...overrides
});

describe('QA-PAY19 · qué devoluciones paga la entidad', () => {
  it('las que provoca ella o quien compra sus vales; nunca una campaña fallida, un cobro tardío, una suspensión ni el rechazo de un comercio', () => {
    expect([...CHARGED_REFUND_CAUSES].sort()).toEqual(['EVENT_CANCELLED', 'EVENT_RESCHEDULED', 'VOUCHER_SALE_CANCELLED', 'VOUCHER_WITHDRAWAL'].sort());
    for (const cause of ['CAMPAIGN_FAILED', 'RESIZE_VOTE', 'LATE_CHARGE', 'KORUM_SUSPENSION', 'SPONSOR_REJECTED']) expect(CHARGED_REFUND_CAUSES).not.toContain(cause);
  });

  it('lo no gastado de unos vales: al cancelar la venta o acortar la validez, salvo si lo provoca KORUM', () => {
    expect([...CHARGED_PARTIAL_REASONS]).toEqual(['VOUCHER_SALE_CANCELLED', 'VOUCHER_VALIDITY_SHORTENED']);
    expect(isChargedPartialRefund({ reason: 'VOUCHER_VALIDITY_SHORTENED', causedByKorum: false })).toBe(true);
    expect(isChargedPartialRefund({ reason: 'VOUCHER_SALE_CANCELLED', causedByKorum: false })).toBe(true);
    expect(isChargedPartialRefund({ reason: 'VOUCHER_SALE_CANCELLED', causedByKorum: true })).toBe(false);
    expect(isChargedPartialRefund({ reason: 'CHARGEBACK', causedByKorum: false })).toBe(false);
  });
});

describe('QA-PAY19 · la pasarela de lo devuelto (decisión 185)', () => {
  it('la parte fija: la guardada con el cobro o, en uno anterior, la de la tarifa; nunca más que el coste asentado', () => {
    expect(fixedPartOf(9, 25, 20)).toBe(9);
    expect(fixedPartOf(null, 12, 20)).toBe(12);
    expect(fixedPartOf(null, 30, 20)).toBe(20);
    expect(fixedPartOf(0, 12, 20)).toBe(0);
    expect(fixedPartOf(9, 12, 0)).toBe(0);
  });

  it('una devolución entera devuelve el coste entero del cobro', () => {
    expect(refundGatewayCents({ gatewayCents: 20, gatewayFixedCents: 9, chargedCents: 1_060, refundedCents: 1_060 })).toBe(20);
  });

  it('de una parte: el fijo entero y el porcentaje en proporción a lo devuelto, redondeado al céntimo', () => {
    // 10 vales de 1 € con 0,60 € de gestión: 10,60 € cobrados; PAYCOMET 0,09 € + 1 % (0,11 €) = 0,20 €. Se devuelven 6 vales sin gastar (6,36 €):
    // 0,09 € enteros + 0,11 € × 636 / 1.060 = 0,066 → 0,07 €.
    expect(refundGatewayCents({ gatewayCents: 20, gatewayFixedCents: 9, chargedCents: 1_060, refundedCents: 636 })).toBe(16);
  });

  it('con solo una parte fija o solo un porcentaje', () => {
    expect(refundGatewayCents({ gatewayCents: 25, gatewayFixedCents: 25, chargedCents: 1_000, refundedCents: 100 })).toBe(25);
    expect(refundGatewayCents({ gatewayCents: 40, gatewayFixedCents: 0, chargedCents: 1_000, refundedCents: 250 })).toBe(10);
  });

  it('sin coste o sin nada devuelto, 0; nunca más que el coste del cobro', () => {
    expect(refundGatewayCents({ gatewayCents: 0, gatewayFixedCents: 0, chargedCents: 1_000, refundedCents: 1_000 })).toBe(0);
    expect(refundGatewayCents({ gatewayCents: 20, gatewayFixedCents: 9, chargedCents: 1_000, refundedCents: 0 })).toBe(0);
    expect(refundGatewayCents({ gatewayCents: 20, gatewayFixedCents: 9, chargedCents: 1_000, refundedCents: 999 })).toBeLessThanOrEqual(20);
  });

  it('una parte fija guardada mayor que el coste no dispara la proporción', () => {
    expect(refundGatewayCents({ gatewayCents: 10, gatewayFixedCents: 50, chargedCents: 1_000, refundedCents: 500 })).toBe(10);
  });
});

describe('QA-PAY19 · el cargo, su asiento y su factura (decisiones 179 y 180)', () => {
  it('la gestión con su IVA dentro; la pasarela y el coste de devolver con su IVA encima; una cuota por importe', () => {
    const amounts = entityChargeAmounts([refund({ refundFeeCents: 20 }), refund({ refundFeeCents: 20 })]);
    expect(amounts).toEqual({
      refunds: 2,
      digitalFeeCents: 110,
      digitalFeeVatCents: 19,
      gatewayCents: 30,
      gatewayVatCents: 6,
      refundCostCents: 40,
      refundCostVatCents: 8,
      totalCents: 110 + 30 + 6 + 40 + 8
    });
  });

  it('sin coste de devolver (PAYCOMET aún no lo cobra) el cargo es la gestión y la pasarela', () => {
    const amounts = entityChargeAmounts([refund()]);
    expect(amounts.refundCostCents).toBe(0);
    expect(amounts.refundCostVatCents).toBe(0);
    expect(amounts.totalCents).toBe(55 + 15 + 3);
  });

  it('sin devoluciones no hay cargo, ni asiento, ni factura', () => {
    const amounts = entityChargeAmounts([]);
    expect(amounts.totalCents).toBe(0);
    expect(entityChargeLines('org-1', amounts)).toEqual([]);
    expect(entityChargeInvoiceLines(amounts)).toEqual([]);
  });

  it('el asiento cuadra, sin apuntes a cero, y la factura lleva las mismas bases y cuotas al céntimo', () => {
    const cases: RefundForCharge[][] = [
      [refund({ refundFeeCents: 20 }), refund({ feeGrossCents: 60, gatewayCents: 20, chargedCents: 1_060, refundedCents: 636, refundFeeCents: 20 })],
      [refund({ feeGrossCents: 0, gatewayCents: 15 })],
      [refund({ gatewayCents: 0, gatewayFixedCents: 0 })],
      Array.from({ length: 37 }, (_, index) => refund({ feeGrossCents: 50 + index, gatewayCents: 14 + (index % 5), refundFeeCents: index % 3 === 0 ? 0 : 15 }))
    ];
    for (const refunds of cases) {
      const amounts = entityChargeAmounts(refunds);
      const lines = entityChargeLines('org-1', amounts);
      const debit = lines.filter((line) => line.direction === 'DEBIT').reduce((sum, line) => sum + line.amountCents, 0);
      const credit = lines.filter((line) => line.direction === 'CREDIT').reduce((sum, line) => sum + line.amountCents, 0);
      expect(debit).toBe(credit);
      expect(debit).toBe(amounts.totalCents);
      expect(lines.every((line) => line.amountCents > 0 && line.organizationId === 'org-1')).toBe(true);

      const invoice = entityChargeInvoiceLines(amounts);
      expect(invoice.reduce((sum, line) => sum + line.totalAmountCents, 0)).toBe(amounts.totalCents);
      const credited = (account: string) => lines.filter((line) => line.direction === 'CREDIT' && line.account === account).reduce((sum, line) => sum + line.amountCents, 0);
      const base = (kind: string) => invoice.find((line) => line.kind === kind)?.baseAmountCents ?? 0;
      expect(credited('KORUM_REVENUE_TICKET_FEE')).toBe(base('REFUNDED_DIGITAL_FEE'));
      expect(credited('GATEWAY_FEES_RECOVERED')).toBe(base('REFUNDED_GATEWAY_FEE'));
      expect(credited('REFUND_FEES_RECOVERED')).toBe(base('REFUND_COST'));
      expect(credited('TAX_PAYABLE_VAT')).toBe(invoice.reduce((sum, line) => sum + line.taxAmountCents, 0));
    }
  });

  it('no admite importes negativos', () => {
    expect(() => entityChargeAmounts([refund({ feeGrossCents: -1 })])).toThrow(RangeError);
    expect(() => entityChargeAmounts([refund({ refundFeeCents: -5 })])).toThrow(RangeError);
  });
});

describe('QA-PAY19 · se descuenta de la venta y el resto es deuda (decisión 179)', () => {
  it('si la venta lo cubre, todo se descuenta', () => {
    expect(settleEntityCharge(146, 10_000)).toEqual({ deductedCents: 146, debtCents: 0 });
  });

  it('si no lo cubre, se descuenta lo que queda y el resto es deuda', () => {
    expect(settleEntityCharge(146, 100)).toEqual({ deductedCents: 100, debtCents: 46 });
    expect(settleEntityCharge(146, 0)).toEqual({ deductedCents: 0, debtCents: 146 });
    expect(settleEntityCharge(146, -20)).toEqual({ deductedCents: 0, debtCents: 146 });
  });
});

describe('QA-PAY19 · el aviso antes de cambiar la fecha o acortar la validez (decisión 186)', () => {
  it('por compra que pida su dinero, de media, y como máximo si lo piden todas', () => {
    const estimate = chargeEstimate([refund(), refund(), refund({ feeGrossCents: 100 })]);
    const maximum = entityChargeAmounts([refund(), refund(), refund({ feeGrossCents: 100 })]).totalCents;
    expect(estimate).toEqual({ purchases: 3, perPurchaseCents: Math.round(maximum / 3), maximumCents: maximum });
  });

  it('sin compras que puedan pedirlo, todo a 0', () => {
    expect(chargeEstimate([])).toEqual({ purchases: 0, perPurchaseCents: 0, maximumCents: 0 });
  });
});
