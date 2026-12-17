import type { BracketConfig } from './tco.service';

/**
 * Tarifas que se enseñan en la web pública (`/precios`, simulador de la portada, `llms.txt`). Salen de la misma tabla
 * `GlobalConfig` que el motor TCO, así que lo que lee una persona antes de darse de alta es lo que aplica el Estudio.
 * Funciones puras: la lectura de la base de datos (con su respaldo) vive en `src/services/marketing/public-config.ts`.
 */
export interface PublicPricing {
  /** Importe exento de comisión por curso para una entidad nueva. */
  exemptLimitCents: number;
  /** Meses que vale cada parte del importe exento y de la beca de medalla (Sprint 5.18a2, decisión 135). */
  exemptionValidityMonths: number;
  /** Tope de descuento por campaña (decisión 136): como mucho este importe y este porcentaje de lo que recibe la entidad. */
  exemptCapPerCampaignCents: number;
  exemptCapPerCampaignBps: number;
  /** Campañas al 0 % que puede publicar una entidad cada curso, la global (Sprint 5.20a2, decisiones 166 y 169): la siguiente paga la comisión de su tramo. */
  exemptCampaignsPerYear: number;
  bracket: BracketConfig;
  /** Fee de gestión publicitaria sobre el nivel de patrocinio, sin IVA. */
  sponsorFeeBps: number;
  gatewayPctBps: number;
  gatewayFixedCents: number;
  /** Coste de PAYCOMET por cada devolución que provoca la entidad (decisiones 175 y 208; desde el Sprint 5.20c2b, una tarifa que se ve en la página de precios). */
  refundFeeCents: number;
  /** Comisión de PAYCOMET por cada contracargo perdido que se reclama a la entidad, con su IVA encima (decisiones 225 y 231, Sprint 5.20c3d: una tarifa). */
  chargebackFeeCents: number;
  /** «Gastos de gestión digital» de las entradas: fijo + porcentaje sobre el precio. */
  ticketFeeFixedCents: number;
  ticketFeeBps: number;
  /** «Gastos de gestión digital» de los vales: fijo + porcentaje, una vez por compra (Sprint 5.14a; en la página de precios desde el 5.18, `R-43`). */
  voucherFeeFixedCents: number;
  voucherFeeBps: number;
  maintActive: boolean;
  maintPerInitCents: number;
  maintAnnualCapCents: number;
  maxCampaignDays: number;
  /** Exención por recomendación (Sprint 5.25e, decisión 84): si el programa está encendido, su importe y cuántas se premian por curso. Las condiciones remiten aquí. */
  referralProgramActive: boolean;
  referralExemptCents: number;
  referralRewardsPerYear: number;
}

/** Fila de `GlobalConfig` que necesita la web pública. */
export interface GlobalConfigPricingRow {
  exemptLimitCents: number;
  exemptionValidityMonths: number;
  exemptCapPerCampaignCents: number;
  exemptCapPerCampaignBps: number;
  exemptCampaignsPerYear: number;
  bracketMode: BracketConfig['mode'];
  t1MaxCents: number;
  t2MaxCents: number;
  t1Bps: number;
  t2Bps: number;
  t3Bps: number;
  sponsorFeeBps: number;
  gatewayPctBps: number;
  gatewayFixedCents: number;
  refundFeeCents: number;
  chargebackFeeCents: number;
  ticketFeeFixedCents: number;
  ticketFeeBps: number;
  voucherFeeFixedCents: number;
  voucherFeeBps: number;
  maintActive: boolean;
  maintPerInitCents: number;
  maintAnnualCapCents: number;
  maxCampaignDays: number;
  referralProgramActive: boolean;
  referralExemptCents: number;
  referralRewardsPerYear: number;
}

export function publicPricingFromGlobalConfig(row: GlobalConfigPricingRow): PublicPricing {
  return {
    exemptLimitCents: row.exemptLimitCents,
    exemptionValidityMonths: row.exemptionValidityMonths,
    exemptCapPerCampaignCents: row.exemptCapPerCampaignCents,
    exemptCapPerCampaignBps: row.exemptCapPerCampaignBps,
    exemptCampaignsPerYear: row.exemptCampaignsPerYear,
    bracket: { mode: row.bracketMode, t1MaxCents: row.t1MaxCents, t2MaxCents: row.t2MaxCents, ratesBps: { t1: row.t1Bps, t2: row.t2Bps, t3: row.t3Bps } },
    sponsorFeeBps: row.sponsorFeeBps,
    gatewayPctBps: row.gatewayPctBps,
    gatewayFixedCents: row.gatewayFixedCents,
    refundFeeCents: row.refundFeeCents,
    chargebackFeeCents: row.chargebackFeeCents,
    ticketFeeFixedCents: row.ticketFeeFixedCents,
    ticketFeeBps: row.ticketFeeBps,
    voucherFeeFixedCents: row.voucherFeeFixedCents,
    voucherFeeBps: row.voucherFeeBps,
    maintActive: row.maintActive,
    maintPerInitCents: row.maintPerInitCents,
    maintAnnualCapCents: row.maintAnnualCapCents,
    maxCampaignDays: row.maxCampaignDays,
    referralProgramActive: row.referralProgramActive,
    referralExemptCents: row.referralExemptCents,
    referralRewardsPerYear: row.referralRewardsPerYear
  };
}

/**
 * Valores de lanzamiento (los mismos que `GlobalConfig` en `schema/schema.prisma`). Se usan cuando la base de datos no responde: la
 * web pública sigue mostrando tarifas coherentes en lugar de caerse. Una prueba comprueba que no se separan del esquema.
 */
export const DEFAULT_PUBLIC_PRICING: PublicPricing = {
  exemptLimitCents: 100_000,
  exemptionValidityMonths: 3,
  exemptCapPerCampaignCents: 150_000,
  exemptCapPerCampaignBps: 5_000,
  exemptCampaignsPerYear: 3,
  bracket: { mode: 'FLAT', t1MaxCents: 500_000, t2MaxCents: 1_500_000, ratesBps: { t1: 500, t2: 400, t3: 300 } },
  sponsorFeeBps: 1500,
  gatewayPctBps: 100,
  gatewayFixedCents: 9,
  refundFeeCents: 0,
  chargebackFeeCents: 0,
  ticketFeeFixedCents: 45,
  ticketFeeBps: 200,
  voucherFeeFixedCents: 45,
  voucherFeeBps: 200,
  maintActive: false,
  maintPerInitCents: 4900,
  maintAnnualCapCents: 14_700,
  maxCampaignDays: 60,
  referralProgramActive: true,
  referralExemptCents: 10_000,
  referralRewardsPerYear: 3
};
