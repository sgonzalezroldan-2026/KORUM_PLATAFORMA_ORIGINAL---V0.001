import { describe, expect, it } from 'vitest';
import { payoutInvoiceLines, selfBoostDiscountLine, totalsOf } from '@/core/finance/invoice-lines';
import { validateJournal } from '@/core/finance/ledger-validation';
import { payoutApprovalLines } from '@/core/finance/payment-journals';
import { armRejection, disarmRejection, grossCovering, missingToGoal, selfBoostAtClose, selfBoostCapCents } from '@/core/finance/self-boost';
import { splitVatIncluded, withoutVat } from '@/core/finance/vat';
import { NO_DEBT, payoutFigures } from '@/core/payouts/campaign-payout-rules';

/**
 * Sprint 5.21 · el Auto-Impulso como bonificación comercial sobre la comisión de KORUM (decisiones 81 y 236 a 240; QA-PAY15 y QA-FIN09). Aquí, las reglas puras:
 * el tope, la matriz de casos del promotor, qué pasa al cerrar, la factura y el asiento de la liquidación. El recorrido con la base de datos está en
 * `tests/integration/self-boost-discount.spec.ts`.
 */

const NOW = new Date('2026-12-10T10:00:00Z');
const ORG = 'org-autoimpulso';
const SCOPE = { organizationId: ORG, initiativeId: 21 };
/** Comisión de 350,00 € con el IVA dentro y una línea de pasarela con su IVA encima y sin cubrir: KORUM no paga nada de PAYCOMET en ella (P = 0). */
const TERMS = { format: 'BUDGET' as 'BUDGET' | 'TICKETING', bracketFeeCents: 35_000, gatewayFeeCents: 0, gatewayVatOnTop: true, absorbsGatewayCostByKorum: false };
/** KORUM cubre 50,00 € de PAYCOMET (decisión 174, línea publicada con el IVA dentro): P = 50,00 €. */
const COVERED = { ...TERMS, gatewayFeeCents: 5_000, gatewayVatOnTop: false, absorbsGatewayCostByKorum: true };
const OPEN = { ...TERMS, status: 'FUNDRAISING' as const, closesAt: new Date('2026-12-20T22:59:00Z'), selfBoostArmedAt: null };

describe('QA-PAY15 · tope de la bonificación (decisión 81): nunca más que la comisión menos lo que KORUM paga de PAYCOMET con su IVA', () => {
  it('el importe con el IVA dentro que cubre un coste: su base nunca queda por debajo y un céntimo menos ya no llega', () => {
    expect(grossCovering(0)).toBe(0);
    expect(grossCovering(5_000)).toBe(6_050);
    for (const cost of [1, 7, 99, 260, 1_364, 2_478, 5_000, 123_457]) {
      const gross = grossCovering(cost);
      expect(withoutVat(gross), `coste ${cost}`).toBeGreaterThanOrEqual(cost);
      expect(withoutVat(gross - 1), `coste ${cost}`).toBeLessThan(cost);
    }
  });

  it('sin coste de PAYCOMET para KORUM, el tope es la comisión entera; con 50,00 €, 350,00 − 60,50 = 289,50 €', () => {
    expect(selfBoostCapCents(TERMS)).toBe(35_000);
    expect(selfBoostCapCents(COVERED)).toBe(28_950);
    // Lo publicado con el IVA dentro y sin cubrir: KORUM asume la cuota de la línea (1.364 de 7.860), así que la comisión que queda la paga con su IVA.
    expect(selfBoostCapCents({ ...TERMS, gatewayFeeCents: 7_860, gatewayVatOnTop: false })).toBe(35_000 - 1_650);
    // Sin comisión que la cubra, no hay sitio.
    expect(selfBoostCapCents({ ...COVERED, bracketFeeCents: 6_050 })).toBe(0);
    expect(selfBoostCapCents({ ...COVERED, bracketFeeCents: 3_000 })).toBe(0);
    // En una taquilla o una venta de vales no hay comisión por tramos sobre la que bonificar (decisión 33).
    expect(selfBoostCapCents({ ...TERMS, format: 'TICKETING' })).toBe(0);
  });
});

describe('QA-PAY15 · la matriz de casos del promotor, al cerrar la campaña en su fecha (decisión 239)', () => {
  const close = (terms: typeof TERMS, raisedCents: number, armed = true, suspended = false) => selfBoostAtClose({ ...terms, armed, suspended, goalCents: 1_000_000, raisedCents });

  it('caso 1 · comisión 350 €, faltan 300 €, P = 0: se aplica; la entidad recibe 9.650 € y la factura de la comisión queda en 50,00 € (41,32 € + 8,68 € de IVA)', () => {
    expect(close(TERMS, 970_000)).toEqual({ kind: 'APPLY', amountCents: 30_000, capCents: 35_000 });
    const figures = payoutFigures({ ...TERMS, raisedCents: 970_000, goalCents: 1_000_000, selfBoostCents: 30_000, maintFeeCents: 0, bracketRateAppliedBps: 0, overGoalCents: 0, overGoalGatewayCents: 0, entityChargeCents: 0, debt: NO_DEBT });
    expect(figures).toMatchObject({ netPaidCents: 965_000, korumFeeSettledCents: 5_000, selfBoostCents: 30_000, gatewayInGoalCents: 0 });
    const lines = payoutInvoiceLines({ bracketFeeCents: 35_000, selfBoostCents: 30_000, maintFeeCents: 0, gatewayInGoalCents: 0 });
    expect(lines.map((line) => line.kind)).toEqual(['BRACKET_FEE', 'SELF_BOOST_DISCOUNT']);
    expect(lines[0]).toMatchObject({ baseAmountCents: 28_926, taxAmountCents: 6_074, totalAmountCents: 35_000 });
    expect(lines[1]).toMatchObject({ baseAmountCents: 4_132 - 28_926, taxAmountCents: 868 - 6_074, totalAmountCents: -30_000, taxRateBps: 2_100 });
    expect(totalsOf(lines)).toEqual({ baseAmountCents: 4_132, taxAmountCents: 868, totalAmountCents: 5_000 });
  });

  it('caso 2 · faltan 350 €, P = 0: se aplica la comisión entera; sin nada más que cobrar no hay factura (nada que facturar)', () => {
    expect(close(TERMS, 965_000)).toEqual({ kind: 'APPLY', amountCents: 35_000, capCents: 35_000 });
    expect(payoutInvoiceLines({ bracketFeeCents: 35_000, selfBoostCents: 35_000, maintFeeCents: 0, gatewayInGoalCents: 0 })).toEqual([]);
    // Con mantenimiento o pasarela retenidos, la factura existe: la comisión entera, la bonificación que la deja a 0 y lo demás.
    const withMaint = payoutInvoiceLines({ bracketFeeCents: 35_000, selfBoostCents: 35_000, maintFeeCents: 2_500, gatewayInGoalCents: 0 });
    expect(withMaint.map((line) => line.kind)).toEqual(['BRACKET_FEE', 'SELF_BOOST_DISCOUNT', 'MAINTENANCE_FEE']);
    expect(totalsOf(withMaint).totalAmountCents).toBe(2_500);
  });

  it('caso 3 · faltan 350,01 €, P = 0: pasa del tope y la campaña vence como siempre', () => {
    expect(close(TERMS, 964_999)).toEqual({ kind: 'OVER_CAP', gapCents: 35_001, capCents: 35_000 });
  });

  it('caso 4 · P = 50 €: faltan 289,50 € y se aplica; faltan 300 € y vence', () => {
    expect(close(COVERED, 971_050)).toEqual({ kind: 'APPLY', amountCents: 28_950, capCents: 28_950 });
    expect(close(COVERED, 970_000)).toEqual({ kind: 'OVER_CAP', gapCents: 30_000, capCents: 28_950 });
  });

  it('si las familias llegan al 100 % no se aplica nada; sin armar, nada; con la campaña suspendida, vence como siempre', () => {
    expect(close(TERMS, 1_000_000)).toEqual({ kind: 'GOAL_MET' });
    expect(close(TERMS, 1_200_000)).toEqual({ kind: 'GOAL_MET' });
    expect(close(TERMS, 970_000, false)).toEqual({ kind: 'NOT_ARMED' });
    expect(close(TERMS, 970_000, true, true)).toEqual({ kind: 'SUSPENDED', gapCents: 30_000, capCents: 35_000 });
    expect(close({ ...TERMS, format: 'TICKETING' }, 970_000)).toEqual({ kind: 'NOT_ARMED' });
    expect(missingToGoal(1_000_000, 1_200_000)).toBe(0);
  });
});

describe('QA-PAY15 · la liquidación con la bonificación: el asiento abona la comisión rebajada y la factura cuadra con él al céntimo', () => {
  it('lo que sale de la hucha (lo recaudado) = proyecto + comisión rebajada + mantenimiento + pasarela, y la factura suma lo mismo que las cuentas de KORUM', () => {
    const initiative = { ...TERMS, gatewayFeeCents: 9_420, raisedCents: 968_000, goalCents: 1_000_000, selfBoostCents: 32_000, maintFeeCents: 2_500, bracketRateAppliedBps: 0, overGoalCents: 0, overGoalGatewayCents: 0, entityChargeCents: 0, debt: NO_DEBT };
    const figures = payoutFigures(initiative);
    // La entidad recibe lo mismo que si las familias hubieran llegado a la meta.
    expect(figures.netPaidCents).toBe(1_000_000 - 35_000 - 2_500 - 9_420);
    const journal = payoutApprovalLines(SCOPE, { raisedCents: 968_000, netPaidCents: figures.netPaidCents, bracketFeeCents: 35_000 - 32_000, maintFeeCents: 2_500, gatewayInGoalCents: figures.gatewayInGoalCents, entityChargeDeductedCents: 0, debtCollected: { ORG_CHARGES_RECEIVABLE: 0, ORG_CLAIMS_RECEIVABLE: 0, ORG_BREACH_RECEIVABLE: 0 } });
    expect(() => validateJournal({ idempotencyKey: 'test:autoimpulso', kind: 'PAYOUT_APPROVAL', description: 'Liquidación con bonificación', organizationId: ORG, initiativeId: SCOPE.initiativeId, lines: journal })).not.toThrow();
    // Nada sale de KORUM hacia la hucha: ni gasto promocional ni aportación.
    expect(journal.some((line) => line.account === 'AUTO_BOOST_EXPENSE')).toBe(false);
    const credited = (account: string) => journal.filter((line) => line.account === account && line.direction === 'CREDIT').reduce((sum, line) => sum + line.amountCents, 0);
    const totals = totalsOf(payoutInvoiceLines({ bracketFeeCents: 35_000, selfBoostCents: 32_000, maintFeeCents: 2_500, gatewayInGoalCents: figures.gatewayInGoalCents }));
    expect(totals.taxAmountCents).toBe(credited('TAX_PAYABLE_VAT'));
    expect(totals.baseAmountCents).toBe(credited('KORUM_REVENUE_BRACKET') + credited('KORUM_REVENUE_MAINTENANCE') + credited('GATEWAY_FEES_RECOVERED'));
    expect(totals.totalAmountCents).toBe(figures.korumFeeSettledCents + figures.gatewayInGoalCents);
  });

  it('la línea de la bonificación es la diferencia, base con base y cuota con cuota, para cualquier importe; nunca más que la comisión ni 0', () => {
    for (const [fee, boost] of [[35_000, 1], [35_000, 34_999], [12_345, 6_789], [1, 1], [999_999, 500_000]] as const) {
      const line = selfBoostDiscountLine(fee, boost);
      const whole = splitVatIncluded(fee);
      const kept = splitVatIncluded(fee - boost);
      expect(line.baseAmountCents + whole.baseCents).toBe(kept.baseCents);
      expect(line.taxAmountCents + whole.vatCents).toBe(kept.vatCents);
      expect(line.baseAmountCents + line.taxAmountCents).toBe(-boost);
    }
    expect(() => selfBoostDiscountLine(35_000, 35_001)).toThrow(RangeError);
    expect(() => selfBoostDiscountLine(35_000, 0)).toThrow(RangeError);
    expect(() => payoutFigures({ ...TERMS, raisedCents: 0, goalCents: 0, selfBoostCents: 35_001, maintFeeCents: 0, bracketRateAppliedBps: 0, overGoalCents: 0, overGoalGatewayCents: 0, entityChargeCents: 0, debt: NO_DEBT })).toThrow(RangeError);
  });
});

describe('QA-PAY15 · armarlo y desarmarlo, en silencio (decisión 239)', () => {
  it('se arma en una campaña con presupuesto que recauda, antes de su fecha y con sitio para una bonificación', () => {
    expect(armRejection(OPEN, NOW)).toBeNull();
    expect(armRejection({ ...OPEN, format: 'TICKETING' }, NOW)).toBe('NOT_BUDGET');
    expect(armRejection({ ...OPEN, closesAt: NOW }, NOW)).toBe('PAST_DEADLINE');
    expect(armRejection({ ...OPEN, selfBoostArmedAt: NOW }, NOW)).toBe('ALREADY_ARMED');
    expect(armRejection({ ...OPEN, bracketFeeCents: 0 }, NOW)).toBe('NO_ROOM');
  });

  it.each(['BUDGETING', 'GOAL_REACHED', 'EXPIRED', 'RESIZE_VOTING', 'REFUNDING', 'REFUNDED', 'CANCELLED'] as const)('una campaña en %s no se arma ni se desarma', (status) => {
    expect(armRejection({ ...OPEN, status }, NOW)).toBe('NOT_FUNDRAISING');
    expect(disarmRejection({ status, closesAt: OPEN.closesAt, selfBoostArmedAt: NOW }, NOW)).toBe('NOT_FUNDRAISING');
  });

  it('se desarma mientras recaude y antes de su fecha, si está armado: llegada la fecha decide la tarea de vencimiento', () => {
    expect(disarmRejection({ status: 'FUNDRAISING', closesAt: OPEN.closesAt, selfBoostArmedAt: NOW }, NOW)).toBeNull();
    expect(disarmRejection({ status: 'FUNDRAISING', closesAt: OPEN.closesAt, selfBoostArmedAt: null }, NOW)).toBe('NOT_ARMED');
    expect(disarmRejection({ status: 'FUNDRAISING', closesAt: NOW, selfBoostArmedAt: NOW }, NOW)).toBe('PAST_DEADLINE');
  });
});
