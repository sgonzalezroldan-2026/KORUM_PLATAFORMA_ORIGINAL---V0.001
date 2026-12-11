import { describe, expect, it } from 'vitest';
import {
  allocateDebtPayment,
  chargebackSplit,
  DEBT_PAYMENT_MIN_CENTS,
  DEBT_PAYMENT_ORDER_PATTERN,
  debtPaymentAmountError,
  debtPaymentChargebackLines,
  debtPaymentLines,
  debtPaymentMinimum,
  debtPaymentRefundAfterChargebackLines,
  debtPaymentRefundLines,
  debtVatNote,
  isDebtPaymentOrder,
  newDebtPaymentOrder,
  remainingAfterPayment,
  type PayableDebt
} from '@/core/finance/entity-debt-payment-rules';
import type { JournalLine } from '@/core/finance/ledger-accounts';

/**
 * Sprint 5.20c2 · QA-PAY27 · reglas del pago de las deudas desde el panel (decisiones 188, 201 y 203): cuánto se puede pagar, a qué deudas va lo cobrado, lo que
 * sobra y los asientos del cobro, de la devolución de lo que sobra y del contracargo, que siempre cuadran.
 */

const ORG = 'org-1';
const day = (iso: string) => new Date(`${iso}T10:00:00Z`);
const debt = (id: number, outstandingCents: number, noticeAt: Date, origin: PayableDebt['origin'] = 'REFUND_CHARGE'): PayableDebt => ({ id, outstandingCents, noticeAt, origin });
const balance = (lines: readonly JournalLine[]) => {
  const debit = lines.filter((line) => line.direction === 'DEBIT').reduce((sum, line) => sum + line.amountCents, 0);
  const credit = lines.filter((line) => line.direction === 'CREDIT').reduce((sum, line) => sum + line.amountCents, 0);
  return { debit, credit };
};
const sumOf = (lines: readonly JournalLine[], account: JournalLine['account'], direction: JournalLine['direction']) =>
  lines.filter((line) => line.account === account && line.direction === direction).reduce((sum, line) => sum + line.amountCents, 0);

describe('QA-PAY27 · cuánto se puede pagar (decisión 201)', () => {
  it('mínimo 5 €, salvo que quede menos; nunca más de lo que se debe', () => {
    expect(DEBT_PAYMENT_MIN_CENTS).toBe(500);
    expect(debtPaymentAmountError(500, 10_000)).toBeNull();
    expect(debtPaymentAmountError(499, 10_000)).toBe('BELOW_MINIMUM');
    expect(debtPaymentAmountError(10_000, 10_000)).toBeNull();
    expect(debtPaymentAmountError(10_001, 10_000)).toBe('ABOVE_OUTSTANDING');
    // Si quedan 3,20 €, se pagan los 3,20 € (y solo eso).
    expect(debtPaymentAmountError(320, 320)).toBeNull();
    expect(debtPaymentAmountError(300, 320)).toBe('BELOW_MINIMUM');
    expect(debtPaymentMinimum(320)).toBe(320);
    expect(debtPaymentMinimum(10_000)).toBe(500);
  });

  it('sin deuda, nada que pagar; importes imposibles se rechazan', () => {
    expect(debtPaymentAmountError(500, 0)).toBe('NOTHING_OWED');
    expect(debtPaymentAmountError(0, 10_000)).toBe('BELOW_MINIMUM');
    expect(debtPaymentAmountError(-500, 10_000)).toBe('BELOW_MINIMUM');
    expect(debtPaymentAmountError(1.5, 10_000)).toBe('BELOW_MINIMUM');
    expect(debtPaymentAmountError(Number.MAX_SAFE_INTEGER + 1, 10_000)).toBe('BELOW_MINIMUM');
  });

  it('antes de pagar se dice lo que quedará', () => {
    expect(remainingAfterPayment(10_000, 2_500)).toBe(7_500);
    expect(remainingAfterPayment(10_000, 10_000)).toBe(0);
    expect(remainingAfterPayment(10_000, 12_000)).toBe(0);
  });

  it('cada pago lleva su pedido propio (KE + 16 hexadecimales), distinto de los de las campañas', () => {
    const orders = new Set(Array.from({ length: 200 }, () => newDebtPaymentOrder()));
    expect(orders.size).toBe(200);
    for (const order of orders) expect(order).toMatch(DEBT_PAYMENT_ORDER_PATTERN);
    expect(isDebtPaymentOrder('KE0123456789ABCDEF')).toBe(true);
    expect(isDebtPaymentOrder('KR0123456789ABCDEF')).toBe(false);
    expect(isDebtPaymentOrder('KE0123456789abcdef')).toBe(false);
    expect(isDebtPaymentOrder('KE0123456789ABCDEF0')).toBe(false);
  });
});

describe('QA-PAY27 · a qué deudas va lo cobrado (decisión 188)', () => {
  const older = debt(7, 3_000, day('2026-11-01'), 'CHARGEBACK_CLAIM');
  const newer = debt(3, 4_000, day('2026-11-20'));

  it('«todas»: de la más antigua a la más nueva', () => {
    expect(allocateDebtPayment(5_000, [newer, older], null)).toEqual({
      allocations: [
        { debtId: 7, origin: 'CHARGEBACK_CLAIM', cents: 3_000 },
        { debtId: 3, origin: 'REFUND_CHARGE', cents: 2_000 }
      ],
      appliedCents: 5_000,
      excessCents: 0
    });
  });

  it('una deuda elegida: solo a ella, aunque haya otras más antiguas', () => {
    expect(allocateDebtPayment(1_000, [newer, older], 3)).toEqual({ allocations: [{ debtId: 3, origin: 'REFUND_CHARGE', cents: 1_000 }], appliedCents: 1_000, excessCents: 0 });
  });

  it('si mientras se pagaba otra cosa bajó la deuda, lo que sobra se devuelve entero', () => {
    // Se pidió pagar 70 € y, al confirmarse, una liquidación ya había cobrado 20 €: bajan 50 € y se devuelven 20 €.
    expect(allocateDebtPayment(7_000, [debt(7, 1_000, day('2026-11-01')), debt(3, 4_000, day('2026-11-20'))], null)).toMatchObject({ appliedCents: 5_000, excessCents: 2_000 });
    // Ya no se debía nada: todo se devuelve.
    expect(allocateDebtPayment(7_000, [], null)).toEqual({ allocations: [], appliedCents: 0, excessCents: 7_000 });
  });

  it('una deuda elegida que ya no se debe no pasa el pago a otra que nadie eligió: todo se devuelve', () => {
    expect(allocateDebtPayment(1_000, [newer, { ...older, outstandingCents: 0 }], 7)).toEqual({ allocations: [], appliedCents: 0, excessCents: 1_000 });
    expect(allocateDebtPayment(1_000, [newer], 99)).toEqual({ allocations: [], appliedCents: 0, excessCents: 1_000 });
  });

  it('fuzzing: lo aplicado más lo que sobra es lo cobrado, nunca se paga más de lo que se debe y los asientos cuadran', () => {
    let seed = 20_261_204;
    const random = (max: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % max;
    };
    for (let round = 0; round < 2_000; round += 1) {
      const debts = Array.from({ length: random(4) }, (_, index) => debt(index + 1, random(60_000), day(`2026-11-${String(1 + random(28)).padStart(2, '0')}`), random(2) === 0 ? 'REFUND_CHARGE' : 'CHARGEBACK_CLAIM'));
      const chosen = random(3) === 0 ? null : debts.length > 0 ? 1 + random(debts.length) : null;
      const amount = 1 + random(80_000);
      const allocation = allocateDebtPayment(amount, debts, chosen);
      const owed = debts.filter((candidate) => chosen === null || candidate.id === chosen).reduce((sum, candidate) => sum + candidate.outstandingCents, 0);
      expect(allocation.appliedCents + allocation.excessCents).toBe(amount);
      expect(allocation.appliedCents).toBe(Math.min(amount, owed));
      for (const part of allocation.allocations) {
        expect(part.cents).toBeGreaterThan(0);
        expect(part.cents).toBeLessThanOrEqual(debts.find((candidate) => candidate.id === part.debtId)!.outstandingCents);
      }
      const payin = debtPaymentLines(ORG, amount, allocation);
      expect(balance(payin).debit).toBe(balance(payin).credit);
      expect(payin.every((line) => line.amountCents > 0)).toBe(true);
      // Contracargo, con lo que sobraba aún por devolver o ya devuelto.
      const refunded = random(2) === 0;
      const chargeback = debtPaymentChargebackLines(ORG, { amountCents: amount, reversed: allocation.allocations, excessPendingCents: refunded ? 0 : allocation.excessCents, excessRefundedCents: refunded ? allocation.excessCents : 0, entityClosed: false });
      expect(balance(chargeback).debit).toBe(balance(chargeback).credit);
      expect(chargeback.every((line) => line.amountCents > 0)).toBe(true);
    }
  });
});

describe('QA-PAY27 · asientos del pago, de lo que sobra y del contracargo (decisiones 188 y 203)', () => {
  const allocation = allocateDebtPayment(10_000, [debt(7, 3_000, day('2026-11-01'), 'CHARGEBACK_CLAIM'), debt(3, 5_000, day('2026-11-20'))], null);

  it('el cobro entra en PAYCOMET, salda cada deuda en su cuenta y lo que sobra queda por devolver', () => {
    const lines = debtPaymentLines(ORG, 10_000, allocation);
    expect(sumOf(lines, 'PSP_CLEARING', 'DEBIT')).toBe(10_000);
    expect(sumOf(lines, 'ORG_CLAIMS_RECEIVABLE', 'CREDIT')).toBe(3_000);
    expect(sumOf(lines, 'ORG_CHARGES_RECEIVABLE', 'CREDIT')).toBe(5_000);
    expect(sumOf(lines, 'REFUNDS_PAYABLE', 'CREDIT')).toBe(2_000);
    // Sin campaña: es dinero de la entidad, no de una hucha.
    expect(lines.every((line) => line.organizationId === ORG && line.initiativeId === undefined)).toBe(true);
  });

  it('lo que sobra sale de PAYCOMET hacia el medio de pago', () => {
    expect(debtPaymentRefundLines(ORG, 2_000)).toEqual([
      { account: 'REFUNDS_PAYABLE', direction: 'DEBIT', amountCents: 2_000, organizationId: ORG },
      { account: 'PSP_CLEARING', direction: 'CREDIT', amountCents: 2_000, organizationId: ORG }
    ]);
  });

  it('contracargo con lo que sobraba aún por devolver: la deuda vuelve y lo que sobraba ya no se devuelve', () => {
    const lines = debtPaymentChargebackLines(ORG, { amountCents: 10_000, reversed: allocation.allocations, excessPendingCents: 2_000, excessRefundedCents: 0, entityClosed: false });
    expect(sumOf(lines, 'ORG_CLAIMS_RECEIVABLE', 'DEBIT')).toBe(3_000);
    expect(sumOf(lines, 'ORG_CHARGES_RECEIVABLE', 'DEBIT')).toBe(5_000);
    expect(sumOf(lines, 'REFUNDS_PAYABLE', 'DEBIT')).toBe(2_000);
    expect(sumOf(lines, 'CHARGEBACK_LOSSES', 'DEBIT')).toBe(0);
    expect(sumOf(lines, 'PSP_CLEARING', 'CREDIT')).toBe(10_000);
  });

  it('contracargo con lo que sobraba ya devuelto: eso salió dos veces y lo pierde KORUM', () => {
    const lines = debtPaymentChargebackLines(ORG, { amountCents: 10_000, reversed: allocation.allocations, excessPendingCents: 0, excessRefundedCents: 2_000, entityClosed: false });
    expect(sumOf(lines, 'CHARGEBACK_LOSSES', 'DEBIT')).toBe(2_000);
    expect(sumOf(lines, 'REFUNDS_PAYABLE', 'DEBIT')).toBe(0);
    expect(balance(lines)).toEqual({ debit: 10_000, credit: 10_000 });
  });

  it('contracargo de solo lo que quedaba tras devolver lo que sobraba: el banco retira 8.000, la deuda vuelve entera y KORUM no pierde nada', () => {
    const lines = debtPaymentChargebackLines(ORG, { amountCents: 10_000 - 2_000, reversed: allocation.allocations, excessPendingCents: 0, excessRefundedCents: 0, entityClosed: false });
    expect(sumOf(lines, 'CHARGEBACK_LOSSES', 'DEBIT')).toBe(0);
    expect(sumOf(lines, 'ORG_CLAIMS_RECEIVABLE', 'DEBIT') + sumOf(lines, 'ORG_CHARGES_RECEIVABLE', 'DEBIT')).toBe(8_000);
    expect(balance(lines)).toEqual({ debit: 8_000, credit: 8_000 });
    // Cobro, devolución de lo que sobraba y contracargo: PAYCOMET queda como antes del pago.
    const all = [...debtPaymentLines(ORG, 10_000, allocation), ...debtPaymentRefundLines(ORG, 2_000), ...lines];
    expect(sumOf(all, 'PSP_CLEARING', 'DEBIT')).toBe(sumOf(all, 'PSP_CLEARING', 'CREDIT'));
  });

  it('contracargo con la entidad ya cerrada (Sprint 5.20c3b, decisión 217): la deuda no vuelve y lo que se pagó lo pierde KORUM, en una sola línea con lo que sobraba ya devuelto', () => {
    const pending = debtPaymentChargebackLines(ORG, { amountCents: 10_000, reversed: allocation.allocations, excessPendingCents: 2_000, excessRefundedCents: 0, entityClosed: true });
    expect(pending).toEqual([
      { account: 'REFUNDS_PAYABLE', direction: 'DEBIT', amountCents: 2_000, organizationId: ORG },
      { account: 'CHARGEBACK_LOSSES', direction: 'DEBIT', amountCents: 8_000, organizationId: ORG },
      { account: 'PSP_CLEARING', direction: 'CREDIT', amountCents: 10_000, organizationId: ORG }
    ]);
    const refunded = debtPaymentChargebackLines(ORG, { amountCents: 10_000, reversed: allocation.allocations, excessPendingCents: 0, excessRefundedCents: 2_000, entityClosed: true });
    expect(refunded).toEqual([
      { account: 'CHARGEBACK_LOSSES', direction: 'DEBIT', amountCents: 10_000, organizationId: ORG },
      { account: 'PSP_CLEARING', direction: 'CREDIT', amountCents: 10_000, organizationId: ORG }
    ]);
    for (const lines of [pending, refunded]) {
      expect(sumOf(lines, 'ORG_CLAIMS_RECEIVABLE', 'DEBIT') + sumOf(lines, 'ORG_CHARGES_RECEIVABLE', 'DEBIT') + sumOf(lines, 'ORG_BREACH_RECEIVABLE', 'DEBIT')).toBe(0);
      expect(balance(lines)).toEqual({ debit: 10_000, credit: 10_000 });
    }
  });

  it('lo que sobraba, devuelto después del contracargo (la devolución ya estaba pedida): también lo pierde KORUM, sin tocar lo pendiente de devolver', () => {
    const lines = debtPaymentRefundAfterChargebackLines(ORG, 2_000);
    expect(lines).toEqual([
      { account: 'CHARGEBACK_LOSSES', direction: 'DEBIT', amountCents: 2_000, organizationId: ORG },
      { account: 'PSP_CLEARING', direction: 'CREDIT', amountCents: 2_000, organizationId: ORG }
    ]);
    // Con el contracargo, que ya dio lo que sobraba por retirado: en total, lo mismo que si la devolución hubiera llegado antes.
    const chargeback = debtPaymentChargebackLines(ORG, { amountCents: 10_000, reversed: allocation.allocations, excessPendingCents: 2_000, excessRefundedCents: 0, entityClosed: false });
    const before = debtPaymentLines(ORG, 10_000, allocation);
    const all = [...before, ...chargeback, ...lines];
    expect(sumOf(all, 'CHARGEBACK_LOSSES', 'DEBIT')).toBe(2_000);
    expect(sumOf(all, 'REFUNDS_PAYABLE', 'CREDIT') - sumOf(all, 'REFUNDS_PAYABLE', 'DEBIT')).toBe(0);
    expect(sumOf(all, 'PSP_CLEARING', 'DEBIT') - sumOf(all, 'PSP_CLEARING', 'CREDIT')).toBe(-2_000);
  });
});

describe('contracargo de un pago desde el panel con lo que sobraba (pregunta 25 a PAYCOMET)', () => {
  const refundedAt = new Date('2026-12-01T10:00:00.000Z');

  it('sin devolución previa: el banco retira el pago entero y lo que sobraba sigue por devolver', () => {
    expect(chargebackSplit({ amountCents: 10_000, excessCents: 2_000, excessRefundedAt: null }, 10_000)).toEqual({ chargedBackCents: 10_000, excessRefundedCents: 0, lostRefundCents: 0, excessPendingCents: 2_000 });
  });

  it('con lo que sobraba ya devuelto y el banco retirando el pago entero: esa devolución la pierde KORUM', () => {
    expect(chargebackSplit({ amountCents: 10_000, excessCents: 2_000, excessRefundedAt: refundedAt }, 10_000)).toEqual({ chargedBackCents: 10_000, excessRefundedCents: 2_000, lostRefundCents: 2_000, excessPendingCents: 0 });
  });

  it('con lo que sobraba ya devuelto y el banco retirando solo lo que quedaba: no se pierde nada', () => {
    expect(chargebackSplit({ amountCents: 10_000, excessCents: 2_000, excessRefundedAt: refundedAt }, 8_000)).toEqual({ chargedBackCents: 8_000, excessRefundedCents: 2_000, lostRefundCents: 0, excessPendingCents: 0 });
  });
});

describe('la nota del IVA de cada deuda', () => {
  it('con factura la cita; sin ella, lo reclamado o la penalización; pendiente, según de dónde sale', () => {
    expect(debtVatNote({ origin: 'REFUND_CHARGE', invoiced: true, invoiceNumber: 'F-1' })).toEqual({ key: 'vatInvoice', number: 'F-1' });
    expect(debtVatNote({ origin: 'CHARGEBACK_CLAIM', invoiced: true, invoiceNumber: 'F-2' })).toEqual({ key: 'vatClaimInvoice', number: 'F-2' });
    expect(debtVatNote({ origin: 'CHARGEBACK_CLAIM', invoiced: false, invoiceNumber: null })).toEqual({ key: 'vatClaim' });
    expect(debtVatNote({ origin: 'BREACH', invoiced: false, invoiceNumber: '' })).toEqual({ key: 'vatPenalty' });
    expect(debtVatNote({ origin: 'BREACH', invoiced: true, invoiceNumber: null })).toEqual({ key: 'vatPendingBreachInvoice' });
    expect(debtVatNote({ origin: 'CHARGEBACK_CLAIM', invoiced: true, invoiceNumber: null })).toEqual({ key: 'vatPendingClaimInvoice' });
    expect(debtVatNote({ origin: 'REFUND_CHARGE', invoiced: true, invoiceNumber: null })).toEqual({ key: 'vatPendingInvoice' });
  });
});
