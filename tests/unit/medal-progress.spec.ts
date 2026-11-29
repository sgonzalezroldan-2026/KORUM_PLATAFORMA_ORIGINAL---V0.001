import { describe, expect, it } from 'vitest';
import { grantForRank, isMedalCelebrationActive, levelUpGrant, MEDAL_CELEBRATION_DAYS, rankAfterCampaigns } from '@/core/medals/medal-progress';

/** Medallas que suben solas (Sprint 5.18a, decisiones 132 a 134), con los niveles por defecto de la consola. */
const TIERS = [
  { rank: 1, campaignsRequired: 1, grantCents: 50_000 },
  { rank: 2, campaignsRequired: 2, grantCents: 100_000 },
  { rank: 3, campaignsRequired: 3, grantCents: 200_000 }
];

describe('nivel según las campañas del curso', () => {
  it('sube al nivel más alto que permiten las campañas conseguidas', () => {
    expect(rankAfterCampaigns(TIERS, 0, 0)).toBe(0);
    expect(rankAfterCampaigns(TIERS, 0, 1)).toBe(1);
    expect(rankAfterCampaigns(TIERS, 1, 2)).toBe(2);
    expect(rankAfterCampaigns(TIERS, 2, 3)).toBe(3);
    expect(rankAfterCampaigns(TIERS, 0, 7)).toBe(3);
  });

  it('nunca baja: un curso nuevo con pocas campañas conserva el nivel que se tenía (decisión 133)', () => {
    expect(rankAfterCampaigns(TIERS, 3, 0)).toBe(3);
    expect(rankAfterCampaigns(TIERS, 2, 1)).toBe(2);
  });

  it('sigue el orden de los niveles aunque la consola los guarde desordenados, e ignora un nivel sin requisito', () => {
    expect(rankAfterCampaigns([...TIERS].reverse(), 0, 2)).toBe(2);
    expect(rankAfterCampaigns([{ rank: 1, campaignsRequired: 0, grantCents: 50_000 }], 0, 0)).toBe(0);
  });
});

describe('beca al subir de nivel (decisión 134)', () => {
  it('suma al momento lo que falta, sobre lo ya concedido en el curso, para la beca del nivel nuevo', () => {
    expect(levelUpGrant(TIERS, 0, 1)).toEqual({ grantCents: 50_000, grantedThisCourseCents: 50_000 });
    expect(levelUpGrant(TIERS, 50_000, 2)).toEqual({ grantCents: 50_000, grantedThisCourseCents: 100_000 });
    expect(levelUpGrant(TIERS, 100_000, 3)).toEqual({ grantCents: 100_000, grantedThisCourseCents: 200_000 });
    // Dos niveles de golpe: lo que falta desde lo recibido, no la suma de las dos becas.
    expect(levelUpGrant(TIERS, 50_000, 3)).toEqual({ grantCents: 150_000, grantedThisCourseCents: 200_000 });
  });

  it('en todo el curso la beca recibida nunca pasa de la del nivel más alto alcanzado', () => {
    const toSilver = levelUpGrant(TIERS, grantForRank(TIERS, 1), 2);
    const toGold = levelUpGrant(TIERS, toSilver.grantedThisCourseCents, 3);
    expect(grantForRank(TIERS, 1) + toSilver.grantCents + toGold.grantCents).toBe(grantForRank(TIERS, 3));
  });

  it('si la consola cambia la beca del nivel anterior a mitad de curso, cuenta lo que la entidad recibió de verdad (auditoría financiera del 5.18a)', () => {
    // Recibió 500 € de Bronce; después Bronce baja a 200 €: subir a Plata da 500 €, no 800 €.
    const cheaperBronze = [{ ...TIERS[0]!, grantCents: 20_000 }, TIERS[1]!, TIERS[2]!];
    expect(levelUpGrant(cheaperBronze, 50_000, 2)).toEqual({ grantCents: 50_000, grantedThisCourseCents: 100_000 });
    // Y al revés: Bronce sube a 800 € después de recibir 500 €: subir a Plata da también 500 €, hasta la beca de Plata.
    const dearerBronze = [{ ...TIERS[0]!, grantCents: 80_000 }, TIERS[1]!, TIERS[2]!];
    expect(levelUpGrant(dearerBronze, 50_000, 2)).toEqual({ grantCents: 50_000, grantedThisCourseCents: 100_000 });
  });

  it('si ya recibió más que la beca del nivel nuevo, no suma ni quita nada y lo concedido no baja', () => {
    expect(levelUpGrant(TIERS, 100_000, 2)).toEqual({ grantCents: 0, grantedThisCourseCents: 100_000 });
    expect(levelUpGrant([{ rank: 1, campaignsRequired: 1, grantCents: 80_000 }, { rank: 2, campaignsRequired: 2, grantCents: 50_000 }], 80_000, 2)).toEqual({ grantCents: 0, grantedThisCourseCents: 80_000 });
    expect(grantForRank(TIERS, 0)).toBe(0);
  });

  it('rechaza una beca o un concedido que no son enteros seguros y no negativos', () => {
    expect(() => levelUpGrant([{ rank: 1, campaignsRequired: 1, grantCents: Number.MAX_SAFE_INTEGER + 2 }], 0, 1)).toThrow(RangeError);
    expect(() => levelUpGrant(TIERS, -1, 1)).toThrow(RangeError);
    expect(() => levelUpGrant(TIERS, 0.5, 1)).toThrow(RangeError);
  });
});

describe('celebración de la subida', () => {
  const reachedAt = new Date('2027-02-01T10:00:00.000Z');
  const course = '2026-2027';
  it('dura 30 días desde la subida y solo con medalla', () => {
    expect(isMedalCelebrationActive(reachedAt, 2, new Date('2027-02-01T10:00:00.000Z'), course)).toBe(true);
    expect(isMedalCelebrationActive(reachedAt, 2, new Date(reachedAt.getTime() + MEDAL_CELEBRATION_DAYS * 86_400_000 - 1), course)).toBe(true);
    expect(isMedalCelebrationActive(reachedAt, 2, new Date(reachedAt.getTime() + MEDAL_CELEBRATION_DAYS * 86_400_000), course)).toBe(false);
    expect(isMedalCelebrationActive(reachedAt, 0, new Date('2027-02-02T10:00:00.000Z'), course)).toBe(false);
    expect(isMedalCelebrationActive(null, 2, new Date('2027-02-02T10:00:00.000Z'), course)).toBe(false);
    expect(isMedalCelebrationActive(reachedAt, 2, new Date('2027-01-31T10:00:00.000Z'), course)).toBe(false);
  });

  it('no sigue en el curso nuevo: una subida del 10 de agosto se deja de celebrar al cambiar de curso (22 de agosto), con el contador ya a 0', () => {
    const august = new Date('2027-08-10T10:00:00.000Z');
    expect(isMedalCelebrationActive(august, 2, new Date('2027-08-20T10:00:00.000Z'), '2026-2027')).toBe(true);
    expect(isMedalCelebrationActive(august, 2, new Date('2027-08-23T10:00:00.000Z'), '2027-2028')).toBe(false);
    // Una entidad sin curso asignado conserva la regla de los 30 días.
    expect(isMedalCelebrationActive(august, 2, new Date('2027-08-23T10:00:00.000Z'), null)).toBe(true);
  });
});
