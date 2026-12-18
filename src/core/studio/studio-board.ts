import { calculateStudioBudgetTCO, calculateStudioTicketingTCO, evaluateMaintenanceCapShutoff, type BracketConfig, type GatewayRates } from '@/core/finance/tco.service';
import { evaluateSemanticLock } from '@/core/security/semantic-lock';
import { exemptPurposeBlockers, needsExemptReview, type ExemptPurposeBlocker } from './exempt-review-rules';
import { exemptSlotAvailable, type ExemptSlots } from './exempt-slots';
import { goalAboveCap, MAX_GOAL_CENTS } from './goal-cap';
import { endOfDayInMadrid, madridIsoDate, TICKETING_CATEGORY, VOUCHER_SALE_MAX_DAYS, type StudioDraft, type StudioVertical } from './studio-draft';
import { storedBudgetBoard } from './stored-board';
import { computeVoucherBoard, voucherUnits, voucherValidityProblem, type VoucherBoard } from './voucher-board';

/**
 * Pizarra del Estudio y requisitos para publicar (Sprint 4.3, `recalcStudioTCO` del prototipo). Funciones puras: la pantalla las llama en cada
 * pulsación para enseñar la pizarra en vivo y el servidor las vuelve a llamar al guardar y al publicar, con las reglas y los cupos que lee él mismo.
 * Toda la aritmética es del motor TCO (`src/core/finance/tco.service.ts`): aquí solo se eligen sus entradas.
 */

const DAY_MS = 86_400_000;
/** Tope absoluto de duración (Regla 02 §4): ni el motor de reglas lo sube. Igual que `MAX_CAMPAIGN_DAYS_LIMIT` de la ventana de 90 días. */
const MAX_CAMPAIGN_DAYS_LIMIT = 75;

export interface StudioCategory {
  name: string;
  icon: string;
  rule: 'EXEMPT' | 'BRACKETS';
}

/** Todo lo que el Estudio necesita saber de la entidad y de la plataforma. Lo carga el servidor, nunca el navegador. */
export interface StudioContext {
  vertical: StudioVertical;
  bracket: BracketConfig;
  gateway: GatewayRates;
  /** Importe de aportación sugerido de la entidad, con el que se estima el número de cobros. */
  donationTicketCents: number;
  /** Los retos por grupos de toda la entidad están encendidos (Sprint 5.27a, decisión 266). Solo lo trae la pantalla del Estudio; sin él, se dan por encendidos. */
  challengesEnabled?: boolean;
  /** La última campaña con presupuesto que ya terminó, para orientar al fijar la meta (Sprint 5.25b, R-19). Solo lo trae la pantalla del Estudio. */
  lastCampaign?: { title: string; contributions: number } | null;
  exemptRemainingCents: number;
  medalGrantAvailableCents: number;
  /** Exención por recomendación vigente (Sprint 5.25e, decisión 84). Sin ella (pizarras de prueba), 0. */
  referralExemptAvailableCents?: number;
  /**
   * Partes vigentes de la exención con su último día (Sprint 5.18a2, decisión 135), en su orden de uso: la pizarra dice hasta cuándo vale cada una y, si la beca caduca
   * antes que el exento, se gasta primero. Sin ellas (pizarras de prueba), primero el exento.
   */
  exemptionLots?: ReadonlyArray<{ kind: 'DEFAULT' | 'MEDAL' | 'REFERRAL'; remainingCents: number; lastDay: string }>;
  /** Tope de descuento por campaña de la entidad (decisión 136). Sin él, no hay tope. */
  exemptCap?: { maxCents: number; maxBps: number };
  medalRank: number;
  maint: { active: boolean; perInitCents: number; annualCapCents: number; paidCents: number };
  ticketFee: { fixedCents: number; pctBps: number };
  /** Gastos de gestión digital de los vales: por compra, con su tarifa propia (Sprint 5.14a). */
  voucherFee: { fixedCents: number; pctBps: number };
  /** Colegio con ánimo de lucro (`isForProfitSchool`): no se le ofrece la aportación «sin producto» (decisión 65) ni publica campañas con presupuesto (decisiones 42 y 51). */
  forProfitSchool: boolean;
  maxCampaignDays: number;
  categories: readonly StudioCategory[];
  kybVerified: boolean;
  /** La entidad ha pedido la baja o KORUM la cierra (Sprint 5.10d): no se publica nada nuevo; lo que está en marcha termina con sus reglas. */
  entityLeaving?: boolean;
  /** La entidad tiene una deuda con KORUM vencida y sin desbloquear (Sprint 5.20c, decisión 192): no se publica nada nuevo; lo que está en marcha sigue. */
  entityDebtOverdue?: boolean;
  /** Último cambio de las tarifas de la entidad (ISO), si consta (Sprint 5.18): va con las condiciones aceptadas para saber si lo que cambió fue la tarifa. */
  tariffsChangedAt?: string | null;
  /** Meta máxima que aplica a la entidad (Sprint 5.18b, decisión 146): la suya o, sin ella, la global. `null` o ausente: sin límite. */
  goalCapCents?: number | null;
  /**
   * Plazas de campañas al 0 % del curso (Sprint 5.20a2, decisiones 166 y 169 a 171). Sin ellas (pizarras de prueba), no hay tope. Con todas ocupadas, una campaña nueva
   * de una categoría al 0 % se calcula con la comisión de su tramo y no pasa por la revisión.
   */
  exemptSlots?: ExemptSlots;
}

export interface SemanticLockView {
  /** La categoría elegida es de las que no pagan comisión. */
  requested: boolean;
  /** El texto habla de equipamiento o infraestructura: la exención no se aplica. */
  blocked: boolean;
  /** Palabra que lo ha bloqueado, para explicárselo a la entidad. */
  term: string | null;
  /**
   * La entidad ya ha usado las campañas al 0 % de este curso (decisión 171): esta se calcula con la comisión de su tramo. Solo si la categoría lo pide y el candado
   * de palabras no saltó (si saltó, manda su explicación).
   */
  slotsExhausted: boolean;
}

export interface BudgetBoard {
  kind: 'BUDGET';
  baseCents: number;
  contingencyCents: number;
  netCents: number;
  defaultExemptCents: number;
  medalExemptCents: number;
  medalSavedCents: number;
  /** Exención por recomendación que usa la campaña y lo que ahorra en comisión (Sprint 5.25e): su propia línea en la pizarra. */
  referralExemptCents: number;
  referralSavedCents: number;
  /**
   * Pizarra de una campaña ya publicada (`storedBudgetBoard`): sus cifras son las guardadas y no lleva el ahorro de cada exención, así que la pizarra no lo enseña ni
   * pinta la línea de una exención que la campaña no usó.
   */
  stored?: boolean;
  taxableCents: number;
  rateBps: number;
  bracketFeeCents: number;
  maintFeeCents: number;
  /** Solo en una pizarra calculada: una ya publicada no guarda cómo se estimó la pasarela. */
  gatewayDetail: { estTransactions: number; variableCents: number; fixedCents: number; vatCents: number; roundingCents: number } | null;
  /** La línea de la pasarela lleva su IVA encima (decisión 173): toda pizarra calculada y lo publicado desde el Sprint 5.20a2. */
  gatewayVatOnTop: boolean;
  gatewayFeeCents: number;
  goalCents: number;
  categoryExempt: boolean;
  lock: SemanticLockView;
  /** Tope de la campaña cuando deja exento sin usar (Sprint 5.18a2): lo que la campaña usa como mucho; `null` si no limita. */
  exemptCapCents?: number | null;
  /** Lo que el tope deja sin usar, para la siguiente campaña (con su plazo). */
  exemptLeftoverCents?: number;
}

export interface TicketingBoard {
  kind: 'TICKETING';
  /** Aforo completo por el precio. */
  grossCents: number;
  digitalFeeUnitCents: number;
  buyerUnitChargeCents: number;
  gatewayUnitCostCents: number;
  marginPerTicketCents: number;
  totalDigitalFeesCents: number;
  totalGatewayCostCents: number;
  maintFeeCents: number;
  maintShortfallCents: number;
  /** Lo que la entidad se queda con el aforo completo, descontado el mantenimiento. */
  netCents: number;
  /** Lo que entra en la hucha con el aforo completo: es la meta de la campaña (en `INC`, sin los gastos de gestión). */
  goalCents: number;
  isGatewayCovered: boolean;
}

export type StudioBoard = BudgetBoard | TicketingBoard | VoucherBoard;
export type { VoucherBoard };
export { storedBudgetBoard, voucherValidityProblem };

/** ¿Es una venta de vales? (Taquilla de tipo `VOUCHER`.) */
export const isVoucherDraft = (draft: Pick<StudioDraft, 'format' | 'ticketSubtype'>): boolean => draft.format === 'TICKETING' && draft.ticketSubtype === 'VOUCHER';

/** Categoría elegida entre las de la entidad. Una que no existe no es válida para guardar. */
export function findCategory(context: StudioContext, name: string): StudioCategory | undefined {
  return context.categories.find((category) => category.name === name);
}

/**
 * Candado semántico en vivo: una categoría al 0 % solo vale si el título y la descripción no hablan de equipamiento o infraestructura
 * («ventiladores», «toldos»). Es un filtro de buena fe; el Super-Admin revisa las campañas al 0 % (auditoría `studio.exempt_category_saved`).
 */
export function evaluateStudioLock(context: StudioContext, draft: Pick<StudioDraft, 'category' | 'title' | 'description'> & { initiativeId?: number | null }): SemanticLockView {
  const requested = findCategory(context, draft.category)?.rule === 'EXEMPT';
  if (!requested) return { requested: false, blocked: false, term: null, slotsExhausted: false };
  const result = evaluateSemanticLock(`${draft.title} ${draft.description}`);
  const slotsExhausted = !result.isBlocked && !exemptSlotAvailable(context.exemptSlots, draft.initiativeId ?? null);
  return { requested: true, blocked: result.isBlocked, term: result.matchedTerm, slotsExhausted };
}

export function computeBudgetBoard(context: StudioContext, draft: StudioDraft): BudgetBoard {
  const lock = evaluateStudioLock(context, draft);
  const categoryExempt = lock.requested && !lock.blocked && !lock.slotsExhausted;
  const tco = calculateStudioBudgetTCO({
    costMatCents: draft.costMatCents,
    costInstCents: draft.costInstCents,
    contingencyBps: draft.contingencyBps,
    isCategoryExempt: categoryExempt,
    baseExemptRemainingCents: context.exemptRemainingCents,
    medalGrantAvailableCents: context.medalGrantAvailableCents,
    referralExemptAvailableCents: context.referralExemptAvailableCents ?? 0,
    ...(context.exemptCap ? { exemptCap: context.exemptCap } : {}),
    // La parte que antes caduca se gasta primero: las partes llegan ya en su orden de uso.
    ...(context.exemptionLots ? { exemptionOrder: context.exemptionLots } : {}),
    bracketConfig: context.bracket,
    maintConfig: { active: context.maint.active, perInitCents: context.maint.perInitCents, annualCapCents: context.maint.annualCapCents, alreadyChargedOrReservedCents: context.maint.paidCents },
    gatewayConfig: { ...context.gateway, defaultDonationTicketCents: context.donationTicketCents },
    // Toda campaña nueva paga a PAYCOMET con su IVA encima (decisión 173).
    gatewayVatOnTop: true
  });
  return {
    kind: 'BUDGET',
    baseCents: tco.baseExecutionCents,
    contingencyCents: tco.contingencyCents,
    netCents: tco.netGuaranteedForSchoolCents,
    defaultExemptCents: tco.defaultExemptUsedCents,
    medalExemptCents: tco.medalExemptUsedCents,
    medalSavedCents: tco.medalSavedCents,
    referralExemptCents: tco.referralExemptUsedCents,
    referralSavedCents: tco.referralSavedCents,
    taxableCents: tco.taxableCents,
    rateBps: tco.bracketRateBps,
    bracketFeeCents: tco.bracketFeeCents,
    maintFeeCents: tco.maintFeeCents,
    gatewayDetail: { estTransactions: tco.estTransactions, variableCents: tco.rawVariableGatewayCents, fixedCents: tco.rawFixedGatewayCents, vatCents: tco.gatewayVatOnTopCents, roundingCents: tco.roundingBufferCents },
    gatewayVatOnTop: true,
    gatewayFeeCents: tco.gatewayFeeCents,
    goalCents: tco.finalGoalCents,
    categoryExempt,
    lock,
    exemptCapCents: tco.exemptCapAppliedCents,
    exemptLeftoverCents:
      tco.exemptCapAppliedCents === null
        ? 0
        : context.exemptRemainingCents + context.medalGrantAvailableCents + (context.referralExemptAvailableCents ?? 0) - tco.defaultExemptUsedCents - tco.medalExemptUsedCents - tco.referralExemptUsedCents
  };
}

/**
 * Taquilla. La meta es lo que entra en la hucha con el aforo completo: en `ADD` los gastos de gestión digital se cobran aparte y entra el
 * precio entero; en `INC` van dentro del precio y entra el precio menos esos gastos. (Con el precio entero como meta, una campaña `INC` vendida
 * por completo nunca llegaría al 100 %.) `maintFeeCents` fija el mantenimiento de una campaña ya publicada, que no se recalcula.
 */
export function computeTicketingBoard(context: StudioContext, draft: StudioDraft, frozenMaintFeeCents?: number): TicketingBoard {
  const gross = draft.ticketPriceCents * draft.ticketMax;
  const maintFeeCents =
    frozenMaintFeeCents ??
    (gross > 0
      ? evaluateMaintenanceCapShutoff({ active: context.maint.active, perInitCents: context.maint.perInitCents, annualCapCents: context.maint.annualCapCents, alreadyChargedOrReservedCents: context.maint.paidCents }).maintFeeCents
      : 0);
  const tco = calculateStudioTicketingTCO({
    ticketPriceCents: draft.ticketPriceCents,
    ticketMax: draft.ticketMax,
    feeMode: draft.ticketFeeMode,
    digitalFeeConfig: context.ticketFee,
    gatewayConfig: context.gateway,
    maintFeeCents
  });
  return {
    kind: 'TICKETING',
    grossCents: tco.grossTicketsCents,
    digitalFeeUnitCents: tco.digitalFeeUnitCents,
    buyerUnitChargeCents: tco.buyerUnitChargeCents,
    gatewayUnitCostCents: tco.gatewayUnitCostCents,
    marginPerTicketCents: tco.netKorumMarginPerTicketCents,
    totalDigitalFeesCents: tco.totalDigitalFeesCents,
    totalGatewayCostCents: tco.totalGatewayCostCents,
    maintFeeCents,
    maintShortfallCents: tco.maintShortfallCents,
    netCents: tco.netGuaranteedForSchoolCents,
    goalCents: tco.grossTicketsCents - (draft.ticketFeeMode === 'ADD' ? 0 : tco.totalDigitalFeesCents),
    isGatewayCovered: tco.isGatewayCovered
  };
}

export function computeStudioBoard(context: StudioContext, draft: StudioDraft): StudioBoard {
  if (isVoucherDraft(draft)) return computeVoucherBoard(context, draft);
  return draft.format === 'TICKETING' ? computeTicketingBoard(context, draft) : computeBudgetBoard(context, draft);
}

/** Días de campaña desde `from` hasta el cierre, redondeando hacia arriba (como `campaignDays` del cierre de campañas). */
export function campaignDaysFrom(from: Date, closesAt: Date): number {
  return Math.ceil((closesAt.getTime() - from.getTime()) / DAY_MS);
}

/** Días máximos que admite una campaña hoy: el ajuste de la consola, sin pasar nunca de 75. */
export function effectiveMaxCampaignDays(maxCampaignDays: number): number {
  return Math.min(maxCampaignDays, MAX_CAMPAIGN_DAYS_LIMIT);
}

/**
 * Último día que se puede elegir como cierre. Una campaña cierra a las 23:59 de España del día elegido, así que con `maxDays` de máximo el último día
 * válido es el anterior al de `hoy + maxDays` si ese 23:59 ya pasaría del límite: el selector de fecha y la comprobación del servidor dicen lo mismo.
 */
export function latestCloseOn(now: Date, maxDays: number): string {
  let day = madridIsoDate(new Date(now.getTime() + maxDays * DAY_MS));
  for (let guard = 0; guard < 3; guard += 1) {
    const closesAt = endOfDayInMadrid(day);
    if (closesAt && campaignDaysFrom(now, closesAt) <= maxDays) return day;
    // Un día de calendario atrás, no 24 horas: con el cambio de hora de marzo un día tiene 23 y se saltaría una fecha válida.
    const [year, month, date] = day.split('-').map(Number) as [number, number, number];
    day = new Date(Date.UTC(year, month - 1, date - 1)).toISOString().slice(0, 10);
  }
  return day;
}

/** Lo que cabe en `Initiative.goalCents`: con reglas extremas la meta calculada podría pasarlo y guardar fallaría con un error de la base de datos. */
export { MAX_GOAL_CENTS };

export type SaveProblem =
  | 'GOAL_TOO_HIGH'
  | 'TITLE_MISSING'
  | 'INVALID_CATEGORY'
  | 'CLOSING_INVALID'
  | 'CLOSING_PAST'
  | 'CLOSING_TOO_LATE'
  | 'VALIDITY_INVALID'
  | 'VALIDITY_BEFORE_CLOSE'
  | 'VALIDITY_TOO_LATE';

/** Días que admite el cierre de este borrador: los de la consola (nunca más de 75) y, en una venta de vales, nunca más de 60 (decisión 32). */
export function maxDaysFor(context: Pick<StudioContext, 'maxCampaignDays'>, draft: Pick<StudioDraft, 'format' | 'ticketSubtype'>): number {
  const max = effectiveMaxCampaignDays(context.maxCampaignDays);
  return isVoucherDraft(draft) ? Math.min(max, VOUCHER_SALE_MAX_DAYS) : max;
}

/**
 * Lo que impide guardar el borrador. Es poco: un borrador a medias se puede guardar; lo que falta para publicar lo dice `publishBlockers`. `publishedVoucher`: el
 * cierre y la validez guardados de una venta de vales ya publicada, que conserva su validez aunque pase de los 3 meses (decisión 76, Sprint 5.18b).
 */
export function saveProblems(context: StudioContext, draft: StudioDraft, now: Date, publishedVoucher?: { closesAt: Date; voucherValidUntil: Date } | null): SaveProblem[] {
  const problems: SaveProblem[] = [];
  if (computeStudioBoard(context, draft).goalCents > MAX_GOAL_CENTS) problems.push('GOAL_TOO_HIGH');
  if (draft.title.trim().length < 3) problems.push('TITLE_MISSING');
  const category = findCategory(context, draft.category);
  const validCategory = draft.format === 'TICKETING' ? draft.category === TICKETING_CATEGORY : category !== undefined && category.name !== TICKETING_CATEGORY;
  if (!validCategory) problems.push('INVALID_CATEGORY');
  const closesAt = endOfDayInMadrid(draft.closesOn);
  if (!closesAt) problems.push('CLOSING_INVALID');
  else if (closesAt.getTime() <= now.getTime()) problems.push('CLOSING_PAST');
  else if (campaignDaysFrom(now, closesAt) > maxDaysFor(context, draft)) problems.push('CLOSING_TOO_LATE');
  if (isVoucherDraft(draft)) {
    const validity = voucherValidityProblem(draft, publishedVoucher);
    if (validity) problems.push(validity);
  }
  return problems;
}

export type PublishBlocker =
  | 'KYB'
  | 'GOAL_ZERO'
  | 'STAGE_MISSING'
  | 'DESCRIPTION_MISSING'
  | 'TICKET_MAX_ZERO'
  | 'TICKET_PRICE_ZERO'
  | 'TICKET_FEE_EXCEEDS_PRICE'
  | 'MAINT_EXCEEDS_TAKINGS'
  | 'GATEWAY_NOT_COVERED'
  | 'GOAL_ABOVE_CAP'
  | 'VOUCHER_TARGET_ZERO'
  | 'VOUCHER_MAX_ZERO'
  | 'ENTITY_LEAVING'
  | 'ENTITY_DEBT_OVERDUE'
  /** Colegio con ánimo de lucro (Sprint 5.22b, decisiones 42 y 51): no publica campañas con presupuesto ni las envía a la revisión al 0 %. */
  | 'FOR_PROFIT_SCHOOL'
  | ExemptPurposeBlocker
  | SaveProblem;

/**
 * Qué falta para publicar. Los pasa quien llama a la pantalla (lista con un enlace a cada cosa) y el servidor al publicar (nunca confía en el
 * botón). Una lista vacía significa que se puede publicar. El candado semántico no impide publicar: avisa y la comisión se cobra por tramos.
 *
 * Una campaña al 0 % (Sprint 5.18a3) pide además su destino declarado y un cierre que deje tiempo a la revisión (`exemptPurposeBlockers`). Con
 * `reviewDone` (ya aprobada, o publicándose tras la revisión) ya no hace falta ese margen.
 *
 * Sprint 5.18b: no se publica una meta por encima del tope de la entidad (decisiones 77 y 146), ni una taquilla o venta de vales en la que los Gastos de gestión
 * digital no cubran el coste de PAYCOMET de algún cobro (decisiones 74 y 147: sin botón, porque pasar la gestión encima del precio no lo arregla; la tarifa la
 * corrige KORUM). Margen 0 tampoco: la Regla 02 §6 pide margen positivo.
 */
export function publishBlockers(context: StudioContext, draft: StudioDraft, board: StudioBoard, now: Date, options: { reviewDone?: boolean } = {}): PublishBlocker[] {
  const blockers: PublishBlocker[] = [...saveProblems(context, draft, now)];
  if (!context.kybVerified) blockers.push('KYB');
  if (context.entityLeaving) blockers.push('ENTITY_LEAVING');
  if (context.entityDebtOverdue) blockers.push('ENTITY_DEBT_OVERDUE');
  if (draft.stage.trim() === '') blockers.push('STAGE_MISSING');
  if (draft.description.trim() === '') blockers.push('DESCRIPTION_MISSING');
  if (board.kind === 'BUDGET') {
    if (context.forProfitSchool) blockers.push('FOR_PROFIT_SCHOOL');
    if (board.goalCents <= 0) blockers.push('GOAL_ZERO');
    if (needsExemptReview(draft, board)) {
      const exempt = exemptPurposeBlockers(draft, draft.exemptPurpose, now);
      blockers.push(...(options.reviewDone ? exempt.filter((blocker) => blocker !== 'CLOSING_TOO_SOON_FOR_REVIEW') : exempt));
    }
  } else if (board.kind === 'VOUCHER') {
    // Con tope, el tope; sin él, el objetivo orientativo (decisión del promotor del 2026-11-20): sin uno de los dos no hay meta ni barra.
    if (voucherUnits(draft) <= 0) blockers.push(draft.voucherCapped ? 'VOUCHER_MAX_ZERO' : 'VOUCHER_TARGET_ZERO');
    // Sin importe para la hucha no hay asiento posible: `reserveVouchers` rechazaría cada compra de un vale.
    if (draft.ticketPriceCents <= 0) blockers.push('TICKET_PRICE_ZERO');
    else if (draft.ticketFeeMode === 'INC' && draft.ticketPriceCents <= board.feeOneCents) blockers.push('TICKET_FEE_EXCEEDS_PRICE');
    else if (!board.isGatewayCovered) blockers.push('GATEWAY_NOT_COVERED');
    if (board.maintShortfallCents > 0) blockers.push('MAINT_EXCEEDS_TAKINGS');
  } else {
    if (draft.ticketMax <= 0) blockers.push('TICKET_MAX_ZERO');
    // Sin importe para la hucha no hay asiento posible: `reserveTickets` rechazaría cada compra (heredado del Sprint 2.3).
    if (draft.ticketPriceCents <= 0) blockers.push('TICKET_PRICE_ZERO');
    else if (draft.ticketFeeMode === 'INC' && draft.ticketPriceCents <= board.digitalFeeUnitCents) blockers.push('TICKET_FEE_EXCEEDS_PRICE');
    else if (!board.isGatewayCovered) blockers.push('GATEWAY_NOT_COVERED');
    // El mantenimiento se reserva contra el tope anual al publicar: si lo recaudable no lo cubre, la liquidación saldría en negativo.
    if (board.maintShortfallCents > 0) blockers.push('MAINT_EXCEEDS_TAKINGS');
  }
  if (goalAboveCap(board.goalCents, context.goalCapCents)) blockers.push('GOAL_ABOVE_CAP');
  return [...new Set(blockers)];
}
