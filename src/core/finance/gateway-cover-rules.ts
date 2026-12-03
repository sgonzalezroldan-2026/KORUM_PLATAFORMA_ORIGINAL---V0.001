import { bpsOf } from './money';

/** Las cifras guardadas de una campaña con presupuesto que dicen qué hay dentro de su meta (Regla 02 §1). */
export interface GoalLinesFacts {
  goalCents: number;
  costMatCents: number;
  costInstCents: number;
  contingencyBps: number;
  bracketFeeCents: number;
  maintFeeCents: number;
  gatewayFeeCents: number;
}

/**
 * Si la línea de la pasarela está dentro de la meta (Sprint 5.20a2, auditoría financiera). En toda campaña con presupuesto publicada con las reglas de
 * siempre, las cuatro líneas suman la meta al céntimo. Una publicada antes con «KORUM asume la pasarela» del modelo anterior (como la #8 de la semilla) la
 * dejó fuera: su meta es el proyecto sin la pasarela. En esa campaña la marca no se puede quitar (decisión 174): al liquidar se retendría una pasarela que
 * nunca se pidió a las familias y el proyecto recibiría menos de lo que dice su ficha. La base de datos lo vuelve a comprobar con la misma cuenta
 * (`initiative_gateway_terms_locked`).
 */
export function gatewayLineInGoal(facts: GoalLinesFacts): boolean {
  const baseCents = facts.costMatCents + facts.costInstCents;
  return baseCents + bpsOf(baseCents, facts.contingencyBps) + facts.bracketFeeCents + facts.maintFeeCents + facts.gatewayFeeCents <= facts.goalCents;
}
