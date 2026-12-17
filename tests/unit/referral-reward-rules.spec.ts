import { describe, expect, it } from 'vitest';
import {
  courseEndsAt,
  inCourseChangeGap,
  normalizeNif,
  referralExemptionDecisionSchema,
  referralExemptionExpiresAt,
  referralLotUnused,
  referralRewardDecision,
  referralRewardUsage,
  sameNif,
  sharesSigner,
  type ReferralRewardFacts
} from '@/core/entity/referral-reward-rules';

/** Sprint 5.25e · Reglas de la exención por recomendación (decisión 84 y decisiones del promotor del 2026-12-17). */

const FACTS: ReferralRewardFacts = {
  programActive: true,
  rewardedThisCourse: 0,
  rewardsPerYear: 3,
  referrerClosed: false,
  referrerLeaving: false,
  referrerSuspended: false,
  referrerForProfitSchool: false,
  sharedSigner: false,
  sameNif: false,
  reciprocalEarlier: false
};

describe('si se premia una recomendación', () => {
  it('se premia si no aplica ningún motivo, hasta el tope del curso', () => {
    expect(referralRewardDecision(FACTS)).toEqual({ grant: true });
    expect(referralRewardDecision({ ...FACTS, rewardedThisCourse: 2 })).toEqual({ grant: true });
    expect(referralRewardDecision({ ...FACTS, rewardedThisCourse: 3 })).toEqual({ grant: false, reason: 'YEAR_CAP' });
  });

  it('cada motivo por separado', () => {
    const cases: Array<[Partial<ReferralRewardFacts>, string]> = [
      [{ programActive: false }, 'PROGRAM_OFF'],
      [{ referrerClosed: true }, 'REFERRER_CLOSED'],
      [{ referrerLeaving: true }, 'REFERRER_LEAVING'],
      [{ referrerSuspended: true }, 'REFERRER_SUSPENDED'],
      [{ referrerForProfitSchool: true }, 'FOR_PROFIT_SCHOOL'],
      [{ sharedSigner: true }, 'SAME_PEOPLE'],
      [{ sameNif: true }, 'SAME_NIF'],
      [{ reciprocalEarlier: true }, 'RECIPROCAL']
    ];
    for (const [facts, reason] of cases) expect(referralRewardDecision({ ...FACTS, ...facts })).toEqual({ grant: false, reason });
  });

  it('con varios, el primero en el orden de la consola', () => {
    expect(referralRewardDecision({ ...FACTS, programActive: false, rewardedThisCourse: 9 })).toEqual({ grant: false, reason: 'PROGRAM_OFF' });
    expect(referralRewardDecision({ ...FACTS, referrerClosed: true, referrerLeaving: true })).toEqual({ grant: false, reason: 'REFERRER_CLOSED' });
    expect(referralRewardDecision({ ...FACTS, sharedSigner: true, sameNif: true, reciprocalEarlier: true })).toEqual({ grant: false, reason: 'SAME_PEOPLE' });
  });
});

describe('las mismas personas o el mismo NIF', () => {
  it('el NIF se compara sin espacios, guiones, puntos ni mayúsculas; vacío nunca coincide', () => {
    expect(normalizeNif(' g-12.345 678 ')).toBe('G12345678');
    expect(sameNif('g-12.345.678', 'G12345678')).toBe(true);
    expect(sameNif('G12345678', 'G87654321')).toBe(false);
    expect(sameNif(null, null)).toBe(false);
    expect(sameNif('', '')).toBe(false);
  });

  it('una persona firma en las dos: la misma cuenta o el mismo email', () => {
    const a = [{ userId: 'u1', canonicalEmail: 'ana@colegio.test' }];
    expect(sharesSigner(a, [{ userId: 'u1', canonicalEmail: 'otra@colegio.test' }])).toBe(true);
    expect(sharesSigner(a, [{ userId: 'u2', canonicalEmail: 'ana@colegio.test' }])).toBe(true);
    expect(sharesSigner(a, [{ userId: 'u2', canonicalEmail: 'luis@club.test' }])).toBe(false);
    expect(sharesSigner([{ userId: 'u1', canonicalEmail: null }], [{ userId: 'u2', canonicalEmail: null }])).toBe(false);
  });
});

describe('hasta cuándo vale', () => {
  it('el curso termina a las 00:00 de España del 22 de agosto, antes del corte de cupos', () => {
    expect(courseEndsAt('2026-2027').toISOString()).toBe('2027-08-21T22:00:00.000Z');
    expect(() => courseEndsAt('2026')).toThrow(RangeError);
    // Las dos horas del cambio de curso (00:00 de España del 22 de agosto, 22:00 UTC del 21, hasta las 00:00 UTC): no se decide nada.
    expect(inCourseChangeGap(new Date('2027-08-21T21:59:59Z'))).toBe(false);
    expect(inCourseChangeGap(new Date('2027-08-21T22:00:00Z'))).toBe(true);
    expect(inCourseChangeGap(new Date('2027-08-21T23:59:59Z'))).toBe(true);
    expect(inCourseChangeGap(new Date('2027-08-22T00:00:00Z'))).toBe(false);
  });

  it('su plazo desde que se concede o, si llega antes, el final del curso', () => {
    // 15 de noviembre + 3 meses: vale hasta el 15 de febrero entero.
    expect(referralExemptionExpiresAt(new Date('2026-11-15T10:00:00Z'), '2026-2027', 3).toISOString()).toBe('2027-02-15T23:00:00.000Z');
    // 1 de julio + 3 meses pasaría del curso: vale hasta el 21 de agosto.
    expect(referralExemptionExpiresAt(new Date('2027-07-01T10:00:00Z'), '2026-2027', 3).toISOString()).toBe('2027-08-21T22:00:00.000Z');
  });

  it('la consola solo la cambia sin usar, sin cerrar y en plazo', () => {
    const now = new Date('2026-12-01T10:00:00Z');
    const lot = { grantedCents: 10_000, remainingCents: 10_000, expiredAt: null, expiresAt: new Date('2027-02-15T23:00:00Z') };
    expect(referralLotUnused(lot, now)).toBe(true);
    expect(referralLotUnused({ ...lot, remainingCents: 4_000 }, now)).toBe(false);
    expect(referralLotUnused({ ...lot, expiredAt: now }, now)).toBe(false);
    expect(referralLotUnused(lot, new Date('2027-02-15T23:00:00Z'))).toBe(false);
  });
});

describe('lo que manda la consola', () => {
  const explanation = 'La entidad recomendada cerró su cuenta al poco de publicar.';
  it('cambiar dentro de los límites del programa o anular, siempre con una explicación válida', () => {
    expect(referralExemptionDecisionSchema.safeParse({ action: 'CHANGE', cents: 15_000, explanation }).success).toBe(true);
    expect(referralExemptionDecisionSchema.safeParse({ action: 'CANCEL', explanation }).success).toBe(true);
    expect(referralExemptionDecisionSchema.safeParse({ action: 'CHANGE', cents: 99, explanation }).success).toBe(false);
    expect(referralExemptionDecisionSchema.safeParse({ action: 'CHANGE', cents: 1_000_001, explanation }).success).toBe(false);
    expect(referralExemptionDecisionSchema.safeParse({ action: 'CHANGE', cents: 150.5, explanation }).success).toBe(false);
    expect(referralExemptionDecisionSchema.safeParse({ action: 'CANCEL', explanation: 'corta' }).success).toBe(false);
    expect(referralExemptionDecisionSchema.safeParse({ action: 'CANCEL', explanation, cents: 100 }).success).toBe(false);
  });
});

describe('lo que el panel dice de una concedida', () => {
  const now = new Date('2026-12-01T10:00:00Z');
  const lot = { grantedCents: 10_000, remainingCents: 10_000, expiredCents: 0, expiredAt: null, expiresAt: new Date('2027-03-01T23:00:00Z') };

  it('entera, con una parte usada o ya usada', () => {
    expect(referralRewardUsage(lot, now)).toEqual({ leftCents: 10_000, usage: 'AVAILABLE' });
    expect(referralRewardUsage({ ...lot, remainingCents: 2_500 }, now)).toEqual({ leftCents: 2_500, usage: 'PARTIAL' });
    expect(referralRewardUsage({ ...lot, remainingCents: 0 }, now)).toEqual({ leftCents: 0, usage: 'USED' });
  });

  it('caducada: cerrada por la tarea (o el cambio de curso) o pasada su fecha aunque aún no se haya cerrado', () => {
    expect(referralRewardUsage({ ...lot, remainingCents: 0, expiredCents: 10_000, expiredAt: now }, now)).toEqual({ leftCents: 0, usage: 'EXPIRED' });
    expect(referralRewardUsage(lot, new Date('2027-03-02T00:00:00Z'))).toEqual({ leftCents: 0, usage: 'EXPIRED' });
    // Usada entera y pasada su fecha sin cerrarse: sigue siendo «usada» (no se perdió nada), como la ve la consola.
    expect(referralRewardUsage({ ...lot, remainingCents: 0 }, new Date('2027-03-02T00:00:00Z'))).toEqual({ leftCents: 0, usage: 'USED' });
  });
});
