import { z } from 'zod';

/**
 * Tope de la meta (Sprint 5.18b, decisiones 77 y 146). Funciones puras: el Estudio las usa en cada pulsación, el servidor al publicar y la consola al guardar.
 *
 * - **Manda el de la entidad** si lo tiene, más alto o más bajo que el global; si no, el global; con los dos vacíos, sin límite (por defecto).
 * - Vale para toda meta que se publique desde entonces (campañas con presupuesto, taquillas y ventas de vales); lo ya publicado no cambia.
 * - No es una tarifa: no entra en las condiciones aceptadas ni en la salud de precios.
 */

/** Lo que cabe en `Initiative.goalCents` (un entero de 32 bits de PostgreSQL): el techo técnico de siempre, también de cualquier tope. */
export const MAX_GOAL_CENTS = 2_147_483_647;

/** El tope más pequeño que admite la consola: 1 €. Menos no deja publicar nada y casi siempre es una errata (euros por céntimos). */
export const MIN_GOAL_CAP_CENTS = 100;

/** Un tope de la consola: vacío (`null`, sin límite) o un entero de céntimos entre 1 € y el techo técnico. */
export const goalCapSchema = z.number().int().min(MIN_GOAL_CAP_CENTS).max(MAX_GOAL_CENTS).nullable();

/** El tope que aplica a una entidad: el suyo si lo tiene; si no, el global; `null` si no hay ninguno. */
export function effectiveGoalCapCents(organizationCapCents: number | null | undefined, globalCapCents: number | null | undefined): number | null {
  if (organizationCapCents !== null && organizationCapCents !== undefined) return organizationCapCents;
  return globalCapCents ?? null;
}

/** ¿Pasa la meta del tope? Sin tope, nunca. Una meta igual al tope sí se publica. */
export function goalAboveCap(goalCents: number, capCents: number | null | undefined): boolean {
  return capCents !== null && capCents !== undefined && goalCents > capCents;
}

/** Qué tope manda, para explicarlo en la ficha 360º: el propio, el global o ninguno. */
export function goalCapSource(organizationCapCents: number | null, globalCapCents: number | null): 'OWN' | 'GLOBAL' | 'NONE' {
  if (organizationCapCents !== null) return 'OWN';
  return globalCapCents !== null ? 'GLOBAL' : 'NONE';
}
