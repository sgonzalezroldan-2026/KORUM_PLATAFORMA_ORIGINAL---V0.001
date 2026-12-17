import { z } from 'zod';
import type { StudioBoard } from './studio-board';
import type { StudioDraft } from './studio-draft';

/**
 * Condiciones económicas que quien firma acepta al publicar una campaña, un evento o una venta de vales (Sprint 5.18, decisión 87). Función pura: la pantalla
 * las enseña en euros junto a la casilla y el servidor las vuelve a calcular con las reglas y los cupos de la base de datos; solo publica si coinciden con las
 * que se aceptaron (`termsFingerprint`). Salen de la misma pizarra del Estudio, así que dicen lo mismo que ella.
 *
 * - **Presupuesto:** la comisión de su tramo (y el porcentaje, que también paga lo recaudado de más, decisión 128), el mantenimiento y la pasarela que entra
 *   en la meta. Lo que retiene KORUM es la suma de las tres. Lo exento (importe del curso y beca de medalla) se dice aparte: no es una tarifa, es lo concedido.
 * - **Taquilla y vales:** los Gastos de gestión digital (por entrada, o por compra en los vales), el mantenimiento y la pasarela, que esos gastos ya pagan.
 *   Lo que retiene KORUM son los gastos con todo vendido (en los vales, como mucho: si cada vale fuera una compra) más el mantenimiento.
 *
 * `tariffVersion` es la fecha del último cambio de tarifas de la entidad cuando se calcularon: no entra en la huella (lo que se compara son las cifras), pero
 * sirve para decir «las tarifas han cambiado» en lugar de «han cambiado los cupos» cuando las cifras ya no coinciden.
 */

export type TariffTermsKind = 'BUDGET' | 'EVENT' | 'VOUCHER';

export interface TariffTerms {
  kind: TariffTermsKind;
  /** Taquilla y vales: gestión encima del precio (`ADD`) o incluida en él (`INC`). */
  feeMode: 'ADD' | 'INC' | null;
  /** Presupuesto: porcentaje del tramo que se aplica (0 en una categoría exenta o si todo queda exento). */
  bracketBps: number | null;
  /** Taquilla y vales: tarifa de Gastos de gestión digital (fijo + porcentaje; en los vales, por compra). */
  digitalFeeFixedCents: number | null;
  digitalFeeBps: number | null;
  /** Entradas del aforo o vales del tope u objetivo. */
  units: number | null;
  /** Vales: `true` con tope (los gastos son un máximo de verdad); `false` sin tope (`units` es el objetivo orientativo, que se puede superar). `null` en lo demás. */
  capped: boolean | null;
  goalCents: number;
  /** Presupuesto: lo que la campaña usa sin comisión (importe exento del curso y beca de medalla). */
  exemptUsedCents: number;
  /** Comisión de KORUM o, en taquilla y vales, Gastos de gestión digital con todo vendido. */
  commissionCents: number;
  /** Gastos de gestión digital de una entrada o de una compra de un vale. */
  digitalFeeUnitCents: number | null;
  maintFeeCents: number;
  gatewayCents: number;
  totalRetainedCents: number;
  tariffVersion: string | null;
}

const cents = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const nullableCents = cents.nullable();

/** Lo que manda el navegador: las condiciones que enseñó. El servidor nunca calcula con ellas; solo las compara con las suyas. */
export const tariffTermsSchema = z
  .object({
    kind: z.enum(['BUDGET', 'EVENT', 'VOUCHER']),
    feeMode: z.enum(['ADD', 'INC']).nullable(),
    bracketBps: z.number().int().min(0).max(10_000).nullable(),
    digitalFeeFixedCents: nullableCents,
    digitalFeeBps: z.number().int().min(0).max(10_000).nullable(),
    units: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
    capped: z.boolean().nullable(),
    goalCents: cents,
    exemptUsedCents: cents,
    commissionCents: cents,
    digitalFeeUnitCents: nullableCents,
    maintFeeCents: cents,
    gatewayCents: cents,
    totalRetainedCents: cents,
    tariffVersion: z.string().max(40).nullable()
  })
  .strict();

/** Tarifa de Gastos de gestión digital que aplica a un borrador de taquilla: la de vales o la de entradas. `null` en presupuesto. */
export function digitalFeeOf(context: { ticketFee: { fixedCents: number; pctBps: number }; voucherFee: { fixedCents: number; pctBps: number } }, draft: Pick<StudioDraft, 'format' | 'ticketSubtype'>) {
  if (draft.format !== 'TICKETING') return null;
  return draft.ticketSubtype === 'VOUCHER' ? context.voucherFee : context.ticketFee;
}

/** Condiciones de la pizarra. `context.tariffsChangedAt`: la fecha (ISO) del último cambio de tarifas de la entidad, si se conoce. */
export function tariffTermsOf(
  context: { ticketFee: { fixedCents: number; pctBps: number }; voucherFee: { fixedCents: number; pctBps: number }; tariffsChangedAt?: string | null },
  draft: Pick<StudioDraft, 'format' | 'ticketSubtype' | 'ticketFeeMode' | 'ticketMax'>,
  board: StudioBoard
): TariffTerms {
  const tariffVersion = context.tariffsChangedAt ?? null;
  if (board.kind === 'BUDGET') {
    return {
      kind: 'BUDGET',
      feeMode: null,
      bracketBps: board.rateBps,
      digitalFeeFixedCents: null,
      digitalFeeBps: null,
      units: null,
      capped: null,
      goalCents: board.goalCents,
      exemptUsedCents: board.defaultExemptCents + board.medalExemptCents + board.referralExemptCents,
      commissionCents: board.bracketFeeCents,
      digitalFeeUnitCents: null,
      maintFeeCents: board.maintFeeCents,
      gatewayCents: board.gatewayFeeCents,
      totalRetainedCents: board.bracketFeeCents + board.maintFeeCents + board.gatewayFeeCents,
      tariffVersion
    };
  }
  const fee = digitalFeeOf(context, draft) ?? { fixedCents: 0, pctBps: 0 };
  const voucher = board.kind === 'VOUCHER';
  return {
    kind: voucher ? 'VOUCHER' : 'EVENT',
    feeMode: draft.ticketFeeMode,
    bracketBps: null,
    digitalFeeFixedCents: fee.fixedCents,
    digitalFeeBps: fee.pctBps,
    units: voucher ? board.units : draft.ticketMax,
    capped: voucher ? board.capped : null,
    goalCents: board.goalCents,
    exemptUsedCents: 0,
    commissionCents: board.totalDigitalFeesCents,
    digitalFeeUnitCents: voucher ? board.feeOneCents : board.digitalFeeUnitCents,
    maintFeeCents: board.maintFeeCents,
    gatewayCents: board.totalGatewayCostCents,
    totalRetainedCents: board.totalDigitalFeesCents + board.maintFeeCents,
    tariffVersion
  };
}

/** Huella de las cifras aceptadas, siempre con el mismo orden de campos. La fecha de la tarifa no entra: se comparan las cifras. */
export function termsFingerprint(terms: TariffTerms): string {
  return JSON.stringify([
    terms.kind,
    terms.feeMode,
    terms.bracketBps,
    terms.digitalFeeFixedCents,
    terms.digitalFeeBps,
    terms.units,
    terms.capped,
    terms.goalCents,
    terms.exemptUsedCents,
    terms.commissionCents,
    terms.digitalFeeUnitCents,
    terms.maintFeeCents,
    terms.gatewayCents,
    terms.totalRetainedCents
  ]);
}

/** Por qué no coinciden unas condiciones con las de ahora: cambiaron las tarifas de la entidad o, con las mismas tarifas, sus cupos (exento, beca, tope anual). */
export function termsMismatch(accepted: TariffTerms, current: TariffTerms): 'TARIFF_CHANGED' | 'STALE_BOARD' | null {
  if (termsFingerprint(accepted) === termsFingerprint(current)) return null;
  return accepted.tariffVersion !== current.tariffVersion ? 'TARIFF_CHANGED' : 'STALE_BOARD';
}

/** Las tarifas de las que salen las condiciones, sin los cupos: lo que cambia el motor de reglas o la ficha 360º. */
export interface TariffRates {
  bracket: { mode: string; t1MaxCents: number; t2MaxCents: number; ratesBps: { t1: number; t2: number; t3: number } };
  gateway: { pctBps: number; fixedCents: number };
  maint: { active: boolean; perInitCents: number; annualCapCents: number };
  ticketFee: { fixedCents: number; pctBps: number };
  voucherFee: { fixedCents: number; pctBps: number };
  /** Tope de descuento por campaña de la entidad (decisión 136) y la regla de cada categoría: también deciden la comisión (auditoría financiera del 5.18). */
  exemptCap?: { maxCents: number; maxBps: number };
  categories?: ReadonlyArray<{ name: string; rule: string }>;
}

/**
 * Clave de unas tarifas, para saber dentro de la transacción que publica si el Super-Admin las cambió después de calcular la pizarra: entonces se publicaría
 * con unas tarifas que ya no son las vigentes, y la decisión 87 dice que el cambio vale al momento para lo que se publique desde entonces.
 */
export function tariffRatesKey(rates: TariffRates): string {
  const { bracket, gateway, maint, ticketFee, voucherFee } = rates;
  return JSON.stringify([
    bracket.mode,
    bracket.t1MaxCents,
    bracket.t2MaxCents,
    bracket.ratesBps.t1,
    bracket.ratesBps.t2,
    bracket.ratesBps.t3,
    gateway.pctBps,
    gateway.fixedCents,
    maint.active,
    maint.perInitCents,
    maint.annualCapCents,
    ticketFee.fixedCents,
    ticketFee.pctBps,
    voucherFee.fixedCents,
    voucherFee.pctBps,
    rates.exemptCap?.maxCents ?? null,
    rates.exemptCap?.maxBps ?? null,
    [...(rates.categories ?? [])].map((category) => `${category.name}:${category.rule}`).sort()
  ]);
}

/** Clave de texto de los gastos y del total: `VOUCHER_TARGET` en una venta de vales sin tope (su objetivo se puede superar). */
export const termsTextKind = (terms: Pick<TariffTerms, 'kind' | 'capped'>): 'BUDGET' | 'EVENT' | 'VOUCHER' | 'VOUCHER_TARGET' => (terms.kind === 'VOUCHER' && terms.capped === false ? 'VOUCHER_TARGET' : terms.kind);

/**
 * ¿Lleva una aceptación guardada el compromiso de destino (Sprint 5.19, decisión 150)? Las guardadas desde entonces lo dicen ellas (`purposeCommitment`). Las
 * de una campaña al 0 % enviada a revisión antes (`REVIEW`) ya exigían el compromiso de destinar lo recaudado a lo declarado, que es el mismo: como lo
 * aceptado no se retoca, se reconoce aquí, al leerlas, para el expediente.
 */
export const purposeCommittedIn = (acceptance: { purpose: 'PUBLISH' | 'REVIEW'; purposeCommitment: boolean }): boolean => acceptance.purposeCommitment || acceptance.purpose === 'REVIEW';
