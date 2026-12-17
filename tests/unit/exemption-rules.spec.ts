import { describe, expect, it } from 'vitest';
import {
  addMonthsToIsoDay,
  allocateFromLots,
  courseExemptionStart,
  exemptCapCents,
  exemptionExpiresAt,
  exemptionLastValidDay,
  isLotExpired,
  isLotReminderDue,
  lastValidDayOf,
  medalExpiresFirst,
  remainingByKind,
  usableLots,
  type ExemptionLotView
} from '@/core/finance/exemption-rules';
import { evaluatePricingHealth } from '@/core/finance/pricing-health';
import { calculateStudioBudgetTCO, type BudgetTcoInputCents } from '@/core/finance/tco.service';
import { loadSeedData } from '@/seed/seed-types';

/**
 * QA-FIN13 · Exenciones sin comisión que caducan y tope de descuento por campaña (Sprint 5.18a2, decisiones 135 a 137). Reglas puras: fechas de fecha a fecha en la
 * hora de España, orden de uso, tope (manda el menor) y avisos de la salud de precios.
 */

const madrid = (iso: string) => new Date(iso);

describe('QA-FIN13 · plazo de cada parte', () => {
  it('suma meses de fecha a fecha y ajusta el día a fin de mes', () => {
    expect(addMonthsToIsoDay('2026-09-01', 3)).toBe('2026-12-01');
    expect(addMonthsToIsoDay('2026-11-30', 3)).toBe('2027-02-28');
    expect(addMonthsToIsoDay('2027-11-30', 3)).toBe('2028-02-29');
    expect(addMonthsToIsoDay('2026-12-15', 1)).toBe('2027-01-15');
  });

  it('el exento del curso cuenta desde el 1 de septiembre y vale hasta las 23:59 de España del 1 de diciembre (decisión 137)', () => {
    const start = courseExemptionStart('2026-2027', new Date('2025-03-10T10:00:00Z'), new Date('2026-08-23T04:30:00Z'));
    // Medianoche de Madrid del 1 de septiembre (horario de verano: UTC+2).
    expect(start.toISOString()).toBe('2026-08-31T22:00:00.000Z');
    expect(exemptionLastValidDay(start, 3)).toBe('2026-12-01');
    const expires = exemptionExpiresAt(start, 3);
    // Primer instante que ya no vale: las 00:00 de Madrid del 2 de diciembre (horario de invierno: UTC+1).
    expect(expires.toISOString()).toBe('2026-12-01T23:00:00.000Z');
    expect(lastValidDayOf(expires)).toBe('2026-12-01');
    expect(isLotExpired({ expiresAt: expires }, new Date('2026-12-01T22:59:59.999Z'))).toBe(false);
    expect(isLotExpired({ expiresAt: expires }, new Date('2026-12-01T23:00:00.000Z'))).toBe(true);
  });

  it('una entidad que se da de alta a mitad de curso cuenta desde su alta; antes del 1 de septiembre, desde el 1 de septiembre', () => {
    const october = new Date('2026-10-14T09:30:00Z');
    expect(courseExemptionStart('2026-2027', october, october)).toBe(october);
    const lateAugust = new Date('2026-08-25T09:30:00Z');
    expect(courseExemptionStart('2026-2027', lateAugust, lateAugust).toISOString()).toBe('2026-08-31T22:00:00.000Z');
    // Sin curso, el alta.
    expect(courseExemptionStart(null, october, october)).toBe(october);
  });

  it('una subida de nivel cuenta desde su día: la beca de una subida del 20 de noviembre vale hasta el 20 de febrero', () => {
    expect(exemptionLastValidDay(madrid('2026-11-20T15:00:00Z'), 3)).toBe('2027-02-20');
    // A las 23:30 UTC del 20 ya es día 21 en Madrid: el día cuenta en la hora de España.
    expect(exemptionLastValidDay(madrid('2026-11-20T23:30:00Z'), 3)).toBe('2027-02-21');
  });

  it('el recordatorio sale con 15 días o menos, una sola vez, solo si queda algo y la parte aún vale', () => {
    const expiresAt = new Date('2026-12-01T23:00:00.000Z');
    const lot = { expiresAt, remainingCents: 40_000, reminderSentAt: null };
    expect(isLotReminderDue(lot, new Date('2026-11-16T22:00:00Z'))).toBe(false);
    expect(isLotReminderDue(lot, new Date('2026-11-16T23:00:00Z'))).toBe(true);
    expect(isLotReminderDue({ ...lot, reminderSentAt: new Date() }, new Date('2026-11-20T10:00:00Z'))).toBe(false);
    expect(isLotReminderDue({ ...lot, remainingCents: 0 }, new Date('2026-11-20T10:00:00Z'))).toBe(false);
    expect(isLotReminderDue(lot, new Date('2026-12-02T10:00:00Z'))).toBe(false);
  });
});

describe('QA-FIN13 · orden de uso de las partes', () => {
  const now = new Date('2026-11-01T10:00:00Z');
  const lots: ExemptionLotView[] = [
    { id: 3, kind: 'MEDAL', remainingCents: 50_000, expiresAt: new Date('2027-02-20T23:00:00Z') },
    { id: 1, kind: 'DEFAULT', remainingCents: 100_000, expiresAt: new Date('2026-12-01T23:00:00Z') },
    { id: 2, kind: 'MEDAL', remainingCents: 30_000, expiresAt: new Date('2026-12-01T23:00:00Z') },
    { id: 4, kind: 'DEFAULT', remainingCents: 0, expiresAt: new Date('2026-12-01T23:00:00Z') },
    { id: 5, kind: 'MEDAL', remainingCents: 20_000, expiresAt: new Date('2026-10-01T22:00:00Z') }
  ];

  it('primero lo que antes caduca; a igual fecha, el exento; sin las vencidas ni las gastadas', () => {
    expect(usableLots(lots, now).map((lot) => lot.id)).toEqual([1, 2, 3]);
    expect(remainingByKind(lots, now)).toEqual({ DEFAULT: 100_000, MEDAL: 80_000, REFERRAL: 0 });
    expect(medalExpiresFirst(lots, now)).toBe(false);
    expect(medalExpiresFirst([lots[0]!, { ...lots[1]!, expiresAt: new Date('2027-03-01T23:00:00Z') }], now)).toBe(true);
  });

  it('reparte la beca entre sus partes empezando por la que antes caduca: la diferencia de una subida no alarga lo que quedaba', () => {
    expect(allocateFromLots(lots, 'MEDAL', 45_000, now).map((pick) => [pick.lot.id, pick.amountCents])).toEqual([
      [2, 30_000],
      [3, 15_000]
    ]);
    expect(allocateFromLots(lots, 'MEDAL', 0, now)).toEqual([]);
    expect(() => allocateFromLots(lots, 'MEDAL', 80_001, now)).toThrow(RangeError);
  });
});

describe('QA-FIN13 · tope de descuento por campaña (decisión 136)', () => {
  const cap = { maxCents: 150_000, maxBps: 5_000 };

  it('manda el menor entre el importe y el porcentaje, redondeando hacia abajo', () => {
    expect(exemptCapCents(100_000, cap)).toBe(50_000);
    expect(exemptCapCents(500_000, cap)).toBe(150_000);
    expect(exemptCapCents(100_001, cap)).toBe(50_000);
    expect(exemptCapCents(100_000, { maxCents: 150_000, maxBps: 10_000 })).toBe(150_000);
    expect(exemptCapCents(100_000, { maxCents: null, maxBps: 10_000 })).toBeNull();
    expect(() => exemptCapCents(100_000, { maxCents: 1, maxBps: 10_001 })).toThrow(RangeError);
  });

  const base: BudgetTcoInputCents = {
    costMatCents: 100_000,
    costInstCents: 0,
    contingencyBps: 0,
    isCategoryExempt: false,
    baseExemptRemainingCents: 100_000,
    medalGrantAvailableCents: 0,
    bracketConfig: { mode: 'FLAT', t1MaxCents: 500_000, t2MaxCents: 1_500_000, ratesBps: { t1: 500, t2: 400, t3: 300 } },
    maintConfig: { active: false, perInitCents: 0, annualCapCents: 0, alreadyChargedOrReservedCents: 0 },
    gatewayVatOnTop: false,
    gatewayConfig: { pctBps: 100, fixedCents: 9, defaultDonationTicketCents: 2_500 }
  };

  it('el ejemplo del promotor: con 1.000 € de exento, una campaña de 1.000 € usa 500 € y paga 25 € (hoy pagaba 0 €)', () => {
    const before = calculateStudioBudgetTCO(base);
    expect(before.bracketFeeCents).toBe(0);
    expect(before.exemptCapAppliedCents).toBeNull();
    const after = calculateStudioBudgetTCO({ ...base, exemptCap: cap });
    expect(after.defaultExemptUsedCents).toBe(50_000);
    expect(after.bracketFeeCents).toBe(2_500);
    expect(after.exemptCapAppliedCents).toBe(50_000);
    expect(after.netGuaranteedForSchoolCents + after.bracketFeeCents + after.maintFeeCents + after.gatewayFeeCents).toBe(after.finalGoalCents);
  });

  it('un Oro con 3.000 € y una campaña de 3.000 €: usa 1.500 € (primero el exento, luego la beca) y paga 75 €', () => {
    const tco = calculateStudioBudgetTCO({ ...base, costMatCents: 300_000, medalGrantAvailableCents: 200_000, exemptCap: cap });
    expect([tco.defaultExemptUsedCents, tco.medalExemptUsedCents]).toEqual([100_000, 50_000]);
    expect(tco.bracketFeeCents).toBe(7_500);
    // Si la beca caduca antes, se gasta primero.
    const medalFirst = calculateStudioBudgetTCO({ ...base, costMatCents: 300_000, medalGrantAvailableCents: 200_000, exemptCap: cap, exemptionOrder: [{ kind: 'MEDAL', remainingCents: 200_000 }, { kind: 'DEFAULT', remainingCents: 100_000 }] });
    expect([medalFirst.defaultExemptUsedCents, medalFirst.medalExemptUsedCents]).toEqual([0, 150_000]);
    expect(medalFirst.bracketFeeCents).toBe(7_500);
    // Parte a parte (auditoría financiera, H6): beca hasta el 1 de diciembre, exento hasta el 15 de febrero y beca hasta el 20 de febrero, con un tope de 2.000 €.
    const interleaved = calculateStudioBudgetTCO({
      ...base,
      costMatCents: 1_000_000,
      baseExemptRemainingCents: 150_000,
      medalGrantAvailableCents: 200_000,
      exemptCap: { maxCents: 200_000, maxBps: 5_000 },
      exemptionOrder: [
        { kind: 'MEDAL', remainingCents: 100_000 },
        { kind: 'DEFAULT', remainingCents: 150_000 },
        { kind: 'MEDAL', remainingCents: 100_000 }
      ]
    });
    expect([interleaved.medalExemptUsedCents, interleaved.defaultExemptUsedCents]).toEqual([100_000, 100_000]);
  });

  it('una campaña grande no cambia (el tope no limita) y la categoría exenta sigue al 0 % sin tope', () => {
    const big = calculateStudioBudgetTCO({ ...base, costMatCents: 1_000_000, exemptCap: cap });
    expect(big.exemptCapAppliedCents).toBeNull();
    expect(big.defaultExemptUsedCents + big.medalExemptUsedCents).toBe(100_000);
    // Con 2.000 € disponibles, la misma campaña usa 1.500 €: el tope se aplica y lo deja dicho.
    const capped = calculateStudioBudgetTCO({ ...base, costMatCents: 1_000_000, medalGrantAvailableCents: 100_000, exemptCap: cap });
    expect([capped.defaultExemptUsedCents + capped.medalExemptUsedCents, capped.exemptCapAppliedCents]).toEqual([150_000, 150_000]);
    const exempt = calculateStudioBudgetTCO({ ...base, costMatCents: 800_000, isCategoryExempt: true, exemptCap: cap });
    expect([exempt.bracketFeeCents, exempt.defaultExemptUsedCents, exempt.exemptCapAppliedCents]).toEqual([0, 0, null]);
  });

  it('la exención por recomendación va detrás de las demás, con su ahorro, y cuenta dentro del tope (Sprint 5.25e, N29)', () => {
    const cap = { maxCents: 150_000, maxBps: 5_000 };
    // 3.000 € de neto, 1.000 € de exento y 100 € por recomendación: sin tope se usan los dos y la recomendación ahorra su 5 %.
    const free = calculateStudioBudgetTCO({ ...base, costMatCents: 300_000, referralExemptAvailableCents: 10_000 });
    expect([free.defaultExemptUsedCents, free.referralExemptUsedCents, free.referralSavedCents, free.bracketFeeCents]).toEqual([100_000, 10_000, 500, 9_500]);
    // Con la beca de 500 € el tope de 1.500 € se llena antes: la recomendación queda para la campaña siguiente.
    const capped = calculateStudioBudgetTCO({ ...base, costMatCents: 300_000, medalGrantAvailableCents: 50_000, referralExemptAvailableCents: 10_000, exemptCap: cap });
    expect([capped.defaultExemptUsedCents, capped.medalExemptUsedCents, capped.referralExemptUsedCents, capped.exemptCapAppliedCents]).toEqual([100_000, 50_000, 0, 150_000]);
    // Si caduca antes, se gasta primero.
    const first = calculateStudioBudgetTCO({ ...base, costMatCents: 300_000, referralExemptAvailableCents: 10_000, exemptCap: cap, exemptionOrder: [{ kind: 'REFERRAL', remainingCents: 10_000 }, { kind: 'DEFAULT', remainingCents: 100_000 }] });
    expect([first.referralExemptUsedCents, first.defaultExemptUsedCents]).toEqual([10_000, 100_000]);
    // En una categoría al 0 % no se usa.
    expect(calculateStudioBudgetTCO({ ...base, isCategoryExempt: true, referralExemptAvailableCents: 10_000 }).referralExemptUsedCents).toBe(0);
  });
});

describe('QA-FIN13 · salud de precios con el tope por campaña', () => {
  const defaults = loadSeedData().globalRules;
  const codes = (rules: typeof defaults) => evaluatePricingHealth(rules, {}, { maxMedalGrantCents: 200_000 }).map((alert) => alert.code);

  it('con los valores de lanzamiento (50 % y 1.500 €) no salta ningún aviso del tope', () => {
    expect(codes(defaults).filter((code) => code.startsWith('EXEMPT_CAP'))).toEqual([]);
  });

  it('sin tope, una campaña pequeña sale sin comisión: «sin ingreso»', () => {
    const alerts = evaluatePricingHealth({ ...defaults, exemptCapPerCampaignBps: 10_000, exemptCapPerCampaignCents: 10_000_000 }, {}, { maxMedalGrantCents: 200_000 });
    const free = alerts.find((alert) => alert.code === 'EXEMPT_CAP_NO_REVENUE');
    expect(free?.severity).toBe('WARNING');
    // La campaña más grande de las probadas que sale gratis: la exención más alta es 1.000 € + 2.000 € de Oro.
    expect(free?.params).toMatchObject({ netCents: 300_000, exemptCents: 300_000, maxExemptCents: 300_000 });
    // Y, sin comisión, la pasarela del peor caso no se cubre: también «en negativo» (auditoría financiera, H2).
    const negative = alerts.find((alert) => alert.code === 'EXEMPT_CAP_NEGATIVE');
    expect(negative?.severity).toBe('CRITICAL');
    expect(negative?.params.feeCents).toBe(0);
  });

  it('con el 75 %, la comisión de una campaña pequeña no cubre la pasarela del peor caso: «en negativo», crítico', () => {
    const alerts = evaluatePricingHealth({ ...defaults, exemptCapPerCampaignBps: 7_500 }, {}, { maxMedalGrantCents: 200_000 });
    const negative = alerts.find((alert) => alert.code === 'EXEMPT_CAP_NEGATIVE');
    expect(negative?.severity).toBe('CRITICAL');
    // El peor de los tamaños probados: una campaña de 2.000 € usa 1.500 € exentos y paga 25 € (20,66 € sin IVA: cuota round(2.500 × 21 / 121) = 434), menos que
    // la pasarela que su meta no cubre. Su línea de pasarela lleva el IVA de PAYCOMET encima (decisión 173): 27,54 € de PAYCOMET + 5,78 € de IVA + 0,68 € de
    // redondeo = 34,00 €, meta 2.059 €. Peor pasarela: 20,59 € + 412 cobros de 5 € × 0,09 € = 57,67 €; de la línea KORUM recupera la base, 28,10 €
    // (cuota 590); sin cubrir 57,67 − 28,10 = 29,57 €; pérdida 29,57 − 20,66 = 8,91 €.
    expect(negative?.params).toMatchObject({ netCents: 200_000, exemptCents: 150_000, feeCents: 2_500, feeBaseCents: 2_066, uncoveredCents: 2_957, lossCents: 891 });
    expect((negative?.params.lossCents ?? 0) > 0).toBe(true);
    expect(negative?.params.lossCents).toBe((negative?.params.uncoveredCents ?? 0) - 2_066);
  });

  it('cuenta también las exenciones por recomendación del curso (Sprint 5.25e): sin tope y sin medalla, 1.000 € de recomendación hacen gratis una campaña de 2.000 €', () => {
    const noCap = { ...defaults, exemptCapPerCampaignBps: 10_000, exemptCapPerCampaignCents: 10_000_000 };
    const without = evaluatePricingHealth(noCap, {}, { maxMedalGrantCents: 0 }).find((alert) => alert.code === 'EXEMPT_CAP_NO_REVENUE');
    const withReferral = evaluatePricingHealth(noCap, {}, { maxMedalGrantCents: 0, maxReferralExemptCents: 100_000 }).find((alert) => alert.code === 'EXEMPT_CAP_NO_REVENUE');
    expect(without?.params).toMatchObject({ netCents: 100_000, maxExemptCents: 100_000 });
    expect(withReferral?.params).toMatchObject({ netCents: 200_000, exemptCents: 200_000, maxExemptCents: 200_000 });
    expect(withReferral?.fingerprint).not.toBe(without?.fingerprint);
  });

  it('la huella cambia con los topes: una aceptación anterior deja de valer', () => {
    const one = evaluatePricingHealth({ ...defaults, exemptCapPerCampaignBps: 7_500 }, {}, { maxMedalGrantCents: 200_000 }).find((alert) => alert.code === 'EXEMPT_CAP_NEGATIVE');
    const two = evaluatePricingHealth({ ...defaults, exemptCapPerCampaignBps: 8_000 }, {}, { maxMedalGrantCents: 200_000 }).find((alert) => alert.code === 'EXEMPT_CAP_NEGATIVE');
    expect(one?.fingerprint).not.toBe(two?.fingerprint);
  });
});
