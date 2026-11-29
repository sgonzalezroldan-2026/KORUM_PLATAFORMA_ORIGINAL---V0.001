import { academicYearFor } from '@/core/finance/academic-year';

/**
 * Medallas que suben solas (Sprint 5.18a, P23). Funciones puras: los umbrales y las becas salen de `MedalTierConfig` (motor de reglas de la consola).
 *
 * - **Qué cuenta (decisión 132):** cada campaña con presupuesto que termina de liquidarse, también las redimensionadas por votación y las de una categoría
 *   exenta; las entradas y los vales no, porque la beca solo sirve en campañas. Cuenta en el curso de cupos en que se liquida.
 * - **Nunca baja (decisión 133):** una campaña contada sigue contando y el nivel solo sube; el curso nuevo pone a 0 el contador del curso, no el nivel.
 * - **Beca al subir (decisión 134):** al momento, la diferencia entre la beca del nivel nuevo y la que ya recibió en el curso (`Organization.medalGrantCourseCents`,
 *   no la beca actual del nivel anterior: la consola puede cambiar las becas a mitad de curso). En todo el curso, la entidad disfruta como máximo de la beca del
 *   nivel más alto que alcanzó; el curso siguiente empieza con la beca entera de su nivel.
 */

export interface MedalTierRule {
  rank: number;
  campaignsRequired: number;
  grantCents: number;
}

/** Nivel que corresponde a las campañas conseguidas del curso, sin bajar nunca del que ya se tiene. */
export function rankAfterCampaigns(tiers: readonly MedalTierRule[], currentRank: number, campaignsThisYear: number): number {
  let rank = Math.max(0, currentRank);
  for (const tier of tiers) {
    if (tier.campaignsRequired > 0 && campaignsThisYear >= tier.campaignsRequired && tier.rank > rank) rank = tier.rank;
  }
  return rank;
}

/** Beca de un nivel con las reglas vigentes; sin medalla (o un nivel que la consola ya no tiene), 0. */
export function grantForRank(tiers: readonly MedalTierRule[], rank: number): number {
  return tiers.find((tier) => tier.rank === rank)?.grantCents ?? 0;
}

/**
 * Beca que se suma al subir a `toRank` cuando en el curso ya se concedieron `grantedThisCourseCents`: lo que falta para llegar a la beca del nivel nuevo, nunca
 * negativo (si ya se recibió más, no se quita nada). Devuelve también lo concedido en el curso tras la subida, que nunca baja.
 */
export function levelUpGrant(tiers: readonly MedalTierRule[], grantedThisCourseCents: number, toRank: number): { grantCents: number; grantedThisCourseCents: number } {
  const target = grantForRank(tiers, toRank);
  if (!Number.isSafeInteger(target) || target < 0 || !Number.isSafeInteger(grantedThisCourseCents) || grantedThisCourseCents < 0) {
    throw new RangeError(`Beca de medalla no válida al subir al nivel ${toRank}.`);
  }
  return { grantCents: Math.max(0, target - grantedThisCourseCents), grantedThisCourseCents: Math.max(grantedThisCourseCents, target) };
}

/** Días que el panel celebra una subida de nivel. */
export const MEDAL_CELEBRATION_DAYS = 30;

/**
 * `true` mientras dura la celebración de la última subida de nivel: 30 días y solo dentro del mismo curso de cupos (`period`, el de la entidad, frente al curso
 * de la subida). Una subida de agosto no se celebra en el curso nuevo, con su contador ya a 0.
 */
export function isMedalCelebrationActive(reachedAt: Date | null, medalRank: number, now: Date, period: string | null): boolean {
  if (!reachedAt || medalRank < 1) return false;
  if (period !== null && academicYearFor(reachedAt) !== period) return false;
  const elapsed = now.getTime() - reachedAt.getTime();
  return elapsed >= 0 && elapsed < MEDAL_CELEBRATION_DAYS * 24 * 60 * 60 * 1000;
}
