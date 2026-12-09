import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { calculateRealRevenueFromLedger } from '@/core/finance/bi-analytics.service';
import { sumRealRevenues } from '@/core/finance/bi-summary';
import { buildBreachReceiptLines, type BreachReceiptData } from '@/core/finance/breach-penalty-receipt';
import {
  BREACH_MAX_CENTS,
  BREACH_MIN_CENTS,
  breachAmountAllowed,
  breachCommissionInvoiceLine,
  breachDebtLines,
  breachDebtSchema,
  breachHasInvoice,
  breachKindFor,
  exemptMisuseCapCents,
  imposedForCapCents
} from '@/core/finance/entity-breach-debt-rules';
import { collectedByAccount, debtAdjustmentLines } from '@/core/finance/entity-debt-rules';
import type { JournalLine } from '@/core/finance/ledger-accounts';
import { calculateBracketFeeCents, type BracketConfig } from '@/core/finance/tco.service';
import { splitVatIncluded } from '@/core/finance/vat';

/**
 * Deuda por incumplimiento que pone el Super-Admin (Sprint 5.20c3, decisiones 196, 213 y 214): lo que se valida, el tipo de cada motivo, el tope de una campaña
 * al 0 %, el asiento con el que nace (comisión con su IVA dentro o penalización sin IVA), su factura, sus ajustes, cómo se cobra, el justificante de la
 * penalización y su lugar en el BI.
 */

const bracket: BracketConfig = { mode: 'FLAT', t1MaxCents: 500_000, t2MaxCents: 1_500_000, ratesBps: { t1: 500, t2: 400, t3: 300 } };
const explanation = 'El dinero de la excursión se usó para pintar el gimnasio, según el acta de la junta del 10 de noviembre.';
const balanced = (lines: readonly JournalLine[]) => {
  const debit = lines.filter((line) => line.direction === 'DEBIT').reduce((sum, line) => sum + line.amountCents, 0);
  const credit = lines.filter((line) => line.direction === 'CREDIT').reduce((sum, line) => sum + line.amountCents, 0);
  return debit === credit;
};

describe('Decisión 196 · lo que manda la consola', () => {
  const valid = { initiativeId: 7, reason: 'EXEMPT_PURPOSE_MISUSE', amountCents: 25_000, explanation, knownDebts: 0 };

  it('admite un motivo de la lista, un importe entre 1 € y 100.000 € y una explicación sin datos personales', () => {
    expect(breachDebtSchema.safeParse(valid).success).toBe(true);
    expect(breachDebtSchema.safeParse({ ...valid, reason: 'OTHER_BREACH' }).success).toBe(true);
    expect(breachDebtSchema.safeParse({ ...valid, amountCents: BREACH_MIN_CENTS }).success).toBe(true);
    expect(breachDebtSchema.safeParse({ ...valid, amountCents: BREACH_MAX_CENTS }).success).toBe(true);
  });

  it('rechaza lo que no es de la lista, importes fuera de rango o con decimales, campos de más y explicaciones con datos personales', () => {
    expect(breachDebtSchema.safeParse({ ...valid, reason: 'LATE' }).success).toBe(false);
    // El tipo no se manda (decisión 214): sale del motivo. Mandarlo, aunque sea el que toca, es un campo de más.
    expect(breachDebtSchema.safeParse({ ...valid, kind: 'COMMISSION' }).success).toBe(false);
    expect(breachDebtSchema.safeParse({ ...valid, reason: 'OTHER_BREACH', kind: 'COMMISSION' }).success).toBe(false);
    expect(breachDebtSchema.safeParse({ ...valid, amountCents: BREACH_MIN_CENTS - 1 }).success).toBe(false);
    expect(breachDebtSchema.safeParse({ ...valid, amountCents: BREACH_MAX_CENTS + 1 }).success).toBe(false);
    expect(breachDebtSchema.safeParse({ ...valid, amountCents: 100.5 }).success).toBe(false);
    // Cuántas deudas veía quien la pone: obligatorio, entero y razonable (un reintento no pone dos veces la misma).
    // Un id de iniciativa por encima del tope de un Int de la base es INVALID, no un error del servidor (auditoría antifraude del 5.20c3).
    expect(breachDebtSchema.safeParse({ ...valid, initiativeId: 2_147_483_647 }).success).toBe(true);
    expect(breachDebtSchema.safeParse({ ...valid, initiativeId: 2_147_483_648 }).success).toBe(false);
    expect(breachDebtSchema.safeParse({ ...valid, knownDebts: undefined }).success).toBe(false);
    expect(breachDebtSchema.safeParse({ ...valid, knownDebts: -1 }).success).toBe(false);
    expect(breachDebtSchema.safeParse({ ...valid, knownDebts: 1.5 }).success).toBe(false);
    expect(breachDebtSchema.safeParse({ ...valid, knownDebts: 1_001 }).success).toBe(false);
    expect(breachDebtSchema.safeParse({ ...valid, organizationId: 'OTRA' }).success).toBe(false);
    expect(breachDebtSchema.safeParse({ ...valid, explanation: 'Corto' }).success).toBe(false);
    expect(breachDebtSchema.safeParse({ ...valid, explanation: `${explanation} Escribid a tesoreria@ampa.example.` }).success).toBe(false);
  });
});

describe('Decisión 214 · cada motivo, su tipo', () => {
  it('el dinero de una campaña al 0 % en otro destino es la comisión que correspondía (con factura); otro incumplimiento, una penalización (sin ella)', () => {
    expect(breachKindFor('EXEMPT_PURPOSE_MISUSE')).toBe('COMMISSION');
    expect(breachKindFor('OTHER_BREACH')).toBe('PENALTY');
    expect(breachHasInvoice(breachKindFor('EXEMPT_PURPOSE_MISUSE'))).toBe(true);
    expect(breachHasInvoice(breachKindFor('OTHER_BREACH'))).toBe(false);
  });
});

describe('Decisión 213 · tope de una campaña al 0 %', () => {
  it('es la comisión de su tramo sobre todo lo recaudado, sin exento ni beca, menos lo ya puesto por esa campaña', () => {
    const commission = calculateBracketFeeCents(300_000, 0, bracket).feeCents;
    expect(commission).toBe(15_000);
    expect(exemptMisuseCapCents({ raisedCents: 300_000, claimedCents: 0, bracket, alreadyImposedCents: 0 })).toEqual({ commissionCents: 15_000, capCents: 15_000 });
    expect(exemptMisuseCapCents({ raisedCents: 300_000, claimedCents: 0, bracket, alreadyImposedCents: 10_000 })).toEqual({ commissionCents: 15_000, capCents: 5_000 });
  });

  it('resta lo que KORUM sigue reclamando tras un contracargo de esa campaña (N80): la entidad ya lo devuelve', () => {
    const kept = calculateBracketFeeCents(290_000, 0, bracket).feeCents;
    expect(exemptMisuseCapCents({ raisedCents: 300_000, claimedCents: 10_000, bracket, alreadyImposedCents: 0 })).toEqual({ commissionCents: kept, capCents: kept });
    expect(exemptMisuseCapCents({ raisedCents: 300_000, claimedCents: 10_000, bracket, alreadyImposedCents: 1_000 }).capCents).toBe(kept - 1_000);
    // Lo reclamado nunca deja lo recaudado en negativo.
    expect(exemptMisuseCapCents({ raisedCents: 5_000, claimedCents: 9_000, bracket, alreadyImposedCents: 0 })).toEqual({ commissionCents: 0, capCents: 0 });
    expect(() => exemptMisuseCapCents({ raisedCents: 300_000, claimedCents: 0.5, bracket, alreadyImposedCents: 0 })).toThrow();
  });

  it('nunca es negativo y sin nada recaudado no hay tope que repartir', () => {
    expect(exemptMisuseCapCents({ raisedCents: 300_000, claimedCents: 0, bracket, alreadyImposedCents: 20_000 }).capCents).toBe(0);
    expect(exemptMisuseCapCents({ raisedCents: 0, claimedCents: 0, bracket, alreadyImposedCents: 0 })).toEqual({ commissionCents: 0, capCents: 0 });
  });

  it('lo perdonado deja de contar y lo que se deja de reclamar sigue contando', () => {
    expect(imposedForCapCents([])).toBe(0);
    expect(imposedForCapCents([{ originalCents: 10_000, forgivenCents: 4_000 }, { originalCents: 3_000, forgivenCents: 0 }])).toBe(9_000);
    expect(imposedForCapCents([{ originalCents: 10_000, forgivenCents: 10_000 }])).toBe(0);
  });

  it('en una campaña al 0 % el importe no pasa del tope; en otro incumplimiento, lo justifica la explicación', () => {
    expect(breachAmountAllowed('EXEMPT_PURPOSE_MISUSE', 15_000, 15_000)).toBe(true);
    expect(breachAmountAllowed('EXEMPT_PURPOSE_MISUSE', 15_001, 15_000)).toBe(false);
    expect(breachAmountAllowed('EXEMPT_PURPOSE_MISUSE', 100, null)).toBe(false);
    expect(breachAmountAllowed('OTHER_BREACH', BREACH_MAX_CENTS, null)).toBe(true);
  });
});

describe('Decisión 196 · el asiento, la factura y el justificante', () => {
  it('la comisión que correspondía lleva su IVA dentro (21/121) y su factura cuadra con el asiento', () => {
    const lines = breachDebtLines({ kind: 'COMMISSION', organizationId: 'ORG', amountCents: 12_100 });
    expect(lines).toEqual([
      { account: 'ORG_BREACH_RECEIVABLE', direction: 'DEBIT', amountCents: 12_100, organizationId: 'ORG' },
      { account: 'KORUM_REVENUE_BRACKET', direction: 'CREDIT', amountCents: 10_000, organizationId: 'ORG' },
      { account: 'TAX_PAYABLE_VAT', direction: 'CREDIT', amountCents: 2_100, organizationId: 'ORG' }
    ]);
    expect(balanced(lines)).toBe(true);
    expect(breachCommissionInvoiceLine(12_100)).toEqual({ kind: 'BRACKET_FEE', baseAmountCents: 10_000, taxRateBps: 2_100, taxAmountCents: 2_100, totalAmountCents: 12_100 });
    expect(breachHasInvoice('COMMISSION')).toBe(true);
  });

  it('la penalización es una indemnización: sin IVA ni factura', () => {
    const lines = breachDebtLines({ kind: 'PENALTY', organizationId: 'ORG', amountCents: 50_000 });
    expect(lines).toEqual([
      { account: 'ORG_BREACH_RECEIVABLE', direction: 'DEBIT', amountCents: 50_000, organizationId: 'ORG' },
      { account: 'KORUM_REVENUE_PENALTY', direction: 'CREDIT', amountCents: 50_000, organizationId: 'ORG' }
    ]);
    expect(lines.some((line) => line.account === 'TAX_PAYABLE_VAT')).toBe(false);
    expect(breachHasInvoice('PENALTY')).toBe(false);
    expect(breachHasInvoice(null)).toBe(false);
  });

  it('no nace una deuda de 0 € ni con un importe que no es un entero seguro', () => {
    expect(() => breachDebtLines({ kind: 'PENALTY', organizationId: 'ORG', amountCents: 0 })).toThrow(RangeError);
    expect(() => breachDebtLines({ kind: 'COMMISSION', organizationId: 'ORG', amountCents: 1.5 })).toThrow();
  });

  it('cada importe cuadra al céntimo en cualquier cantidad (base + cuota = total)', () => {
    for (let cents = BREACH_MIN_CENTS; cents < 40_000; cents += 137) {
      const lines = breachDebtLines({ kind: 'COMMISSION', organizationId: 'ORG', amountCents: cents });
      expect(balanced(lines)).toBe(true);
      const invoice = breachCommissionInvoiceLine(cents);
      expect(invoice.baseAmountCents + invoice.taxAmountCents).toBe(cents);
      expect(invoice.taxAmountCents).toBe(splitVatIncluded(cents).vatCents);
    }
  });
});

describe('Decisión 196 · ajustes del Super-Admin y cobro', () => {
  it('perdonar una penalización deshace su ingreso, sin IVA ni rectificativa', () => {
    const lines = debtAdjustmentLines({ origin: 'BREACH', breachKind: 'PENALTY', writtenOff: false, organizationId: 'ORG', amountCents: 2_000, forgiven: [] });
    expect(lines).toEqual([
      { account: 'KORUM_REVENUE_PENALTY', direction: 'DEBIT', amountCents: 2_000, organizationId: 'ORG' },
      { account: 'ORG_BREACH_RECEIVABLE', direction: 'CREDIT', amountCents: 2_000, organizationId: 'ORG' }
    ]);
    expect(() => debtAdjustmentLines({ origin: 'BREACH', breachKind: 'PENALTY', writtenOff: false, organizationId: 'ORG', amountCents: 2_000, forgiven: [{ kind: 'BRACKET_FEE', baseAmountCents: 1_653, taxAmountCents: 347, totalAmountCents: 2_000 }] })).toThrow(RangeError);
  });

  it('perdonar la comisión que correspondía deshace su base y su cuota, como su rectificativa', () => {
    const lines = debtAdjustmentLines({ origin: 'BREACH', breachKind: 'COMMISSION', writtenOff: false, organizationId: 'ORG', amountCents: 2_000, forgiven: [{ kind: 'BRACKET_FEE', baseAmountCents: 1_653, taxAmountCents: 347, totalAmountCents: 2_000 }] });
    expect(lines).toEqual([
      { account: 'KORUM_REVENUE_BRACKET', direction: 'DEBIT', amountCents: 1_653, organizationId: 'ORG' },
      { account: 'TAX_PAYABLE_VAT', direction: 'DEBIT', amountCents: 347, organizationId: 'ORG' },
      { account: 'ORG_BREACH_RECEIVABLE', direction: 'CREDIT', amountCents: 2_000, organizationId: 'ORG' }
    ]);
  });

  it('dejar de reclamar cualquiera de las dos es una pérdida de KORUM, y lo cobrado de una liquidación sale de su propia cuenta', () => {
    for (const breachKind of ['COMMISSION', 'PENALTY'] as const) {
      expect(debtAdjustmentLines({ origin: 'BREACH', breachKind, writtenOff: true, organizationId: 'ORG', amountCents: 900, forgiven: [] })).toEqual([
        { account: 'ORG_DEBT_WRITE_OFFS', direction: 'DEBIT', amountCents: 900, organizationId: 'ORG' },
        { account: 'ORG_BREACH_RECEIVABLE', direction: 'CREDIT', amountCents: 900, organizationId: 'ORG' }
      ]);
    }
    expect(collectedByAccount([{ origin: 'BREACH', cents: 700 }, { origin: 'REFUND_CHARGE', cents: 300 }, { origin: 'BREACH', cents: 100 }])).toEqual({ ORG_CHARGES_RECEIVABLE: 300, ORG_CLAIMS_RECEIVABLE: 0, ORG_BREACH_RECEIVABLE: 800 });
  });
});

describe('Decisión 196 · justificante de la penalización', () => {
  const data: BreachReceiptData = {
    reference: 'DE-12',
    issuerName: 'KORUM Plataforma S.L.',
    issuerTaxId: 'B00000000',
    entityName: 'AMPA Colegio Sol',
    legalName: 'Asociación de Familias del Colegio Sol',
    initiativeTitle: 'Excursión a la granja',
    walletEscrowId: 'WLT-ESC-012',
    reason: 'El dinero de una campaña al 0 % no fue al destino declarado',
    explanation: `${explanation}\nSe pidió el justificante dos veces.`,
    amountCents: 15_000,
    outstandingCents: 9_000,
    noticeAt: new Date('2026-12-05T11:00:00Z'),
    dueAt: new Date('2027-01-04T22:59:00Z'),
    generatedAt: new Date('2026-12-06T09:30:00Z'),
    locale: 'es'
  };
  const messages = JSON.parse(readFileSync(path.join(process.cwd(), 'messages', 'es.json'), 'utf8')) as { panel: { payouts: { debts: { receipt: Record<string, unknown> } } } };
  const t = (key: string, values?: Record<string, string>) => {
    let node: unknown = messages.panel.payouts.debts.receipt;
    for (const part of key.split('.')) node = (node as Record<string, unknown>)[part];
    if (typeof node !== 'string') throw new Error(`Falta panel.payouts.debts.receipt.${key}`);
    return node.replace(/\{(\w+)\}/g, (_, name: string) => values?.[name] ?? `{${name}}`);
  };

  it('dice quién la pone, a quién, por qué iniciativa y motivo, cuánto, que no lleva IVA, el plazo, lo pendiente y la explicación entera', () => {
    const text = buildBreachReceiptLines(data, t)
      .map((line) => line.text)
      .join('\n');
    expect(text).toContain('Justificante de penalización');
    expect(text).toContain('Referencia: DE-12');
    expect(text).toContain('KORUM Plataforma S.L. (B00000000)');
    expect(text).toContain('Asociación de Familias del Colegio Sol');
    expect(text).toContain('Excursión a la granja (WLT-ESC-012)');
    expect(text).toMatch(/Importe: 150,00\s€/);
    expect(text).toContain('IVA: no sujeta');
    expect(text).toMatch(/Pendiente hoy: 90,00\s€/);
    expect(text).toContain('4 de enero de 2027');
    expect(text).toContain('Se pidió el justificante dos veces.');
    expect(text).not.toMatch(/\{\w+\}/);
  });
});

describe('Decisión 196 · las penalizaciones en el BI', () => {
  it('suman al neto real en su propia línea, fuera de las 6 fuentes; la comisión que correspondía va a la de los tramos', () => {
    const real = calculateRealRevenueFromLedger([
      { account: 'KORUM_REVENUE_BRACKET', balanceCents: 10_000 },
      { account: 'KORUM_REVENUE_PENALTY', balanceCents: 5_000 },
      { account: 'GATEWAY_FEES_EXPENSE', balanceCents: 400 },
      { account: 'ORG_DEBT_WRITE_OFFS', balanceCents: 1_000 }
    ]);
    expect(real.sourcesTotalCents).toBe(10_000);
    expect(real.penaltiesCents).toBe(5_000);
    expect(real.netRevenueCents).toBe(10_000 - 400 - 1_000 + 5_000);
    const total = sumRealRevenues([real, { ...real, penaltiesCents: undefined }]);
    expect(total.penaltiesCents).toBe(5_000);
    expect(total.netRevenueCents).toBe(real.netRevenueCents * 2 - 5_000);
  });
});
