import { describe, expect, it } from 'vitest';
import {
  collectedByAccount,
  DEBT_RULE_KEYS,
  debtCarriesInvoice,
  debtIsInvoiced,
  debtSourceReference,
  DEBT_RULE_LIMITS,
  debtAdjustmentLines,
  debtBlocksPublishing,
  debtCollection,
  debtDueAt,
  debtFullCollectionBaseAt,
  debtReference,
  debtRulesFromColumns,
  debtRulesSchema,
  debtRulesStricter,
  debtStage,
  DEFAULT_DEBT_RULES,
  displayedDebtStage,
  dueDebtNotice,
  extendedDueAt,
  forgivenInvoiceLines,
  forgivenLines,
  fullCollectionAt,
  fullCollectionShownFrom,
  governingDebt,
  invalidDebtRuleFields,
  NO_DEBT_COLLECTION,
  ownDebtRules,
  remainingInvoiceLines,
  sameDebtRules,
  type DebtRules,
  type OutstandingDebt,
  type RectifiableLine
} from '@/core/finance/entity-debt-rules';
import { splitVatIncluded } from '@/core/finance/vat';

/**
 * Deudas de la entidad con KORUM (Sprint 5.20c, decisiones 190 a 194): plazo y etapas, cuánto se descuenta de cada liquidación (lo pequeño entero, el porcentaje
 * de su etapa o lo mayor de los dos, la más antigua primero), qué aviso toca cada día, cuándo bloquea publicar, los umbrales del motor de reglas y lo que el
 * Super-Admin rebaja o deja de reclamar (con su rectificativa y su asiento).
 */

const at = (iso: string) => new Date(iso);
const rules: DebtRules = { ...DEFAULT_DEBT_RULES };
// Aviso el 4 de diciembre a mediodía: el plazo (30 días) termina el 3 de enero a las 23:59 de España (22:59 UTC en invierno), como el cierre de las campañas,
// y el cobro entero empieza 30 días
// después (60 desde el aviso).
const noticeAt = at('2026-12-04T11:00:00Z');
const dueAt = debtDueAt(noticeAt, rules);
const terms = { noticeAt, originalDueAt: dueAt, originalFullCollectionAt: debtFullCollectionBaseAt(noticeAt, rules), dueAt };
const debt = (id: number, outstandingCents: number, notice: Date = noticeAt, origin: OutstandingDebt['origin'] = 'REFUND_CHARGE'): OutstandingDebt => ({
  id,
  origin,
  outstandingCents,
  noticeAt: notice,
  originalDueAt: debtDueAt(notice, rules),
  originalFullCollectionAt: debtFullCollectionBaseAt(notice, rules),
  dueAt: debtDueAt(notice, rules)
});

describe('Decisión 191 · plazo y etapas de una deuda', () => {
  it('el plazo termina a las 23:59 de España del día 30 desde el aviso, y el cobro entero el día 60', () => {
    expect(dueAt.toISOString()).toBe('2027-01-03T22:59:00.000Z');
    expect(fullCollectionAt(terms).toISOString()).toBe('2027-02-02T22:59:00.000Z');
    // Lo que se enseña es el primer día en que se cobra entera: el 3 de febrero (las 0:00 de España).
    expect(fullCollectionShownFrom(fullCollectionAt(terms)).toISOString()).toBe('2027-02-02T23:00:00.000Z');
    // También con el horario de verano: un plazo que acaba el 15 de junio se enseña desde el 16.
    expect(fullCollectionShownFrom(extendedDueAt('2027-06-15')!).toISOString()).toBe('2027-06-15T22:00:00.000Z');
    expect(debtReference(12)).toBe('DE-12');
  });

  it('en plazo hasta el último milisegundo, vencida después y entera desde el día 60', () => {
    expect(debtStage(terms, dueAt)).toBe('IN_TERM');
    expect(debtStage(terms, new Date(dueAt.getTime() + 1))).toBe('OVERDUE');
    const full = fullCollectionAt(terms);
    expect(debtStage(terms, full)).toBe('OVERDUE');
    expect(debtStage(terms, new Date(full.getTime() + 1))).toBe('FULL');
  });

  it('un plazo ampliado por el Super-Admin termina a las 23:59 de ese día y mueve con él el cobro entero', () => {
    const extended = extendedDueAt('2027-02-15');
    expect(extended?.toISOString()).toBe('2027-02-15T22:59:00.000Z');
    // 43 días más de plazo (del 3 de enero al 15 de febrero): el cobro entero pasa del 2 de febrero al 17 de marzo.
    expect(fullCollectionAt({ ...terms, dueAt: extended! }).toISOString()).toBe('2027-03-17T22:59:00.000Z');
    expect(extendedDueAt('2027-02-30')).toBeNull();
  });

  it('decisión 199: el día del cobro entero se fija al nacer y cambiar el motor de reglas no lo mueve en las deudas que ya existen', () => {
    // Nace con 60 días: el cobro entero, el 2 de febrero a las 23:59 de España.
    expect(debtFullCollectionBaseAt(noticeAt, rules).toISOString()).toBe('2027-02-02T22:59:00.000Z');
    // Una deuda nacida con el motor a 90 días conserva su día aunque después el motor baje a 40: la etapa se lee de lo guardado, sin el motor.
    const bornWith90 = { ...terms, originalFullCollectionAt: debtFullCollectionBaseAt(noticeAt, { fullCollectionDays: 90 }) };
    expect(fullCollectionAt(bornWith90).toISOString()).toBe('2027-03-04T22:59:00.000Z');
    expect(debtStage(bornWith90, at('2027-02-20T10:00:00Z'))).toBe('OVERDUE');
    // Si lo guardado quedara antes del plazo de hoy, empieza al vencer, nunca antes.
    const early = { ...terms, originalFullCollectionAt: new Date(dueAt.getTime() - 86_400_000) };
    expect(fullCollectionAt(early).toISOString()).toBe(dueAt.toISOString());
    expect(debtStage(early, new Date(dueAt.getTime() + 1))).toBe('FULL');
  });
});

describe('Decisión 192 · solo bloquea publicar una deuda vencida, viva y sin el bloqueo levantado', () => {
  const after = new Date(dueAt.getTime() + 1);
  it.each([
    ['en plazo', { dueAt, settledAt: null, publishBlockLiftedAt: null }, dueAt, false],
    ['vencida', { dueAt, settledAt: null, publishBlockLiftedAt: null }, after, true],
    ['vencida con el bloqueo levantado', { dueAt, settledAt: null, publishBlockLiftedAt: after }, after, false],
    ['saldada', { dueAt, settledAt: after, publishBlockLiftedAt: null }, after, false]
  ])('%s', (_label, row, now, blocks) => {
    expect(debtBlocksPublishing(row, now)).toBe(blocks);
  });
});

describe('Decisión 191 · cuánto descuenta cada liquidación', () => {
  const inTerm = at('2026-12-10T10:00:00Z');
  const overdue = at('2027-01-10T10:00:00Z');
  const full = at('2027-02-10T10:00:00Z');

  it('sin deudas no se descuenta nada', () => {
    expect(debtCollection(100_000, [], inTerm, rules)).toBe(NO_DEBT_COLLECTION);
    expect(debtCollection(100_000, [debt(1, 0)], inTerm, rules)).toBe(NO_DEBT_COLLECTION);
  });

  it('una deuda pequeña (hasta 100 €) se cobra entera, aunque pase del porcentaje de su etapa', () => {
    expect(debtCollection(20_000, [debt(1, 8_000)], inTerm, rules)).toEqual({ collectedCents: 8_000, stage: 'IN_TERM', fullDeduction: false, allocations: [{ debtId: 1, origin: 'REFUND_CHARGE', cents: 8_000 }] });
  });

  it('una deuda que cabe en el 25 % de lo que recibe la entidad se cobra entera', () => {
    expect(debtCollection(100_000, [debt(1, 15_000)], inTerm, rules).collectedCents).toBe(15_000);
  });

  it('si no cabe, lo mayor entre el importe pequeño y el porcentaje: el 25 % en plazo', () => {
    expect(debtCollection(100_000, [debt(1, 90_000)], inTerm, rules).collectedCents).toBe(25_000);
    // Con poco que recibir manda el importe pequeño: de 120 € se descuentan 100 € y la entidad recibe 20 €.
    expect(debtCollection(12_000, [debt(1, 50_000)], inTerm, rules).collectedCents).toBe(10_000);
  });

  it('nunca se descuenta más de lo que recibiría la entidad', () => {
    expect(debtCollection(5_000, [debt(1, 50_000)], inTerm, rules).collectedCents).toBe(5_000);
    expect(debtCollection(0, [debt(1, 50_000)], inTerm, rules)).toEqual({ collectedCents: 0, stage: 'IN_TERM', fullDeduction: false, allocations: [] });
  });

  it('vencida, el 50 %; desde el día 60, todo lo que haga falta', () => {
    expect(debtCollection(100_000, [debt(1, 90_000)], overdue, rules)).toMatchObject({ collectedCents: 50_000, stage: 'OVERDUE' });
    expect(debtCollection(100_000, [debt(1, 90_000)], full, rules)).toMatchObject({ collectedCents: 90_000, stage: 'FULL' });
    expect(debtCollection(100_000, [debt(1, 150_000)], full, rules)).toMatchObject({ collectedCents: 100_000, stage: 'FULL' });
  });

  it('varias deudas: se suman, la más antigua decide la etapa y se cobra primero la más antigua', () => {
    const older = debt(7, 30_000, at('2026-11-20T10:00:00Z'), 'CHARGEBACK_CLAIM');
    const newer = debt(3, 40_000, at('2026-12-20T10:00:00Z'));
    // El 2 de enero la antigua ya ha vencido (20 de diciembre) y la nueva está en plazo: manda «vencida», el 50 % de 1.000 €.
    const collection = debtCollection(100_000, [newer, older], at('2027-01-02T10:00:00Z'), rules);
    expect(collection).toEqual({
      collectedCents: 50_000,
      stage: 'OVERDUE',
      fullDeduction: false,
      allocations: [
        { debtId: 7, origin: 'CHARGEBACK_CLAIM', cents: 30_000 },
        { debtId: 3, origin: 'REFUND_CHARGE', cents: 20_000 }
      ]
    });
    // El asiento abona cada parte a su cuenta: lo reclamado tras el contracargo y el cargo por las devoluciones.
    expect(collectedByAccount(collection.allocations)).toEqual({ ORG_CHARGES_RECEIVABLE: 20_000, ORG_CLAIMS_RECEIVABLE: 30_000, ORG_BREACH_RECEIVABLE: 0 });
  });

  it('«descontad toda la deuda» (decisión 202): todo lo que quepa en cualquier etapa, nunca más de lo que recibiría la entidad ni de lo que se debe', () => {
    // En plazo descontaría el 25 % (250 €); con la marca, los 900 € que se deben.
    expect(debtCollection(100_000, [debt(1, 90_000)], inTerm, rules, true)).toEqual({ collectedCents: 90_000, stage: 'IN_TERM', fullDeduction: true, allocations: [{ debtId: 1, origin: 'REFUND_CHARGE', cents: 90_000 }] });
    // Vencida y con más deuda que liquidación: toda la liquidación, no el 50 %.
    expect(debtCollection(100_000, [debt(1, 150_000)], overdue, rules, true)).toMatchObject({ collectedCents: 100_000, stage: 'OVERDUE', fullDeduction: true });
    // Varias deudas: se sigue pagando primero la más antigua.
    const older = debt(7, 30_000, at('2026-11-20T10:00:00Z'), 'CHARGEBACK_CLAIM');
    const newer = debt(3, 40_000, at('2026-12-20T10:00:00Z'));
    expect(debtCollection(50_000, [newer, older], inTerm, rules, true).allocations).toEqual([
      { debtId: 7, origin: 'CHARGEBACK_CLAIM', cents: 30_000 },
      { debtId: 3, origin: 'REFUND_CHARGE', cents: 20_000 }
    ]);
    // Sin nada que recibir, nada; sin deudas, nada aunque la marca siga puesta.
    expect(debtCollection(0, [debt(1, 90_000)], inTerm, rules, true).collectedCents).toBe(0);
    expect(debtCollection(100_000, [], inTerm, rules, true)).toBe(NO_DEBT_COLLECTION);
  });

  it('la más antigua decide aunque una más nueva haya vencido antes (el Super-Admin amplió el plazo de la antigua)', () => {
    const olderNotice = at('2026-11-20T10:00:00Z');
    const older: OutstandingDebt = { ...debt(7, 30_000, olderNotice), dueAt: extendedDueAt('2027-03-31')! };
    const newer = debt(3, 90_000, at('2026-12-01T10:00:00Z'));
    // El 10 de enero la nueva ya venció (31 de diciembre), pero la antigua sigue en plazo: el 25 %, no el 50 %.
    const collection = debtCollection(100_000, [newer, older], at('2027-01-10T10:00:00Z'), rules);
    expect(collection).toMatchObject({ collectedCents: 25_000, stage: 'IN_TERM', allocations: [{ debtId: 7, cents: 25_000 }] });
    expect(governingDebt([newer, older])?.id).toBe(7);
    expect(governingDebt([{ ...older, outstandingCents: 0 }, newer])?.id).toBe(3);
  });

  it('la etapa que se enseña de cada deuda no dice más de lo que se cobra de verdad', () => {
    expect(displayedDebtStage('FULL', 'IN_TERM')).toBe('OVERDUE');
    expect(displayedDebtStage('FULL', 'OVERDUE')).toBe('OVERDUE');
    expect(displayedDebtStage('OVERDUE', 'FULL')).toBe('FULL');
    expect(displayedDebtStage('IN_TERM', 'FULL')).toBe('IN_TERM');
    expect(displayedDebtStage('OVERDUE', 'IN_TERM')).toBe('OVERDUE');
    expect(displayedDebtStage('FULL', 'FULL')).toBe('FULL');
  });

  it('el porcentaje se redondea hacia abajo, a favor de la entidad', () => {
    const noSmall = { ...rules, smallCents: 0 };
    expect(debtCollection(1_001, [debt(1, 900)], inTerm, noSmall).collectedCents).toBe(250);
    expect(debtCollection(1_003, [debt(1, 900)], overdue, noSmall).collectedCents).toBe(501);
  });
});

describe('Decisión 190 · el aviso que toca cada día', () => {
  const day = (iso: string) => at(iso);
  it('al nacer, a los 15 días, 7 días y 1 día antes del plazo, al vencer y en el cobro entero', () => {
    const row = { id: 9, ...terms };
    expect(dueDebtNotice(row, noticeAt)).toEqual({ kind: 'CREATED', key: 'debt:9:created' });
    expect(dueDebtNotice(row, day('2026-12-18T10:00:00Z'))).toEqual({ kind: 'CREATED', key: 'debt:9:created' });
    expect(dueDebtNotice(row, day('2026-12-19T10:00:00Z'))).toEqual({ kind: 'REMINDER', key: 'debt:9:after-15', daysLeft: 15 });
    expect(dueDebtNotice(row, day('2026-12-27T10:00:00Z'))).toEqual({ kind: 'REMINDER', key: 'debt:9:before-7:2027-01-03', daysLeft: 7 });
    expect(dueDebtNotice(row, day('2027-01-02T10:00:00Z'))).toEqual({ kind: 'REMINDER', key: 'debt:9:before-1:2027-01-03', daysLeft: 1 });
    expect(dueDebtNotice(row, day('2027-01-04T10:00:00Z'))).toEqual({ kind: 'OVERDUE', key: 'debt:9:overdue:2027-01-03' });
    expect(dueDebtNotice(row, day('2027-02-03T10:00:00Z'))).toEqual({ kind: 'FULL', key: 'debt:9:full:2027-01-03' });
  });

  it('ampliar el plazo vuelve a armar los recordatorios de antes del plazo, pero no repite el de los 15 días', () => {
    const extended = { id: 9, ...terms, dueAt: extendedDueAt('2027-02-15')! };
    expect(dueDebtNotice(extended, day('2027-01-10T10:00:00Z'))).toEqual({ kind: 'REMINDER', key: 'debt:9:after-15', daysLeft: 36 });
    expect(dueDebtNotice(extended, day('2027-02-08T10:00:00Z'))).toEqual({ kind: 'REMINDER', key: 'debt:9:before-7:2027-02-15', daysLeft: 7 });
  });
});

describe('Decisión 191 · umbrales del motor de reglas', () => {
  it('los de partida valen', () => {
    expect(debtRulesSchema.safeParse(DEFAULT_DEBT_RULES).success).toBe(true);
  });

  it.each([
    ['el cobro entero no llega después del plazo', { fullCollectionDays: 30 }, 'fullCollectionDays'],
    ['vencida se descontaría menos que en plazo', { overdueBps: 2_000 }, 'overdueBps'],
    ['un plazo de más de un año', { termDays: DEBT_RULE_LIMITS.termDaysMax + 1 }, 'termDays'],
    ['un porcentaje de más del 100 %', { overdueBps: 10_001 }, 'overdueBps'],
    ['un importe pequeño negativo', { smallCents: -1 }, 'smallCents']
  ])('rechaza %s', (_label, change, field) => {
    const parsed = debtRulesSchema.safeParse({ ...DEFAULT_DEBT_RULES, ...change });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((issue) => issue.path[0])).toContain(field);
  });
});

describe('Decisión 209 · umbrales propios de una entidad, su suelo y cuándo endurecen', () => {
  it('el suelo: nunca menos de 15 días para pagar ni de 30 hasta el cobro entero; justo en el suelo, sí', () => {
    expect(debtRulesSchema.safeParse({ ...DEFAULT_DEBT_RULES, termDays: 14, fullCollectionDays: 45 }).success).toBe(false);
    expect(debtRulesSchema.safeParse({ ...DEFAULT_DEBT_RULES, termDays: 15, fullCollectionDays: 29 }).success).toBe(false);
    expect(debtRulesSchema.safeParse({ ...DEFAULT_DEBT_RULES, termDays: 15, fullCollectionDays: 30 }).success).toBe(true);
  });

  it('los cinco o ninguno: con uno vacío sigue los generales', () => {
    const own = { debtTermDays: 20, debtFullCollectionDays: 45, debtSmallCents: 5_000, debtInTermBps: 3_000, debtOverdueBps: 6_000 };
    expect(ownDebtRules(own)).toEqual({ termDays: 20, fullCollectionDays: 45, smallCents: 5_000, inTermBps: 3_000, overdueBps: 6_000 });
    expect(ownDebtRules({ ...own, debtSmallCents: null })).toBeNull();
    expect(ownDebtRules({ debtTermDays: null, debtFullCollectionDays: null, debtSmallCents: null, debtInTermBps: null, debtOverdueBps: null })).toBeNull();
  });

  it('endurece: menos días o más descontado de cada liquidación; dice cuáles', () => {
    const before: DebtRules = DEFAULT_DEBT_RULES;
    expect(debtRulesStricter(before, { ...before, termDays: 20, fullCollectionDays: 45, inTermBps: 3_000 })).toEqual(['termDays', 'fullCollectionDays', 'inTermBps']);
    expect(debtRulesStricter(before, { ...before, smallCents: 20_000, overdueBps: 7_500 })).toEqual(['smallCents', 'overdueBps']);
  });

  it('no endurece: lo mismo o más suave (más días, menos descontado) no se avisa', () => {
    const before: DebtRules = DEFAULT_DEBT_RULES;
    expect(debtRulesStricter(before, before)).toEqual([]);
    expect(debtRulesStricter(before, { termDays: 45, fullCollectionDays: 90, smallCents: 5_000, inTermBps: 1_000, overdueBps: 2_500 })).toEqual([]);
  });

  it('mezcla: si uno se suaviza y otro endurece, se avisa por el que endurece', () => {
    expect(debtRulesStricter(DEFAULT_DEBT_RULES, { ...DEFAULT_DEBT_RULES, termDays: 60, fullCollectionDays: 90, inTermBps: 2_600 })).toEqual(['inTermBps']);
  });
});

describe('Decisión 193 · rebajar un cargo con factura: su rectificativa y su asiento', () => {
  const split = (kind: RectifiableLine['kind'], total: number): RectifiableLine => {
    const { baseCents, vatCents } = splitVatIncluded(total);
    return { kind, baseAmountCents: baseCents, taxAmountCents: vatCents, totalAmountCents: total };
  };
  // Un cargo de 9,00 €: 6,05 € de gestión devuelta, 2,06 € de pasarela y 0,89 € de coste de devolver, cada uno con su base y su cuota.
  const lines = [split('REFUNDED_DIGITAL_FEE', 605), split('REFUNDED_GATEWAY_FEE', 206), split('REFUND_COST', 89)];

  it('se rebaja de la última línea a la primera; una línea entera devuelve su base y su cuota exactas, una parte se parte con 21/121', () => {
    // 3,00 €: el coste de devolver entero (0,89 €), la pasarela entera (2,06 €) y 0,05 € de la gestión.
    const forgiven = forgivenLines(lines, 300);
    expect(forgiven).toEqual([{ kind: 'REFUNDED_DIGITAL_FEE', ...amounts(5) }, lines[1], lines[2]]);
    expect(forgiven.reduce((sum, line) => sum + line.totalAmountCents, 0)).toBe(300);
    for (const line of forgiven) expect(line.baseAmountCents + line.taxAmountCents).toBe(line.totalAmountCents);
  });

  it('no se rebaja más de lo que le queda a la factura', () => {
    expect(() => forgivenLines(lines, 901)).toThrow(RangeError);
    expect(() => forgivenLines(lines, 0)).toThrow(RangeError);
  });

  it('lo que queda sin rectificar descuenta las rectificativas anteriores, sin bajar de cero', () => {
    const first = forgivenLines(lines, 300);
    const remaining = remainingInvoiceLines(lines, forgivenInvoiceLines(first).map((line) => ({ kind: line.kind as RectifiableLine['kind'], baseAmountCents: line.baseAmountCents, taxAmountCents: line.taxAmountCents, totalAmountCents: line.totalAmountCents })));
    expect(remaining.map((line) => line.totalAmountCents)).toEqual([600, 0, 0]);
    // Lo que se rebaja después sale de la gestión, la única línea con algo.
    expect(forgivenLines(remaining, 100)).toEqual([{ kind: 'REFUNDED_DIGITAL_FEE', ...amounts(100) }]);
  });

  it('muchas rebajas pequeñas seguidas nunca se llevan más cuota ni más base de las que tenía la línea, y se puede rebajar hasta el último céntimo', () => {
    // Una gestión de 0,10 € (0,08 € de base y 0,02 € de cuota): tres rebajas de 0,03 € redondearían 0,01 € de cuota cada una (0,03 € en total).
    const asRemaining = (line: { kind: string; baseAmountCents: number; taxAmountCents: number; totalAmountCents: number }): RectifiableLine => ({ kind: line.kind as RectifiableLine['kind'], baseAmountCents: line.baseAmountCents, taxAmountCents: line.taxAmountCents, totalAmountCents: line.totalAmountCents });
    const original = [split('REFUNDED_DIGITAL_FEE', 10)];
    expect(original[0]).toEqual({ kind: 'REFUNDED_DIGITAL_FEE', baseAmountCents: 8, taxAmountCents: 2, totalAmountCents: 10 });
    for (const steps of [[3, 3, 3, 1], [1, 1, 1, 1, 1, 1, 1, 1, 1, 1], [9, 1], [4, 4, 2]]) {
      const done: RectifiableLine[] = [];
      for (const step of steps) {
        const remaining = remainingInvoiceLines(original, done);
        for (const line of remaining) expect(line.baseAmountCents + line.taxAmountCents).toBe(line.totalAmountCents);
        const forgiven = forgivenLines(remaining, step);
        for (const line of forgiven) {
          expect(line.baseAmountCents + line.taxAmountCents).toBe(line.totalAmountCents);
          expect(line.baseAmountCents).toBeGreaterThanOrEqual(0);
          expect(line.taxAmountCents).toBeGreaterThanOrEqual(0);
        }
        expect(() => debtAdjustmentLines({ origin: 'REFUND_CHARGE', writtenOff: false, organizationId: 'org', amountCents: step, forgiven })).not.toThrow();
        done.push(...forgivenInvoiceLines(forgiven).map(asRemaining));
      }
      // Al final se ha rectificado la línea entera: su base y su cuota exactas, ni un céntimo más.
      expect(remainingInvoiceLines(original, done)).toEqual([{ kind: 'REFUNDED_DIGITAL_FEE', baseAmountCents: 0, taxAmountCents: 0, totalAmountCents: 0 }]);
      expect(done.reduce((sum, line) => sum + line.taxAmountCents, 0)).toBe(-2);
    }
  });

  it('la rectificativa lleva las líneas en negativo, con el IVA de KORUM', () => {
    expect(forgivenInvoiceLines([lines[2]!])).toEqual([{ kind: 'REFUND_COST', baseAmountCents: -lines[2]!.baseAmountCents, taxRateBps: 2_100, taxAmountCents: -lines[2]!.taxAmountCents, totalAmountCents: -89 }]);
  });

  it('el asiento deshace el ingreso y la cuota de cada línea y baja la deuda; cuadra', () => {
    const forgiven = forgivenLines(lines, 300);
    const journal = debtAdjustmentLines({ origin: 'REFUND_CHARGE', writtenOff: false, organizationId: 'org', amountCents: 300, forgiven });
    expect(journal.at(-1)).toEqual({ account: 'ORG_CHARGES_RECEIVABLE', direction: 'CREDIT', amountCents: 300, organizationId: 'org' });
    expect(journal.filter((line) => line.direction === 'DEBIT').map((line) => line.account)).toEqual(['KORUM_REVENUE_TICKET_FEE', 'TAX_PAYABLE_VAT', 'GATEWAY_FEES_RECOVERED', 'TAX_PAYABLE_VAT', 'REFUND_FEES_RECOVERED', 'TAX_PAYABLE_VAT']);
    const sum = (direction: 'DEBIT' | 'CREDIT') => journal.filter((line) => line.direction === direction).reduce((total, line) => total + line.amountCents, 0);
    expect(sum('DEBIT')).toBe(sum('CREDIT'));
    expect(() => debtAdjustmentLines({ origin: 'REFUND_CHARGE', writtenOff: false, organizationId: 'org', amountCents: 301, forgiven })).toThrow(RangeError);
  });

  it('dejar de reclamar un cargo es pérdida de KORUM y no toca el ingreso; lo reclamado tras un contracargo, pérdida de contracargos', () => {
    expect(debtAdjustmentLines({ origin: 'REFUND_CHARGE', writtenOff: true, organizationId: 'org', amountCents: 500, forgiven: [] })).toEqual([
      { account: 'ORG_DEBT_WRITE_OFFS', direction: 'DEBIT', amountCents: 500, organizationId: 'org' },
      { account: 'ORG_CHARGES_RECEIVABLE', direction: 'CREDIT', amountCents: 500, organizationId: 'org' }
    ]);
    for (const writtenOff of [true, false]) {
      expect(debtAdjustmentLines({ origin: 'CHARGEBACK_CLAIM', writtenOff, organizationId: 'org', amountCents: 700, forgiven: [] })).toEqual([
        { account: 'CHARGEBACK_LOSSES', direction: 'DEBIT', amountCents: 700, organizationId: 'org' },
        { account: 'ORG_CLAIMS_RECEIVABLE', direction: 'CREDIT', amountCents: 700, organizationId: 'org' }
      ]);
    }
    expect(() => debtAdjustmentLines({ origin: 'CHARGEBACK_CLAIM', writtenOff: false, organizationId: 'org', amountCents: 0, forgiven: [] })).toThrow(RangeError);
  });
});

function amounts(total: number) {
  const { baseCents, vatCents } = splitVatIncluded(total);
  return { baseAmountCents: baseCents, taxAmountCents: vatCents, totalAmountCents: total };
}

describe('umbrales de las deudas en la consola: claves, columnas y campos que no valen', () => {
  it('las cinco claves, en el orden de los formularios, y las columnas del motor de reglas', () => {
    expect(DEBT_RULE_KEYS).toEqual(['termDays', 'fullCollectionDays', 'smallCents', 'inTermBps', 'overdueBps']);
    expect(debtRulesFromColumns({ debtTermDays: 30, debtFullCollectionDays: 60, debtSmallCents: 10_000, debtInTermBps: 2_500, debtOverdueBps: 5_000 })).toEqual({ termDays: 30, fullCollectionDays: 60, smallCents: 10_000, inTermBps: 2_500, overdueBps: 5_000 });
  });

  it('sin umbrales propios solo es igual a sin umbrales propios', () => {
    expect(sameDebtRules(null, null)).toBe(true);
    expect(sameDebtRules(DEFAULT_DEBT_RULES, null)).toBe(false);
    expect(sameDebtRules(DEFAULT_DEBT_RULES, { ...DEFAULT_DEBT_RULES })).toBe(true);
    expect(sameDebtRules(DEFAULT_DEBT_RULES, { ...DEFAULT_DEBT_RULES, overdueBps: DEFAULT_DEBT_RULES.overdueBps + 1 })).toBe(false);
  });

  it('marca cada umbral mal escrito y la explicación, una vez, y nada más', () => {
    expect(invalidDebtRuleFields([{ path: ['rules', 'termDays'] }, { path: ['rules', 'termDays'] }, { path: ['explanation'] }, { path: ['expected', 'smallCents'] }])).toEqual(['termDays', 'explanation']);
    expect(invalidDebtRuleFields([{ path: [] }])).toEqual([]);
  });
});

describe('de dónde sale una deuda y si lleva factura', () => {
  const base = { id: 7, entityRefundChargeId: null, chargebackCaseId: null, breachKind: null, chargebackCase: null, invoices: [] as unknown[] };
  it('cita el cargo, el caso o la propia deuda', () => {
    expect(debtSourceReference({ ...base, origin: 'REFUND_CHARGE', entityRefundChargeId: 3 })).toBe('CD-3');
    expect(debtSourceReference({ ...base, origin: 'CHARGEBACK_CLAIM', chargebackCaseId: 5 })).toBe('CB-5');
    expect(debtSourceReference({ ...base, origin: 'BREACH' })).toBe('DE-7');
  });
  it('un cargo siempre, una comisión por incumplimiento sí y una penalización no', () => {
    expect(debtIsInvoiced({ ...base, origin: 'REFUND_CHARGE' }, new Set())).toBe(true);
    expect(debtIsInvoiced({ ...base, origin: 'BREACH', breachKind: 'COMMISSION' }, new Set())).toBe(true);
    expect(debtIsInvoiced({ ...base, origin: 'BREACH', breachKind: 'PENALTY' }, new Set())).toBe(false);
  });
  it('lleva factura según de dónde sale, aunque aún no se haya emitido (la rebaja de la consola)', () => {
    expect(debtCarriesInvoice({ origin: 'REFUND_CHARGE', breachKind: null, claimFeeCents: null })).toBe(true);
    expect(debtCarriesInvoice({ origin: 'BREACH', breachKind: 'COMMISSION', claimFeeCents: null })).toBe(true);
    expect(debtCarriesInvoice({ origin: 'BREACH', breachKind: 'PENALTY', claimFeeCents: null })).toBe(false);
    expect(debtCarriesInvoice({ origin: 'CHARGEBACK_CLAIM', breachKind: null, claimFeeCents: 2000 })).toBe(true);
    expect(debtCarriesInvoice({ origin: 'CHARGEBACK_CLAIM', breachKind: null, claimFeeCents: null })).toBe(false);
  });
  it('lo reclamado tras un contracargo, solo con tasa y con su factura emitida o pendiente', () => {
    const claim = { ...base, origin: 'CHARGEBACK_CLAIM' as const, chargebackCase: { claimFeeCents: 2000 } };
    expect(debtIsInvoiced(claim, new Set())).toBe(false);
    expect(debtIsInvoiced(claim, new Set([7]))).toBe(true);
    expect(debtIsInvoiced({ ...claim, invoices: [{}] }, new Set())).toBe(true);
    expect(debtIsInvoiced({ ...claim, chargebackCase: { claimFeeCents: 0 }, invoices: [{}] }, new Set([7]))).toBe(false);
    expect(debtIsInvoiced({ ...claim, chargebackCase: { claimFeeCents: null } }, new Set([7]))).toBe(false);
  });
});
