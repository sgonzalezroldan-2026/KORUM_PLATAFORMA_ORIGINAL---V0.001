/**
 * Campañas al 0 % por curso (Sprint 5.20a2, decisiones 166 y 169 a 171). Funciones puras: las usan el Estudio, para avisar en vivo, y el servidor, que vuelve a
 * contar con la fila de la entidad bloqueada antes de enviar una campaña a revisión.
 *
 * - **Cuántas:** las del motor de reglas (3 por defecto) o, si la entidad tiene las suyas en su ficha 360º, esas.
 * - **Qué ocupa una plaza (decisión 170):** una campaña desde que se envía a la revisión del Super-Admin, mientras su revisión siga viva (pendiente, aprobada o
 *   publicada sola) y la campaña no se devuelva al 100 % ni se cancele. Se libera si la revisión se rechaza, la entidad la retira o
 *   descarta el borrador de una aprobada sin publicar. Cuenta en el curso del envío que ocupa la plaza (el primero que sigue vivo).
 * - **La siguiente (decisión 171):** se calcula como una campaña normal, con la comisión de su tramo (y lo que quede de importe exento y de beca), sin revisión.
 * - **Una campaña no cuenta contra sí misma:** la que ya tiene su plaza (en revisión, o aprobada y por publicar) la conserva, aunque el curso haya cambiado.
 */
import { z } from 'zod';

/** Tope que admite la consola (y la base de datos, con su CHECK). 0 deja sin campañas al 0 % a la entidad o a todas. */
export const EXEMPT_CAMPAIGNS_PER_YEAR_MAX = 100;
export const exemptCampaignsPerYearSchema = z.number().int().min(0).max(EXEMPT_CAMPAIGNS_PER_YEAR_MAX);

export interface ExemptSlots {
  /** Campañas al 0 % que puede enviar la entidad en el curso. */
  cap: number;
  /** Las que ya ocupan plaza en el curso de hoy. */
  usedCount: number;
  /** Campañas que tienen su plaza, de este curso o de uno anterior. */
  holderIds: readonly number[];
}

/** Lo que aplica a la entidad: lo suyo si lo tiene; si no, lo global. */
export const effectiveExemptCampaignsPerYear = (organizationCap: number | null, globalCap: number): number => organizationCap ?? globalCap;

/** ¿Esta campaña puede ir al 0 %? Sí si ya tiene su plaza o si queda alguna en el curso. Sin datos de plazas (pizarras de prueba), sí. */
export function exemptSlotAvailable(slots: ExemptSlots | undefined, initiativeId: number | null): boolean {
  if (!slots) return true;
  if (initiativeId !== null && slots.holderIds.includes(initiativeId)) return true;
  return slots.usedCount < slots.cap;
}

/** Las que le quedan en el curso (nunca negativo: bajar el tope no quita las ya enviadas). */
export const exemptSlotsLeft = (slots: ExemptSlots): number => Math.max(0, slots.cap - slots.usedCount);
