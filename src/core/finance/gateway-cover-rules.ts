import { bpsOf } from './money';
import { vatOf, withoutVat } from './vat';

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

/** Lo que dice cómo paga una campaña con presupuesto su línea de la pasarela (decisiones 161, 173 y 174). */
export interface GatewayTermsFacts {
  format: string;
  gatewayFeeCents: number;
  gatewayVatOnTop: boolean;
  absorbsGatewayCostByKorum: boolean;
}

/**
 * Lo que KORUM paga de PAYCOMET en una campaña con presupuesto y no recupera de su meta: el coste de la pasarela que decide cubrir (decisión 174: la línea sin su
 * IVA encima, o la línea entera si se publicó con el IVA dentro) o, en lo publicado con el IVA dentro y no cubierto, la cuota de esa línea (decisión 161). Con el
 * IVA encima y sin cubrirla (decisión 173), nada. En entradas y vales, nada: su gestión ya paga la pasarela. Lo usan el BI (lo que resta del neto) y el tope del
 * Auto-Impulso (decisión 81: la comisión que queda tiene que cubrir, con su IVA, este coste).
 */
export function korumGatewayCost(terms: GatewayTermsFacts): { gatewayVatCents: number; coveredGatewayCents: number; totalCents: number } {
  const isBudget = terms.format === 'BUDGET';
  const gatewayVatCents = isBudget && !terms.absorbsGatewayCostByKorum && !terms.gatewayVatOnTop ? vatOf(terms.gatewayFeeCents) : 0;
  const coveredGatewayCents = isBudget && terms.absorbsGatewayCostByKorum ? (terms.gatewayVatOnTop ? withoutVat(terms.gatewayFeeCents) : terms.gatewayFeeCents) : 0;
  return { gatewayVatCents, coveredGatewayCents, totalCents: gatewayVatCents + coveredGatewayCents };
}
