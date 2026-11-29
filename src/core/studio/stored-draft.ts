import { defaultVoucherValidOn, madridIsoDate, type ExemptPurposeType, type StudioDraft, type StudioFormat, type StudioTicketSubtype } from './studio-draft';

/**
 * El borrador del Estudio a partir de lo guardado de una campaña. Lo usan la pantalla del Estudio (para abrirla) y, desde el Sprint 5.18a3, el servidor al
 * publicar una campaña al 0 % tras su revisión: la pizarra se recalcula con lo que la entidad dejó escrito, nunca con nada del navegador.
 */
export interface StoredInitiativeForDraft {
  id: number;
  status: string;
  format: StudioFormat;
  title: string;
  category: string;
  stage: string;
  closesAt: Date;
  description: string;
  showPublicBreakdown: boolean;
  plaqueEnabled: boolean;
  rewardEnabled: boolean;
  rewardText: string | null;
  targetFamiliesPerCourse: number;
  costMatCents: number;
  costInstCents: number;
  contingencyBps: number;
  ticketSubtype: StudioTicketSubtype | null;
  ticketPriceCents: number | null;
  ticketMax: number | null;
  ticketFeeMode: 'ADD' | 'INC' | null;
  ticketVenue: string | null;
  voucherValidUntil: Date | null;
  voucherNoProductEnabled: boolean;
  voucherTargetCount: number | null;
  exemptPurposeType: ExemptPurposeType | null;
  exemptPayeeName: string | null;
  exemptActivityOn: string | null;
}

/**
 * `latestCloseOn`: una idea convertida nace con un cierre provisional a `maxCampaignDays` desde hoy, que con el cierre a las 23:59 ya pasa del máximo; en un
 * borrador se enseña el último día permitido en lugar de un error en cuanto se abre. Sin él (el servidor), la fecha guardada tal cual.
 */
export function draftFromStoredInitiative(initiative: StoredInitiativeForDraft, options: { firstReward: string; latestCloseOn?: string }): StudioDraft {
  const stored = madridIsoDate(initiative.closesAt);
  const ticketing = initiative.format === 'TICKETING';
  const vouchers = ticketing && initiative.ticketSubtype === 'VOUCHER';
  const closesOn = options.latestCloseOn !== undefined && initiative.status === 'BUDGETING' && stored > options.latestCloseOn ? options.latestCloseOn : stored;
  return {
    initiativeId: initiative.id,
    format: initiative.format,
    title: initiative.title,
    category: initiative.category,
    stage: initiative.stage,
    closesOn,
    description: initiative.description,
    showPublicBreakdown: initiative.showPublicBreakdown,
    plaqueEnabled: initiative.plaqueEnabled,
    rewardEnabled: initiative.rewardEnabled,
    rewardText: initiative.rewardEnabled ? (initiative.rewardText ?? options.firstReward) : initiative.rewardText,
    targetFamiliesPerCourse: initiative.targetFamiliesPerCourse,
    costMatCents: initiative.costMatCents,
    costInstCents: initiative.costInstCents,
    contingencyBps: initiative.contingencyBps,
    ticketSubtype: initiative.ticketSubtype ?? 'EVENT',
    ticketPriceCents: ticketing ? (initiative.ticketPriceCents ?? 0) : 500,
    // Una venta de vales sin tope guarda `ticketMax` vacío: en el formulario se enseña el tope de partida por si la entidad decide ponerlo.
    ticketMax: ticketing ? (initiative.ticketMax ?? (vouchers ? 200 : 0)) : 200,
    ticketFeeMode: initiative.ticketFeeMode ?? 'ADD',
    ticketVenue: initiative.ticketVenue,
    voucherCapped: !vouchers || initiative.ticketMax !== null,
    voucherTargetCount: initiative.voucherTargetCount ?? (vouchers ? 200 : 0),
    voucherValidOn: vouchers ? (initiative.voucherValidUntil ? madridIsoDate(initiative.voucherValidUntil) : defaultVoucherValidOn(closesOn)) : null,
    voucherNoProductEnabled: initiative.voucherNoProductEnabled,
    exemptPurpose: { type: initiative.exemptPurposeType, payeeName: initiative.exemptPayeeName ?? '', activityOn: initiative.exemptActivityOn }
  };
}
