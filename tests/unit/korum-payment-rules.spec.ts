import { describe, expect, it } from 'vitest';
import { allocateDebtPayment, type PayableDebt } from '@/core/finance/entity-debt-payment-rules';
import {
  allocateKorumPayment,
  KORUM_SUPPORT_MAX_CENTS,
  KORUM_SUPPORT_MIN_CENTS,
  korumPaymentChargebackLines,
  korumPaymentLines,
  serviceAmounts,
  serviceConceptSchema,
  serviceReference,
  serviceRequestSchema,
  serviceWithdrawSchema,
  supportAmountError
} from '@/core/finance/korum-payment-rules';
import { ACCOUNT_RULES, type JournalLine } from '@/core/finance/ledger-accounts';
import { vatOnTopOf } from '@/core/finance/vat';

/**
 * Sprint 5.20c4 · QA-PAY29 · reglas de los pagos a KORUM que no son una deuda (decisiones 232 a 235): cuánto se puede aportar, el IVA encima de un servicio, a qué
 * va lo cobrado (entero o devuelto entero), los asientos del cobro y del contracargo, que siempre cuadran, y que un pago de «todas» las deudas solo baja las que se
 * enseñaban al pagar (N81).
 */

const ORG = 'org-1';
const balance = (lines: readonly JournalLine[]) => ({
  debit: lines.filter((line) => line.direction === 'DEBIT').reduce((sum, line) => sum + line.amountCents, 0),
  credit: lines.filter((line) => line.direction === 'CREDIT').reduce((sum, line) => sum + line.amountCents, 0)
});
const sumOf = (lines: readonly JournalLine[], account: JournalLine['account'], direction: JournalLine['direction']) =>
  lines.filter((line) => line.account === account && line.direction === direction).reduce((sum, line) => sum + line.amountCents, 0);

describe('QA-PAY29 · aportación voluntaria a KORUM (decisión 232)', () => {
  it('de 5 € a 10.000 €, en céntimos enteros', () => {
    expect(KORUM_SUPPORT_MIN_CENTS).toBe(500);
    expect(KORUM_SUPPORT_MAX_CENTS).toBe(1_000_000);
    expect(supportAmountError(500)).toBeNull();
    expect(supportAmountError(1_000_000)).toBeNull();
    expect(supportAmountError(499)).toBe('BELOW_MINIMUM');
    expect(supportAmountError(1_000_001)).toBe('ABOVE_MAXIMUM');
    expect(supportAmountError(12.5)).toBe('BELOW_MINIMUM');
    expect(supportAmountError(Number.NaN)).toBe('BELOW_MINIMUM');
  });

  it('sin IVA: todo a su ingreso propio, fuera de las seis fuentes', () => {
    const allocation = allocateKorumPayment('VOLUNTARY', 2_500, true);
    expect(allocation).toEqual({ appliedCents: 2_500, excessCents: 0, baseCents: 2_500, vatCents: 0 });
    const lines = korumPaymentLines('VOLUNTARY', ORG, 2_500, allocation);
    expect(balance(lines)).toEqual({ debit: 2_500, credit: 2_500 });
    expect(sumOf(lines, 'KORUM_REVENUE_ENTITY_SUPPORT', 'CREDIT')).toBe(2_500);
    expect(sumOf(lines, 'TAX_PAYABLE_VAT', 'CREDIT')).toBe(0);
    expect(ACCOUNT_RULES.KORUM_REVENUE_ENTITY_SUPPORT.requires).toContain('organizationId');
  });

  it('con la entidad ya cerrada al confirmarse, se devuelve entero', () => {
    const allocation = allocateKorumPayment('VOLUNTARY', 2_500, false);
    expect(allocation).toEqual({ appliedCents: 0, excessCents: 2_500, baseCents: 0, vatCents: 0 });
    const lines = korumPaymentLines('VOLUNTARY', ORG, 2_500, allocation);
    expect(sumOf(lines, 'REFUNDS_PAYABLE', 'CREDIT')).toBe(2_500);
    expect(sumOf(lines, 'KORUM_REVENUE_ENTITY_SUPPORT', 'CREDIT')).toBe(0);
  });
});

describe('QA-PAY29 · servicio pedido por KORUM (decisiones 233 y 234)', () => {
  it('el 21 % de IVA va encima de la base, redondeado como la base de datos', () => {
    expect(serviceAmounts(10_000)).toEqual({ baseCents: 10_000, vatCents: 2_100, totalCents: 12_100 });
    expect(serviceAmounts(333)).toEqual({ baseCents: 333, vatCents: 70, totalCents: 403 });
    for (const base of [100, 101, 102, 119, 2_381, 9_999_999, 10_000_000]) {
      const amounts = serviceAmounts(base);
      expect(amounts.vatCents).toBe(vatOnTopOf(base));
      expect(amounts.vatCents).toBe(Math.floor((base * 21 + 50) / 100));
      expect(amounts.totalCents).toBe(base + amounts.vatCents);
    }
    expect(() => serviceAmounts(99)).toThrow(RangeError);
    expect(() => serviceAmounts(10_000_001)).toThrow(RangeError);
  });

  it('se paga entero: base a su ingreso y cuota al IVA', () => {
    const service = serviceAmounts(10_000);
    const allocation = allocateKorumPayment('SERVICE', 12_100, true, service);
    expect(allocation).toEqual({ appliedCents: 12_100, excessCents: 0, baseCents: 10_000, vatCents: 2_100 });
    const lines = korumPaymentLines('SERVICE', ORG, 12_100, allocation);
    expect(balance(lines)).toEqual({ debit: 12_100, credit: 12_100 });
    expect(sumOf(lines, 'KORUM_REVENUE_SERVICES', 'CREDIT')).toBe(10_000);
    expect(sumOf(lines, 'TAX_PAYABLE_VAT', 'CREDIT')).toBe(2_100);
    // La cuota va justo detrás de su base, como en todo el libro.
    expect(lines.map((line) => line.account)).toEqual(['PSP_CLEARING', 'KORUM_REVENUE_SERVICES', 'TAX_PAYABLE_VAT']);
  });

  it('ya pagado, retirado o por otro importe: nada se aplica y se devuelve entero', () => {
    const service = serviceAmounts(10_000);
    expect(allocateKorumPayment('SERVICE', 12_100, false, service)).toEqual({ appliedCents: 0, excessCents: 12_100, baseCents: 0, vatCents: 0 });
    expect(allocateKorumPayment('SERVICE', 12_000, true, service)).toEqual({ appliedCents: 0, excessCents: 12_000, baseCents: 0, vatCents: 0 });
    expect(allocateKorumPayment('SERVICE', 12_100, true)).toEqual({ appliedCents: 0, excessCents: 12_100, baseCents: 0, vatCents: 0 });
  });

  it('un reparto que no cuadra con lo cobrado no se asienta', () => {
    expect(() => korumPaymentLines('SERVICE', ORG, 12_100, { appliedCents: 12_100, excessCents: 1, baseCents: 10_000, vatCents: 2_100 })).toThrow(RangeError);
    expect(() => korumPaymentLines('SERVICE', ORG, 12_100, { appliedCents: 12_100, excessCents: 0, baseCents: 10_000, vatCents: 2_000 })).toThrow(RangeError);
  });

  it('referencia SV-n, concepto en una línea sin datos personales y base de 1 € a 100.000 €', () => {
    expect(serviceReference(7)).toBe('SV-7');
    expect(serviceConceptSchema.parse('  Formación   para\nel equipo ')).toBe('Formación para el equipo');
    expect(serviceConceptSchema.safeParse('ab').success).toBe(false);
    expect(serviceConceptSchema.safeParse('Escribid a maria@example.com').success).toBe(false);
    expect(serviceConceptSchema.safeParse('Ver https://example.com/factura').success).toBe(false);
    expect(serviceRequestSchema.safeParse({ concept: 'Formación', baseCents: 100 }).success).toBe(true);
    expect(serviceRequestSchema.safeParse({ concept: 'Formación', baseCents: 99 }).success).toBe(false);
    expect(serviceRequestSchema.safeParse({ concept: 'Formación', baseCents: 100.5 }).success).toBe(false);
    expect(serviceRequestSchema.safeParse({ concept: 'Formación', baseCents: 100, organizationId: 'otra' }).success).toBe(false);
    expect(serviceWithdrawSchema.safeParse({ explanation: 'Corto' }).success).toBe(false);
    expect(serviceWithdrawSchema.safeParse({ explanation: 'Lo retiramos porque se pagó por transferencia.' }).success).toBe(true);
  });
});

describe('QA-PAY29 · contracargo de un pago a KORUM', () => {
  it('servicio: deshace la base y la cuota y retira lo cobrado de PAYCOMET', () => {
    const lines = korumPaymentChargebackLines('SERVICE', ORG, { chargedBackCents: 12_100, applied: { baseCents: 10_000, vatCents: 2_100 }, excessPendingCents: 0, lostRefundCents: 0 });
    expect(balance(lines)).toEqual({ debit: 12_100, credit: 12_100 });
    expect(sumOf(lines, 'KORUM_REVENUE_SERVICES', 'DEBIT')).toBe(10_000);
    expect(sumOf(lines, 'TAX_PAYABLE_VAT', 'DEBIT')).toBe(2_100);
    expect(sumOf(lines, 'PSP_CLEARING', 'CREDIT')).toBe(12_100);
  });

  it('aportación: deshace su ingreso sin IVA', () => {
    const lines = korumPaymentChargebackLines('VOLUNTARY', ORG, { chargedBackCents: 2_500, applied: { baseCents: 2_500, vatCents: 0 }, excessPendingCents: 0, lostRefundCents: 0 });
    expect(sumOf(lines, 'KORUM_REVENUE_ENTITY_SUPPORT', 'DEBIT')).toBe(2_500);
    expect(sumOf(lines, 'TAX_PAYABLE_VAT', 'DEBIT')).toBe(0);
  });

  it('lo que no se aplicó: si aún no se había devuelto ya no se devuelve; si se devolvió, lo pierde KORUM', () => {
    const pending = korumPaymentChargebackLines('SERVICE', ORG, { chargedBackCents: 12_100, applied: { baseCents: 0, vatCents: 0 }, excessPendingCents: 12_100, lostRefundCents: 0 });
    expect(sumOf(pending, 'REFUNDS_PAYABLE', 'DEBIT')).toBe(12_100);
    const lost = korumPaymentChargebackLines('VOLUNTARY', ORG, { chargedBackCents: 2_500, applied: { baseCents: 0, vatCents: 0 }, excessPendingCents: 0, lostRefundCents: 2_500 });
    expect(sumOf(lost, 'CHARGEBACK_LOSSES', 'DEBIT')).toBe(2_500);
    expect(balance(lost)).toEqual({ debit: 2_500, credit: 2_500 });
  });

  it('un contracargo que no cuadra con lo cobrado no se asienta', () => {
    expect(() => korumPaymentChargebackLines('SERVICE', ORG, { chargedBackCents: 12_000, applied: { baseCents: 10_000, vatCents: 2_100 }, excessPendingCents: 0, lostRefundCents: 0 })).toThrow(RangeError);
  });
});

describe('QA-PAY29 · N81 · pagar «todas» las deudas solo baja las que se enseñaban (decisión 235)', () => {
  const debt = (id: number, outstandingCents: number, iso: string): PayableDebt => ({ id, outstandingCents, noticeAt: new Date(`${iso}T10:00:00Z`), origin: 'REFUND_CHARGE' });
  const enseñadas = [debt(1, 3_000, '2026-11-01'), debt(2, 2_000, '2026-11-10')];
  const nueva = debt(3, 4_000, '2026-10-01');

  it('una deuda nacida mientras se pagaba no se lleva nada, aunque sea más antigua: lo que sobra se devuelve', () => {
    const allocation = allocateDebtPayment(5_000, [...enseñadas, nueva], null, [1, 2]);
    expect(allocation.allocations.map((row) => [row.debtId, row.cents])).toEqual([
      [1, 3_000],
      [2, 2_000]
    ]);
    expect(allocation.excessCents).toBe(0);
    const settledMeanwhile = allocateDebtPayment(5_000, [debt(1, 0, '2026-11-01'), debt(2, 2_000, '2026-11-10'), nueva], null, [1, 2]);
    expect(settledMeanwhile.appliedCents).toBe(2_000);
    expect(settledMeanwhile.excessCents).toBe(3_000);
  });

  it('sin la lista (pagos anteriores al sprint), sigue valiendo para todas, de la más antigua a la más nueva', () => {
    const allocation = allocateDebtPayment(5_000, [...enseñadas, nueva], null);
    expect(allocation.allocations.map((row) => row.debtId)).toEqual([3, 1]);
  });

  it('una deuda elegida no cambia: la lista solo vale para «todas»', () => {
    const allocation = allocateDebtPayment(5_000, [...enseñadas, nueva], 3, [1, 2]);
    expect(allocation.allocations.map((row) => [row.debtId, row.cents])).toEqual([[3, 4_000]]);
    expect(allocation.excessCents).toBe(1_000);
  });
});
