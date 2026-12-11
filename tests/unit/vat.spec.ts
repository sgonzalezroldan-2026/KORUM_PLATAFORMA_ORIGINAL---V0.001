import { describe, expect, it } from 'vitest';
import type { JournalLine } from '@/core/finance/ledger-accounts';
import { validateJournal } from '@/core/finance/ledger-validation';
import { chargebackLines, donationOrTicketPayinLines, payoutApprovalLines, refundApprovalLines, sponsorshipPayinLines } from '@/core/finance/payment-journals';
import { KORUM_VAT_BPS, splitVatIncluded, vatIncludedFeeOf, vatIncludedRevenueLines, vatOf, withoutVat } from '@/core/finance/vat';
import { unspentRefundLines, unspentShareCents } from '@/core/ticketing/voucher-lifecycle-rules';

/**
 * Sprint 5.20a · QA-FIS10 · IVA incluido en los ingresos de KORUM (decisión 21; Regla 02 §11). La cuota es `Math.round(importe × 21 / 121)`, va a su cuenta en el
 * mismo asiento que el ingreso, `base + cuota === importe` siempre, la aportación voluntaria no lleva cuota y **nadie paga más**: lo que se cobra, lo que entra en
 * la hucha, lo que recibe la entidad y lo que se devuelve no cambian; solo se parte lo que era ingreso de KORUM.
 */

const ORG = 'org-iva';
const SCOPE = { organizationId: ORG, initiativeId: 7 };

/** Generador determinista (mulberry32): el fuzzing se puede repetir. */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const int = (random: () => number, max: number) => Math.floor(random() * (max + 1));

const sum = (lines: readonly JournalLine[], pick: (line: JournalLine) => boolean) => lines.filter(pick).reduce((total, line) => total + line.amountCents, 0);
const credit = (lines: readonly JournalLine[], account: JournalLine['account']) => sum(lines, (line) => line.account === account && line.direction === 'CREDIT');
const debit = (lines: readonly JournalLine[], account: JournalLine['account']) => sum(lines, (line) => line.account === account && line.direction === 'DEBIT');
const balanced = (lines: readonly JournalLine[]) => sum(lines, (line) => line.direction === 'DEBIT') === sum(lines, (line) => line.direction === 'CREDIT');
const asJournal = (lines: JournalLine[]) => ({ idempotencyKey: 'test:iva', kind: 'PAYIN_TICKET' as const, description: 'Prueba del IVA incluido', organizationId: ORG, lines });

describe('QA-FIS10 · la cuota es 21/121 del importe mostrado, en céntimos enteros', () => {
  it('el tipo es el general, el 21 %', () => {
    expect(KORUM_VAT_BPS).toBe(2100);
  });

  it('los ejemplos de la Regla 02 y de la semilla', () => {
    // Comisión de 350,00 € del ejemplo del 💎 (Regla 02 §10): 289,26 € de base.
    expect(splitVatIncluded(35_000)).toEqual({ baseCents: 28_926, vatCents: 6_074 });
    // Iniciativa #1 de la semilla: tramo de 144,40 € y línea de la pasarela de 78,60 €.
    expect(splitVatIncluded(14_440)).toEqual({ baseCents: 11_934, vatCents: 2_506 });
    expect(splitVatIncluded(7_860)).toEqual({ baseCents: 6_496, vatCents: 1_364 });
    // Gastos de gestión digital de una entrada de 5 € (0,55 €) y gestión de Mi Hucha (0,25 €).
    expect(splitVatIncluded(55)).toEqual({ baseCents: 45, vatCents: 10 });
    expect(splitVatIncluded(25)).toEqual({ baseCents: 21, vatCents: 4 });
    // Importes mínimos: 1 y 2 céntimos no llegan a medio céntimo de cuota.
    expect(splitVatIncluded(0)).toEqual({ baseCents: 0, vatCents: 0 });
    expect(splitVatIncluded(1)).toEqual({ baseCents: 1, vatCents: 0 });
    expect(splitVatIncluded(2)).toEqual({ baseCents: 2, vatCents: 0 });
    expect(splitVatIncluded(3)).toEqual({ baseCents: 2, vatCents: 1 });
    expect(withoutVat(121)).toBe(100);
    expect(vatOf(121)).toBe(21);
  });

  it('fuzzing: coincide con Math.round(importe × 21 / 121), base + cuota === importe y las dos crecen con el importe', () => {
    let previous = splitVatIncluded(0);
    for (let gross = 0; gross <= 60_000; gross += 1) {
      const split = splitVatIncluded(gross);
      expect(split.vatCents).toBe(Math.round((gross * 21) / 121));
      expect(split.baseCents + split.vatCents).toBe(gross);
      expect(split.vatCents).toBeGreaterThanOrEqual(previous.vatCents);
      expect(split.baseCents).toBeGreaterThanOrEqual(previous.baseCents);
      expect(split.vatCents - previous.vatCents).toBeLessThanOrEqual(1);
      previous = split;
    }
    const random = rng(520);
    for (let i = 0; i < 5_000; i += 1) {
      const gross = int(random, 2_000_000_000);
      const split = splitVatIncluded(gross);
      expect(Number.isSafeInteger(split.baseCents) && Number.isSafeInteger(split.vatCents)).toBe(true);
      expect(split.baseCents + split.vatCents).toBe(gross);
      // Sin coma flotante: la cuota es el entero más cercano a importe × 21 / 121 (nunca hay un medio exacto, el divisor es impar).
      expect(Math.abs(split.vatCents * 121 - gross * 21) * 2).toBeLessThan(121);
    }
  }, 60_000);

  it('no admite importes negativos ni con decimales', () => {
    expect(() => splitVatIncluded(-1)).toThrow(RangeError);
    expect(() => splitVatIncluded(10.5)).toThrow(RangeError);
    expect(() => splitVatIncluded(Number.NaN)).toThrow(RangeError);
  });

  it('los apuntes de un ingreso: la base en su cuenta y la cuota en TAX_PAYABLE_VAT; a cero no hay apunte', () => {
    expect(vatIncludedRevenueLines('KORUM_REVENUE_BRACKET', 0, ORG)).toEqual([]);
    expect(vatIncludedRevenueLines('KORUM_REVENUE_BRACKET', 2, ORG)).toEqual([{ account: 'KORUM_REVENUE_BRACKET', direction: 'CREDIT', amountCents: 2, organizationId: ORG }]);
    expect(vatIncludedRevenueLines('KORUM_REVENUE_BRACKET', 14_440, ORG)).toEqual([
      { account: 'KORUM_REVENUE_BRACKET', direction: 'CREDIT', amountCents: 11_934, organizationId: ORG },
      { account: 'TAX_PAYABLE_VAT', direction: 'CREDIT', amountCents: 2_506, organizationId: ORG }
    ]);
  });
});

describe('QA-FIS10 · en el cobro, la gestión se parte y nadie paga más', () => {
  it('fuzzing: entradas, vales y Mi Hucha; lo cobrado y lo que entra en la hucha no cambian, la aportación voluntaria no lleva cuota y el asiento cuadra', () => {
    const random = rng(21);
    for (let i = 0; i < 3_000; i += 1) {
      const type = random() < 0.5 ? ('TICKET' as const) : ('DONATION' as const);
      const amountCents = 1 + int(random, 500_000);
      const guaranteeCents = random() < 0.4 ? int(random, 2_000) : 0;
      const serviceFeeCents = random() < 0.8 ? int(random, 5_000) : 0;
      const totalChargedCents = amountCents + guaranteeCents + serviceFeeCents;
      const lines = donationOrTicketPayinLines(SCOPE, { type, amountCents, guaranteeCents, serviceFeeCents, totalChargedCents });

      expect(debit(lines, 'PSP_CLEARING')).toBe(totalChargedCents);
      expect(credit(lines, 'INITIATIVE_ESCROW')).toBe(amountCents);
      expect(credit(lines, 'KORUM_REVENUE_GUARANTEE')).toBe(guaranteeCents);
      const feeAccount = type === 'TICKET' ? 'KORUM_REVENUE_TICKET_FEE' : 'KORUM_REVENUE_TOPUP_FEE';
      expect(credit(lines, feeAccount)).toBe(serviceFeeCents - Math.round((serviceFeeCents * 21) / 121));
      // Toda la cuota del asiento es de la gestión: la aportación voluntaria no lleva IVA (decisión 22).
      expect(credit(lines, 'TAX_PAYABLE_VAT')).toBe(Math.round((serviceFeeCents * 21) / 121));
      expect(credit(lines, feeAccount) + credit(lines, 'TAX_PAYABLE_VAT')).toBe(serviceFeeCents);
      expect(balanced(lines)).toBe(true);
      expect(() => validateJournal(asJournal(lines))).not.toThrow();
      expect(vatIncludedFeeOf(lines)).toEqual({ baseCents: credit(lines, feeAccount), vatCents: credit(lines, 'TAX_PAYABLE_VAT'), grossCents: serviceFeeCents });
    }
  }, 60_000);

  it('una donación con aportación voluntaria y sin gestión no genera ninguna cuota', () => {
    const lines = donationOrTicketPayinLines(SCOPE, { type: 'DONATION', amountCents: 2_500, guaranteeCents: 180, serviceFeeCents: 0, totalChargedCents: 2_680 });
    expect(lines).toEqual([
      { account: 'PSP_CLEARING', direction: 'DEBIT', amountCents: 2_680, organizationId: ORG },
      { account: 'INITIATIVE_ESCROW', direction: 'CREDIT', amountCents: 2_500, ...SCOPE },
      { account: 'KORUM_REVENUE_GUARANTEE', direction: 'CREDIT', amountCents: 180, organizationId: ORG }
    ]);
  });

  it('una entrada de 5 € con 0,55 € de gestión: 0,45 € de ingreso y 0,10 € de cuota', () => {
    const lines = donationOrTicketPayinLines(SCOPE, { type: 'TICKET', amountCents: 500, guaranteeCents: 0, serviceFeeCents: 55, totalChargedCents: 555 });
    expect(lines).toEqual([
      { account: 'PSP_CLEARING', direction: 'DEBIT', amountCents: 555, organizationId: ORG },
      { account: 'INITIATIVE_ESCROW', direction: 'CREDIT', amountCents: 500, ...SCOPE },
      { account: 'KORUM_REVENUE_TICKET_FEE', direction: 'CREDIT', amountCents: 45, organizationId: ORG },
      { account: 'TAX_PAYABLE_VAT', direction: 'CREDIT', amountCents: 10, organizationId: ORG }
    ]);
  });

  it('la gestión de un comercio no cambia: su IVA sigue yendo encima', () => {
    const lines = sponsorshipPayinLines(SCOPE, { sponsorId: 3, amountCents: 25_000, entityVatCents: 0, feeCents: 3_750, vatCents: 788, totalChargedCents: 29_538, toMatchingPool: false });
    expect(credit(lines, 'KORUM_REVENUE_SPONSOR_FEE')).toBe(3_750);
    expect(credit(lines, 'TAX_PAYABLE_VAT')).toBe(788);
    expect(balanced(lines)).toBe(true);
  });
});

describe('QA-FIS10 · en la liquidación, cada importe que retiene KORUM lleva su base y su cuota', () => {
  it('la iniciativa #1 de la semilla: la entidad recibe lo mismo y el tramo y la pasarela se parten', () => {
    const lines = payoutApprovalLines(SCOPE, { raisedCents: 583_300, netPaidCents: 561_000, bracketFeeCents: 14_440, maintFeeCents: 0, gatewayInGoalCents: 7_860, entityChargeDeductedCents: 0, debtCollected: { ORG_CHARGES_RECEIVABLE: 0, ORG_CLAIMS_RECEIVABLE: 0, ORG_BREACH_RECEIVABLE: 0 } });
    expect(lines).toEqual([
      { account: 'INITIATIVE_ESCROW', direction: 'DEBIT', amountCents: 583_300, ...SCOPE },
      { account: 'ORG_PAYABLE', direction: 'CREDIT', amountCents: 561_000, organizationId: ORG },
      { account: 'KORUM_REVENUE_BRACKET', direction: 'CREDIT', amountCents: 11_934, organizationId: ORG },
      { account: 'TAX_PAYABLE_VAT', direction: 'CREDIT', amountCents: 2_506, organizationId: ORG },
      // La pasarela recuperada es la base de la línea retenida: la cuota la asume KORUM (decisión 161).
      { account: 'GATEWAY_FEES_RECOVERED', direction: 'CREDIT', amountCents: 6_496, organizationId: ORG },
      { account: 'TAX_PAYABLE_VAT', direction: 'CREDIT', amountCents: 1_364, organizationId: ORG }
    ]);
    expect(balanced(lines)).toBe(true);
  });

  it('fuzzing: una cuota por cada importe (nunca sobre la suma), lo que recibe la entidad no cambia y el asiento cuadra', () => {
    const random = rng(50);
    for (let i = 0; i < 3_000; i += 1) {
      const netPaidCents = 1 + int(random, 5_000_000);
      const bracketFeeCents = random() < 0.8 ? int(random, 200_000) : 0;
      const maintFeeCents = random() < 0.5 ? int(random, 4_900) : 0;
      const gatewayInGoalCents = random() < 0.8 ? int(random, 80_000) : 0;
      const raisedCents = netPaidCents + bracketFeeCents + maintFeeCents + gatewayInGoalCents;
      const lines = payoutApprovalLines(SCOPE, { raisedCents, netPaidCents, bracketFeeCents, maintFeeCents, gatewayInGoalCents, entityChargeDeductedCents: 0, debtCollected: { ORG_CHARGES_RECEIVABLE: 0, ORG_CLAIMS_RECEIVABLE: 0, ORG_BREACH_RECEIVABLE: 0 } });

      expect(debit(lines, 'INITIATIVE_ESCROW')).toBe(raisedCents);
      expect(credit(lines, 'ORG_PAYABLE')).toBe(netPaidCents);
      const vat = (gross: number) => Math.round((gross * 21) / 121);
      expect(credit(lines, 'KORUM_REVENUE_BRACKET')).toBe(bracketFeeCents - vat(bracketFeeCents));
      expect(credit(lines, 'KORUM_REVENUE_MAINTENANCE')).toBe(maintFeeCents - vat(maintFeeCents));
      expect(credit(lines, 'GATEWAY_FEES_RECOVERED')).toBe(gatewayInGoalCents - vat(gatewayInGoalCents));
      expect(credit(lines, 'TAX_PAYABLE_VAT')).toBe(vat(bracketFeeCents) + vat(maintFeeCents) + vat(gatewayInGoalCents));
      expect(balanced(lines)).toBe(true);
      expect(() => validateJournal({ ...asJournal(lines), kind: 'PAYOUT_APPROVAL', initiativeId: SCOPE.initiativeId })).not.toThrow();
    }
  }, 60_000);
});

describe('QA-FIS10 · devolver refleja el cobro: la cuota vuelve con su ingreso', () => {
  const payin = donationOrTicketPayinLines(SCOPE, { type: 'TICKET', amountCents: 2_000, guaranteeCents: 0, serviceFeeCents: 85, totalChargedCents: 2_085 });

  it('el reembolso y el contracargo con el dinero aún en la hucha deshacen la base y la cuota, y devuelven lo cobrado', () => {
    const refund = refundApprovalLines(payin, ORG, 2_085);
    expect(debit(refund, 'INITIATIVE_ESCROW')).toBe(2_000);
    expect(debit(refund, 'KORUM_REVENUE_TICKET_FEE')).toBe(70);
    expect(debit(refund, 'TAX_PAYABLE_VAT')).toBe(15);
    expect(credit(refund, 'REFUNDS_PAYABLE')).toBe(2_085);
    expect(balanced(refund)).toBe(true);

    const chargeback = chargebackLines('IN_ESCROW', payin, ORG, 2_085);
    expect(debit(chargeback, 'TAX_PAYABLE_VAT')).toBe(15);
    expect(credit(chargeback, 'PSP_CLEARING')).toBe(2_085);
    expect(balanced(chargeback)).toBe(true);
  });

  it('lo no gastado de unos vales: vuelve la parte de la gestión que se pagó, partida otra vez con 21/121, y nunca más que la del cobro', () => {
    // 4 vales con 3 gastados: vuelve 1/4 de la hucha (500) y 1/4 de la gestión entera (round(85 / 4) = 21: 17 de base y 4 de cuota).
    const lines = unspentRefundLines(payin, 1, 4);
    expect(lines).toEqual([
      { account: 'INITIATIVE_ESCROW', direction: 'DEBIT', amountCents: 500, ...SCOPE },
      { account: 'KORUM_REVENUE_TICKET_FEE', direction: 'DEBIT', amountCents: 17, organizationId: ORG },
      { account: 'TAX_PAYABLE_VAT', direction: 'DEBIT', amountCents: 4, organizationId: ORG }
    ]);
  });

  it('fuzzing: lo devuelto a quien compró no depende de cómo esté partida la gestión en el libro', () => {
    const random = rng(69);
    for (let i = 0; i < 3_000; i += 1) {
      const quantity = 2 + int(random, 48);
      const unspent = 1 + int(random, quantity - 2);
      const amountCents = quantity * (50 + int(random, 5_000));
      const serviceFeeCents = int(random, 3_000);
      const lines = donationOrTicketPayinLines(SCOPE, { type: 'TICKET', amountCents, guaranteeCents: 0, serviceFeeCents, totalChargedCents: amountCents + serviceFeeCents });
      const refund = unspentRefundLines(lines, unspent, quantity);
      const feeShare = unspentShareCents(serviceFeeCents, unspent, quantity);

      // Lo mismo que antes del Sprint 5.20a: la parte de la hucha más la parte de la gestión que pagó.
      expect(refund.reduce((total, line) => total + line.amountCents, 0)).toBe(unspentShareCents(amountCents, unspent, quantity) + feeShare);
      const base = refund.find((line) => line.account === 'KORUM_REVENUE_TICKET_FEE')?.amountCents ?? 0;
      const vat = refund.find((line) => line.account === 'TAX_PAYABLE_VAT')?.amountCents ?? 0;
      expect(base + vat).toBe(feeShare);
      expect(vat).toBe(vatOf(feeShare));
      expect(base).toBeLessThanOrEqual(credit(lines, 'KORUM_REVENUE_TICKET_FEE'));
      expect(vat).toBeLessThanOrEqual(credit(lines, 'TAX_PAYABLE_VAT'));
      expect(refund.every((line) => line.direction === 'DEBIT' && line.amountCents > 0)).toBe(true);
    }
  });

  it('un cobro anterior al sprint (sin cuota) devuelve su gestión entera de la cuenta de ingreso, como entonces', () => {
    const old: JournalLine[] = [
      { account: 'PSP_CLEARING', direction: 'DEBIT', amountCents: 2_085, organizationId: ORG },
      { account: 'INITIATIVE_ESCROW', direction: 'CREDIT', amountCents: 2_000, ...SCOPE },
      { account: 'KORUM_REVENUE_TICKET_FEE', direction: 'CREDIT', amountCents: 85, organizationId: ORG }
    ];
    expect(vatIncludedFeeOf(old)).toEqual({ baseCents: 85, vatCents: 0, grossCents: 85 });
    expect(unspentRefundLines(old, 1, 4)).toEqual([
      { account: 'INITIATIVE_ESCROW', direction: 'DEBIT', amountCents: 500, ...SCOPE },
      { account: 'KORUM_REVENUE_TICKET_FEE', direction: 'DEBIT', amountCents: 21, organizationId: ORG }
    ]);
  });

  it('la gestión de un cobro sin gestión es 0 aunque el asiento lleve una cuota de otra cosa (el IVA de la gestión de un comercio)', () => {
    const sponsor = sponsorshipPayinLines(SCOPE, { sponsorId: 3, amountCents: 25_000, entityVatCents: 0, feeCents: 3_750, vatCents: 788, totalChargedCents: 29_538, toMatchingPool: false });
    expect(vatIncludedFeeOf(sponsor)).toEqual({ baseCents: 0, vatCents: 0, grossCents: 0 });
  });
});
