import type { InitiativeStatus } from '@/generated/prisma/enums';
import { korumGatewayCost, type GatewayTermsFacts } from './gateway-cover-rules';
import { withoutVat, withVatOnTop } from './vat';

/**
 * Auto-Impulso de KORUM (Sprint 5.21; decisiones 81 y 236 a 240; Regla 02 §7). Funciones puras: el servicio de la consola y la tarea de vencimiento las llaman
 * dentro de su transacción.
 *
 * **No es dinero:** es una **bonificación comercial discrecional sobre la comisión de KORUM**, nunca una donación, una aportación ni una transferencia a la hucha.
 * El Super-Admin lo deja «armado» en una campaña con presupuesto que recauda, sin que lo vea nadie más (decisión 239). Al cerrar la campaña en su fecha, cuando
 * ya no entra ningún pago, si las familias no llegaron a la meta y lo que falta cabe en el tope, la campaña pasa a conseguida con una bonificación de lo que
 * falta exacto: al liquidar, KORUM cobra de comisión `C − X` y la entidad recibe lo mismo que si las familias hubieran llegado. Lo recaudado sigue siendo solo
 * dinero real (decisión 240). La factura lleva la comisión entera y debajo la bonificación en negativo, con el IVA solo sobre lo que queda.
 *
 * **Tope (decisión 81):** `X ≤ C − F(P)`. `C` es la comisión por tramos de la campaña (con el IVA dentro); `P`, lo que KORUM paga de PAYCOMET en ella sin
 * recuperarlo de la meta (`korumGatewayCost`); y `F(P)`, el menor importe con el IVA dentro cuya base cubre `P` (`P × 1,21`): así la comisión que queda paga,
 * como poco, ese coste. Sin `P`, el tope es la comisión entera y la factura puede quedar en 0 €. Ejemplo: comisión de 350,00 € y `P` de 50,00 € → tope de
 * 350,00 € − 60,50 € = 289,50 €.
 */

export type SelfBoostRejection = 'NOT_FOUND' | 'NOT_BUDGET' | 'NOT_FUNDRAISING' | 'PAST_DEADLINE' | 'ORG_ARCHIVED' | 'SUSPENDED' | 'NEGATIVE_RETURN' | 'NO_ROOM' | 'ALREADY_ARMED' | 'NOT_ARMED';

export class SelfBoostNotAllowedError extends Error {
  constructor(
    readonly initiativeId: number,
    readonly reason: SelfBoostRejection,
    detail: string
  ) {
    super(`No se puede armar ni desarmar el Auto-Impulso de la iniciativa ${initiativeId}: ${detail}.`);
    this.name = 'SelfBoostNotAllowedError';
  }
}

/** Lo que falta para la meta, en céntimos. Nunca negativo. */
export function missingToGoal(goalCents: number, raisedCents: number): number {
  return Math.max(0, goalCents - raisedCents);
}

/**
 * El menor importe con el IVA dentro cuya base cubre `costCents` (`withoutVat(importe) ≥ costCents`): lo que la comisión tiene que conservar para pagar ese
 * coste con su IVA. La base crece de céntimo en céntimo (o se queda igual) al subir el importe, así que se ajusta en pocos pasos desde `coste × 1,21`.
 */
export function grossCovering(costCents: number): number {
  if (costCents <= 0) return 0;
  let grossCents = withVatOnTop(costCents);
  while (withoutVat(grossCents) < costCents) grossCents += 1;
  while (grossCents > 0 && withoutVat(grossCents - 1) >= costCents) grossCents -= 1;
  return grossCents;
}

/** Lo que dice el tope de una campaña: su comisión por tramos (con el IVA dentro) y cómo paga su pasarela. */
export interface SelfBoostTerms extends GatewayTermsFacts {
  bracketFeeCents: number;
}

/** Tope de la bonificación de una campaña (decisión 81). 0 fuera de una campaña con presupuesto o si la comisión no cubre lo que KORUM paga de PAYCOMET. */
export function selfBoostCapCents(terms: SelfBoostTerms): number {
  if (terms.format !== 'BUDGET') return 0;
  return Math.max(0, terms.bracketFeeCents - grossCovering(korumGatewayCost(terms).totalCents));
}

/** Lo que hace el cierre de una campaña en su fecha con su Auto-Impulso (decisión 239). */
export type SelfBoostCloseOutcome =
  | { kind: 'NOT_ARMED' }
  /** Las familias llegaron a la meta: no se aplica nada. */
  | { kind: 'GOAL_MET' }
  /** La campaña o su entidad están suspendidas: KORUM no la completa y vence como siempre. */
  | { kind: 'SUSPENDED'; gapCents: number; capCents: number }
  /** Lo que falta pasa del tope: vence como siempre. */
  | { kind: 'OVER_CAP'; gapCents: number; capCents: number }
  /** Se aplica la bonificación de lo que falta exacto. */
  | { kind: 'APPLY'; amountCents: number; capCents: number };

export function selfBoostAtClose(input: SelfBoostTerms & { armed: boolean; raisedCents: number; goalCents: number; suspended: boolean }): SelfBoostCloseOutcome {
  if (!input.armed || input.format !== 'BUDGET') return { kind: 'NOT_ARMED' };
  const gapCents = missingToGoal(input.goalCents, input.raisedCents);
  if (gapCents === 0) return { kind: 'GOAL_MET' };
  const capCents = selfBoostCapCents(input);
  if (input.suspended) return { kind: 'SUSPENDED', gapCents, capCents };
  if (gapCents > capCents) return { kind: 'OVER_CAP', gapCents, capCents };
  return { kind: 'APPLY', amountCents: gapCents, capCents };
}

/**
 * ¿Se puede armar ahora? Devuelve el motivo, o `null` si sí. Solo en una campaña con presupuesto que recauda y antes de su fecha (después la cierra la tarea
 * de vencimiento), sin armar ya y con sitio para una bonificación. La entidad archivada y la suspensión las mira el servicio.
 */
export function armRejection(initiative: SelfBoostTerms & { status: InitiativeStatus; closesAt: Date; selfBoostArmedAt: Date | null }, now: Date): SelfBoostRejection | null {
  // Una taquilla o una venta de vales no tienen una comisión por tramos sobre la que bonificar (decisión 33).
  if (initiative.format !== 'BUDGET') return 'NOT_BUDGET';
  if (initiative.status !== 'FUNDRAISING') return 'NOT_FUNDRAISING';
  if (initiative.closesAt.getTime() <= now.getTime()) return 'PAST_DEADLINE';
  if (initiative.selfBoostArmedAt !== null) return 'ALREADY_ARMED';
  if (selfBoostCapCents(initiative) <= 0) return 'NO_ROOM';
  return null;
}

/**
 * ¿Se puede desarmar ahora? Mientras la campaña recaude y antes de su fecha, como al armarlo (decisión 239): llegada la fecha, la tarea de vencimiento es la
 * que decide con lo que falta entonces, y desarmarlo en ese rato cambiaría el resultado de un cierre que ya tocaba.
 */
export function disarmRejection(initiative: { status: InitiativeStatus; closesAt: Date; selfBoostArmedAt: Date | null }, now: Date): SelfBoostRejection | null {
  if (initiative.status !== 'FUNDRAISING') return 'NOT_FUNDRAISING';
  if (initiative.closesAt.getTime() <= now.getTime()) return 'PAST_DEADLINE';
  if (initiative.selfBoostArmedAt === null) return 'NOT_ARMED';
  return null;
}

/** Tarifas que una entidad tiene propias y que el botón «Corregir tarifas» puede subir hasta el valor global (Sprint 5.2). */
export interface OrganizationRuleFacts {
  customRules: boolean;
  fullIntegrityCheckCents: number;
  ticketFeeFixedCents: number;
  ticketFeeBps: number;
  voucherFeeFixedCents: number;
  voucherFeeBps: number;
}

export interface GlobalRuleFacts {
  fullIntegrityCheckCents: number;
  ticketFeeFixedCents: number;
  ticketFeeBps: number;
  voucherFeeFixedCents: number;
  voucherFeeBps: number;
}

export interface NegativeReturnFixPlan {
  /** Campos de la entidad que suben al valor global (solo con tarifa propia y solo los que están por debajo). */
  organization: Partial<Pick<OrganizationRuleFacts, 'fullIntegrityCheckCents' | 'ticketFeeFixedCents' | 'ticketFeeBps' | 'voucherFeeFixedCents' | 'voucherFeeBps'>>;
  /** Hay algo que corregir pero la campaña ya está publicada y no se toca (la pantalla lo explica). */
  publishedLeftUntouched: boolean;
}

/**
 * Qué hace el botón «Corregir tarifas en 1 clic» (decisión del promotor, 2026-11-11): solo lo que no se ha prometido. Corrige las tarifas de la
 * entidad para sus próximas campañas; una campaña publicada no se toca (ni su cobertura de pasarela). «KORUM cubre la pasarela» solo existe en campañas
 * publicadas (decisión 174) y este botón no la toca.
 *
 * Desde el Sprint 5.18 (decisión 87) cada taquilla y venta de vales guarda los Gastos de gestión digital con los que se publicó: subir los de la entidad no cambia
 * las que ya venden, así que se suben aunque tenga alguna abierta. La publicada que pierde por sus gastos sigue con los suyos, y la pantalla lo explica.
 */
export function planNegativeReturnFix(
  initiative: { status: InitiativeStatus; absorbsGatewayCostByKorum: boolean; ticketSubtype?: string | null; format?: string },
  organization: OrganizationRuleFacts,
  global: GlobalRuleFacts
): NegativeReturnFixPlan {
  const raise: NegativeReturnFixPlan['organization'] = {};
  // Una venta de vales pierde por su tarifa propia: se corrige esa, no la de las entradas.
  const voucherSale = initiative.ticketSubtype === 'VOUCHER';
  let feesRaised = false;
  if (organization.customRules) {
    if (organization.fullIntegrityCheckCents < global.fullIntegrityCheckCents) raise.fullIntegrityCheckCents = global.fullIntegrityCheckCents;
    if (voucherSale) {
      if (organization.voucherFeeFixedCents < global.voucherFeeFixedCents) raise.voucherFeeFixedCents = global.voucherFeeFixedCents;
      if (organization.voucherFeeBps < global.voucherFeeBps) raise.voucherFeeBps = global.voucherFeeBps;
      feesRaised = raise.voucherFeeFixedCents !== undefined || raise.voucherFeeBps !== undefined;
    } else {
      if (organization.ticketFeeFixedCents < global.ticketFeeFixedCents) raise.ticketFeeFixedCents = global.ticketFeeFixedCents;
      if (organization.ticketFeeBps < global.ticketFeeBps) raise.ticketFeeBps = global.ticketFeeBps;
      feesRaised = raise.ticketFeeFixedCents !== undefined || raise.ticketFeeBps !== undefined;
    }
  }
  const draft = initiative.status === 'BUDGETING';
  // Una taquilla o venta de vales ya publicada conserva sus gastos: la subida vale para las siguientes, no para esta.
  const publishedSale = !draft && initiative.format === 'TICKETING' && feesRaised;
  return {
    organization: raise,
    publishedLeftUntouched: publishedSale || (!draft && initiative.absorbsGatewayCostByKorum)
  };
}

/** ¿Cambia algo el botón? Si no, no se ofrece (no hay nada que corregir sin romper lo prometido). */
export function fixHasEffect(plan: NegativeReturnFixPlan): boolean {
  return Object.keys(plan.organization).length > 0;
}
