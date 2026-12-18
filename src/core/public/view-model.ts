import { calculatePublicBreakdown4Lines, calculateStudioTicketingTCO, PublicBreakdownMismatchError } from '@/core/finance/tco.service';
import { z } from 'zod';
import { paymentsCloseAt, paymentsOpen } from '@/core/checkout/payment-cutoff';
import { surplusFigures } from '@/core/finance/over-goal';
import { reportError } from '@/lib/error-reporting';
import { daysLeft, isAchieved, progressPercent, ticketsAvailable, type PublicFormat } from './catalog';
import { buildCourseChallenge, orderedGroupNames, type CourseChallengeLine, type CourseProgressRow } from './course-challenge';
import { buildVoucherCard, publishedDigitalFee, toVoucherCardData, type VoucherCardData } from './voucher-card';

const DAY_MS = 86_400_000;

/**
 * Del dato de la base al dato que pinta el portal. Todo lo que sale de aquí es serializable (sin `Date`) para poder cruzar de un componente de
 * servidor a uno de cliente, y no contiene nada que no sea público: ni correos, ni NIF, ni importes por curso, ni la pizarra interna.
 */

export interface InitiativeRow {
  id: number;
  status: 'FUNDRAISING' | 'GOAL_REACHED' | 'CLOSED';
  walletEscrowId: string;
  format: PublicFormat;
  title: string;
  category: string;
  stage: string;
  description: string;
  closesAt: Date;
  raisedCents: number;
  goalCents: number;
  totalContributions: number;
  showPublicBreakdown: boolean;
  matchingPoolRemainingCents: number;
  /** Bonificación del Auto-Impulso aplicada al cerrar (Sprint 5.21, decisión 239): la campaña se consiguió aunque la barra enseñe solo el dinero real (decisión 240). */
  selfBoostCents: number;
  matchingSponsorName: string | null;
  ticketSubtype: 'EVENT' | 'VOUCHER' | null;
  ticketPriceCents: number | null;
  ticketMax: number | null;
  ticketsSold: number;
  ticketsHeld: number;
  ticketFeeMode: 'ADD' | 'INC' | null;
  /** Gastos de gestión digital con los que se publicó la taquilla o la venta de vales (Sprint 5.18): mandan sobre la tarifa actual de la entidad. */
  digitalFeeFixedCents: number | null;
  digitalFeeBps: number | null;
  ticketVenue: string | null;
  /** Solo ventas de vales (Sprint 5.14b): validez, «sin producto» al agotarse y objetivo orientativo de una venta sin tope. */
  voucherValidUntil?: Date | null;
  voucherNoProductEnabled?: boolean;
  voucherTargetCount?: number | null;
  plaqueEnabled: boolean;
  rewardEnabled: boolean;
  rewardText: string | null;
  targetFamiliesPerCourse: number;
  costMatCents: number;
  costInstCents: number;
  contingencyBps: number;
  bracketFeeCents: number;
  maintFeeCents: number;
  /** Con valor desde que la campaña pasó a recaudar con su precio ya calculado. */
  quotaReservedAt: Date | null;
  /** Reserva adicional del proyecto (Sprint 5.17b): datos internos para derivar la quinta línea del desglose; nunca se reenvían al navegador. */
  bracketRateAppliedBps?: number;
  absorbsGatewayCostByKorum?: boolean;
  /** La pasarela, con su IVA encima (decisión 173): también la de la reserva adicional. */
  gatewayVatOnTop?: boolean;
  overGoalCents?: number;
  overGoalGatewayCents?: number;
  /** La línea de la pasarela de la meta: la reserva adicional se asienta con ella (`surplusFigures`). */
  gatewayFeeCents?: number;
  courses: CourseProgressRow[];
  /** Traducciones opcionales del contenido: `{ ca: { title, description }, en: { … } }`. */
  translationsJson?: unknown;
  /** Imagen representativa pública de la campaña (`/api/files/public/{id}`), si la entidad la ha subido (Sprint 4.4c). */
  coverFileId?: string | null;
  /** La aprobó KORUM tras su revisión (Sprint 5.18a3): lleva el sello. */
  exemptApprovedAt?: Date | null;
}

export type { VoucherCardData };

export interface InitiativeCardData {
  id: number;
  format: PublicFormat;
  subtype: 'EVENT' | 'VOUCHER' | null;
  /** Solo ventas de vales. */
  voucher: VoucherCardData | null;
  title: string;
  category: string;
  stage: string;
  pct: number;
  daysLeft: number;
  raisedCents: number;
  goalCents: number;
  ticketsSold: number;
  ticketMax: number;
  ticketsAvailable: number;
  ticketPriceCents: number;
  /** Lo que paga quien compra por entrada: el precio más los gastos de gestión digital si van encima (`ADD`). */
  ticketBuyerCents: number;
  /** Aportaciones completadas de personas y comercios (el Auto-Impulso no cuenta). */
  contributions: number;
  /** Meta lograda (campaña) o aforo completo (taquilla). */
  achieved: boolean;
  /** Sin plazas libres solo porque hay pagos en curso: aún no se han vendido todas (Sprint 5.24b, P26). */
  heldOnly?: boolean;
  /** Campaña con presupuesto que ya superó su meta y sigue recaudando hasta su fecha (Sprint 5.17b, decisión 68): «¡Meta superada!». */
  surpassed: boolean;
  /** Fecha y hora de cierre en ISO (se formatea con la hora de España en el idioma de cada persona, decisión 79). */
  closesAtIso: string;
  /** No admite pagos: ya no está en `FUNDRAISING` o faltan menos de 20 minutos para su cierre (decisión 79). */
  closed: boolean;
  /** Sigue en `FUNDRAISING`, pero sus pagos ya se cerraron (20 minutos antes del cierre): se dice por qué está cerrada. */
  paymentsClosed: boolean;
  /** Quedan menos de 24 horas para el cierre: «Quedan menos de 24 horas» en lugar de «Queda 1 día». */
  lessThanADay: boolean;
  matching: boolean;
  zeroCommission: boolean;
  /** Campaña al 0 % aprobada de forma expresa por KORUM (Sprint 5.18a3, decisión 142): sello «Causa solidaria revisada por KORUM». No si se publicó sola. */
  socialReviewed: boolean;
  /** Imagen representativa pública (`/api/files/public/{id}`) o `null`: sin ella, la tarjeta lleva su degradado de siempre. */
  coverFileId: string | null;
}

/** Gastos de gestión digital de la entidad (tarifa pública de taquilla y, desde el 5.14a, la de los vales) y su forma jurídica, que decide la aportación «sin producto». */
export interface TicketFees {
  ticketFeeFixedCents: number;
  ticketFeeBps: number;
  voucherFeeFixedCents?: number;
  voucherFeeBps?: number;
  legalForm?: string;
}

const NO_TICKET_FEES: TicketFees = { ticketFeeFixedCents: 0, ticketFeeBps: 0 };

export function toCardData(row: InitiativeRow, now: Date, fees: TicketFees = NO_TICKET_FEES): InitiativeCardData {
  const voucher = buildVoucherCard(row, now, fees);
  if (voucher) return toVoucherCardData(row, voucher, now);
  const ticketMax = row.ticketMax ?? 0;
  const base = { format: row.format, raisedCents: row.raisedCents, goalCents: row.goalCents, ticketsSold: row.ticketsSold, ticketMax, ticketsHeld: row.ticketsHeld };
  // Un evento que llegó a su fecha sin agotar el aforo también está en `GOAL_REACHED` (se liquida por lo vendido, Sprint 5.13): no está «agotado», solo cerrado.
  // Una campaña con la bonificación del Auto-Impulso (Sprint 5.21) se consiguió, también ya liquidada (`CLOSED`), aunque lo recaudado no llegue a la meta: la
  // bonificación solo queda puesta mientras está conseguida.
  const achieved = isAchieved(base) || (row.status === 'GOAL_REACHED' && row.format !== 'TICKETING') || (row.format === 'BUDGET' && row.selfBoostCents > 0);
  return {
    id: row.id,
    format: row.format,
    subtype: row.ticketSubtype,
    voucher: null,
    title: row.title,
    category: row.category,
    stage: row.stage,
    pct: progressPercent(base),
    daysLeft: daysLeft(row.closesAt, now),
    raisedCents: row.raisedCents,
    goalCents: row.goalCents,
    ticketsSold: row.ticketsSold,
    ticketMax,
    ticketsAvailable: ticketsAvailable(base),
    ticketPriceCents: row.ticketPriceCents ?? 0,
    ticketBuyerCents: buildTicketInfo(row, fees)?.buyerUnitCents ?? 0,
    contributions: row.totalContributions,
    achieved,
    // Solo mientras admite pagos: con la venta cerrada ya no tiene sentido «vuelve en unos minutos».
    heldOnly: row.format === 'TICKETING' && achieved && row.ticketsSold < ticketMax && row.status === 'FUNDRAISING' && paymentsOpen(row.closesAt, now),
    // Solo mientras admite pagos: a menos de 20 minutos del cierre ya no se invita a aportar.
    surpassed: row.format === 'BUDGET' && row.status === 'FUNDRAISING' && isAchieved(base) && paymentsOpen(row.closesAt, now),
    closesAtIso: row.closesAt.toISOString(),
    closed: row.status !== 'FUNDRAISING' || !paymentsOpen(row.closesAt, now),
    paymentsClosed: row.status === 'FUNDRAISING' && row.closesAt > now && !paymentsOpen(row.closesAt, now),
    lessThanADay: row.closesAt > now && row.closesAt.getTime() - now.getTime() < DAY_MS,
    // La bolsa Matching 2x deja de duplicar al llegar a la meta (decisión 68): no se anuncia en una campaña que ya la superó.
    matching: row.matchingPoolRemainingCents > 0 && !achieved,
    coverFileId: row.coverFileId ?? null,
    // Solo si el precio ya está calculado (`quotaReservedAt`) y la plataforma no cobra ni comisión de tramos ni mantenimiento.
    // Desde el Sprint 5.17b lo recaudado de más paga el porcentaje de la campaña (decisión 128): con la meta superada y un porcentaje, ya no es «0 %».
    zeroCommission: row.format === 'BUDGET' && row.quotaReservedAt !== null && row.bracketFeeCents === 0 && row.maintFeeCents === 0 && row.goalCents > 0 && ((row.bracketRateAppliedBps ?? 0) === 0 || row.raisedCents <= row.goalCents),
    socialReviewed: row.format === 'BUDGET' && (row.exemptApprovedAt ?? null) !== null
  };
}

export interface BreakdownData {
  providerCents: number;
  installCents: number;
  contingencyCents: number;
  escrowAndGuaranteeCents: number;
  realExecutionCents: number;
  totalGoalCents: number;
  contingencyBps: number;
}

/**
 * Las 4 líneas públicas suman exactamente la meta (QA-F03). Nunca se publica un desglose falso ni se afirma que el presupuesto está
 * «validado» si el coste real supera la meta (`mismatch`); el descuadre se registra para que alguien lo corrija.
 */
export function buildBreakdown(row: Pick<InitiativeRow, 'id' | 'format' | 'showPublicBreakdown' | 'costMatCents' | 'costInstCents' | 'contingencyBps' | 'goalCents'>): BreakdownState {
  if (row.format !== 'BUDGET') return { kind: 'none' };
  try {
    // Se comprueba aunque la entidad no quiera enseñar las líneas: «presupuesto validado» solo puede decirse si el coste real cabe en la meta.
    const lines = calculatePublicBreakdown4Lines(row);
    if (!row.showPublicBreakdown) return { kind: 'hidden' };
    return { kind: 'shown', data: {
      providerCents: lines.line1ProviderCents,
      installCents: lines.line2InstallCents,
      contingencyCents: lines.line3ContingencyCents,
      escrowAndGuaranteeCents: lines.line4EscrowAndGuaranteeCents,
      realExecutionCents: lines.realExecutionTotalCents,
      totalGoalCents: lines.totalGoalCents,
      contingencyBps: row.contingencyBps
    } };
  } catch (error) {
    if (!(error instanceof PublicBreakdownMismatchError)) throw error;
    reportError(error, { area: 'public-breakdown', initiativeId: row.id });
    return { kind: 'mismatch' };
  }
}

/**
 * Estado del desglose público: `shown` (4 líneas que suman la meta), `hidden` (la entidad no las enseña; el coste real sí cabe en la meta),
 * `mismatch` (el coste real supera la meta: no se afirma nada) o `none` (taquilla).
 */
export type BreakdownState = { kind: 'shown'; data: BreakdownData } | { kind: 'hidden' } | { kind: 'mismatch' } | { kind: 'none' };

export interface TicketInfoData {
  mode: 'ADD' | 'INC';
  priceCents: number;
  /** Gastos de gestión digital por entrada. */
  feeUnitCents: number;
  /** Lo que paga quien compra por entrada. */
  buyerUnitCents: number;
  /** Lo que recibe la entidad por entrada. */
  centerUnitCents: number;
  /** De lo recaudado del evento se descuenta además el mantenimiento de la plataforma (se descuenta al liquidar, no por entrada). */
  maintenanceDeducted?: boolean;
  venue: string | null;
}

/** Información de taquilla con las mismas fórmulas del Estudio (`calculateStudioTicketingTCO`): `ADD` suma la gestión al precio, `INC` la incluye. */
export function buildTicketInfo(
  row: Pick<InitiativeRow, 'format' | 'ticketPriceCents' | 'ticketFeeMode' | 'ticketVenue' | 'digitalFeeFixedCents' | 'digitalFeeBps'> & { ticketSubtype?: InitiativeRow['ticketSubtype']; maintFeeCents?: number },
  fees: TicketFees
): TicketInfoData | null {
  // Una venta de vales tiene su tarifa por compra (`VoucherCardData`): la de las entradas, por unidad, no le corresponde.
  if (row.format !== 'TICKETING' || row.ticketSubtype === 'VOUCHER' || row.ticketPriceCents === null || row.ticketFeeMode === null) return null;
  const pricing = calculateStudioTicketingTCO({
    ticketPriceCents: row.ticketPriceCents,
    ticketMax: 1,
    feeMode: row.ticketFeeMode,
    digitalFeeConfig: publishedDigitalFee(row) ?? { fixedCents: fees.ticketFeeFixedCents, pctBps: fees.ticketFeeBps },
    // Solo se pregunta por la gestión digital: la pasarela no se enseña a las familias.
    gatewayConfig: { pctBps: 0, fixedCents: 0 },
    maintFeeCents: 0
  });
  return {
    mode: row.ticketFeeMode,
    priceCents: row.ticketPriceCents,
    feeUnitCents: pricing.digitalFeeUnitCents,
    buyerUnitCents: pricing.buyerUnitChargeCents,
    centerUnitCents: row.ticketFeeMode === 'ADD' ? pricing.grossTicketsCents : pricing.grossTicketsCents - pricing.totalDigitalFeesCents,
    venue: row.ticketVenue,
    maintenanceDeducted: (row.maintFeeCents ?? 0) > 0
  };
}

/**
 * La reserva adicional del proyecto que se enseña en la ficha (decisión 129): en bruto, y cuánto de ella es comisión y pasarela (decisión 128). Si KORUM cubre la
 * pasarela (decisión 174), la reserva no paga la suya (`gatewayCovered`) y la ficha lo dice.
 */
export function publicSurplus(row: Pick<InitiativeRow, 'format' | 'raisedCents' | 'goalCents' | 'bracketRateAppliedBps' | 'absorbsGatewayCostByKorum' | 'gatewayVatOnTop' | 'gatewayFeeCents' | 'overGoalCents' | 'overGoalGatewayCents'>): { surplusCents: number; costsCents: number; gatewayCovered: boolean } | null {
  const figures = surplusFigures({
    format: row.format,
    raisedCents: row.raisedCents,
    goalCents: row.goalCents,
    bracketRateAppliedBps: row.bracketRateAppliedBps ?? 0,
    absorbsGatewayCostByKorum: row.absorbsGatewayCostByKorum ?? false,
    gatewayVatOnTop: row.gatewayVatOnTop ?? false,
    gatewayFeeCents: row.gatewayFeeCents ?? 0,
    overGoalCents: row.overGoalCents ?? 0,
    overGoalGatewayCents: row.overGoalGatewayCents ?? 0
  });
  return figures.surplusCents > 0 ? { surplusCents: figures.surplusCents, costsCents: figures.surplusFeeCents + figures.surplusGatewayCents, gatewayCovered: row.absorbsGatewayCostByKorum ?? false } : null;
}

export interface InitiativeDetailData {
  card: InitiativeCardData;
  description: string;
  walletEscrowId: string;
  /** Fecha límite en ISO (se formatea en la interfaz con el idioma de la persona). */
  closesAtIso: string;
  /** Desde cuándo ya no se abre ningún pago (20 minutos antes del cierre, decisión 79), en ISO. */
  paymentsCloseAtIso: string;
  breakdown: BreakdownState;
  /** Quinta línea del desglose (decisión 129): la reserva adicional del proyecto y lo que lleva de comisión y pasarela. `null` sin nada recaudado de más. */
  surplus: { surplusCents: number; costsCents: number; gatewayCovered: boolean } | null;
  ticket: TicketInfoData | null;
  plaque: boolean;
  matchingSponsorName: string | null;
  challenge: { enabled: boolean; rewardText: string | null; target: number; lines: CourseChallengeLine[] };
}

export interface DetailContext extends TicketFees {
  vertical: string;
  participationGroupsJson: unknown;
}

export function toDetailData(row: InitiativeRow, context: DetailContext, now: Date): InitiativeDetailData {
  const order = orderedGroupNames(context.vertical, context.participationGroupsJson);
  return {
    card: toCardData(row, now, context),
    description: row.description,
    walletEscrowId: row.walletEscrowId,
    closesAtIso: row.closesAt.toISOString(),
    paymentsCloseAtIso: paymentsCloseAt(row.closesAt).toISOString(),
    breakdown: buildBreakdown(row),
    surplus: publicSurplus(row),
    ticket: buildTicketInfo(row, context),
    plaque: row.plaqueEnabled,
    matchingSponsorName: row.matchingPoolRemainingCents > 0 && !isAchieved({ format: row.format, raisedCents: row.raisedCents, goalCents: row.goalCents, ticketsSold: row.ticketsSold, ticketMax: row.ticketMax ?? 0, ticketsHeld: row.ticketsHeld }) ? row.matchingSponsorName : null,
    challenge: {
      enabled: row.rewardEnabled,
      rewardText: row.rewardText,
      target: row.targetFamiliesPerCourse,
      lines: row.rewardEnabled ? buildCourseChallenge(row.courses, row.targetFamiliesPerCourse, order, { includeEmpty: true }) : []
    }
  };
}

const translationsSchema = z.record(z.string(), z.object({ title: z.string().trim().min(1).max(200).optional(), description: z.string().trim().min(1).max(5000).optional() }));

/**
 * Título y descripción en el idioma de la persona si la entidad los tradujo (`translationsJson`); si no, en el idioma en que los escribió
 * (`contentLocale`). `lang` es el idioma real del texto, para marcarlo en el HTML (lectores de pantalla y traductores); `undefined` si
 * coincide con el de la página. La categoría y la etapa se muestran siempre tal como las escribió la entidad.
 */
export function localizeRow<T extends Pick<InitiativeRow, 'title' | 'description' | 'translationsJson'>>(row: T, locale: string, contentLocale: string): { row: T; lang: string | undefined } {
  const parsed = translationsSchema.safeParse(row.translationsJson);
  const translated = parsed.success ? parsed.data[locale] : undefined;
  if (translated && locale !== contentLocale && (translated.title || translated.description)) {
    return { row: { ...row, title: translated.title ?? row.title, description: translated.description ?? row.description }, lang: translated.title && translated.description ? undefined : contentLocale };
  }
  return { row, lang: contentLocale === locale ? undefined : contentLocale };
}
