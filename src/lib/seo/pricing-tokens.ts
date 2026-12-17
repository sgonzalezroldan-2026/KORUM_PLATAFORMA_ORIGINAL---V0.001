import { formatBps, formatCents, type MoneyLocale } from '@/core/finance/money';
import type { PublicPricing } from '@/core/finance/public-pricing';

/**
 * Cifras de la consola dentro de los textos de marketing. Los catálogos de traducción escriben `{exempt}` o `{t1Rate}` y la web los
 * sustituye con las tarifas vigentes (`GlobalConfig`): si el Super-Admin cambia una tarifa, ninguna página pública sigue diciendo la
 * antigua. Los importes y porcentajes salen siempre de `formatCents` y `formatBps`.
 */
export type PricingTokens = Record<string, string>;

export function pricingTokens(pricing: PublicPricing, locale: MoneyLocale): PricingTokens {
  const { bracket } = pricing;
  return {
    exempt: formatCents(pricing.exemptLimitCents, locale),
    // Sprint 5.18a2 (decisiones 135 a 137): cuánto vale el exento, el tope por campaña en % y en euros.
    exemptMonths: String(pricing.exemptionValidityMonths),
    exemptCapPct: formatBps(pricing.exemptCapPerCampaignBps, locale),
    exemptCap: formatCents(pricing.exemptCapPerCampaignCents, locale),
    // Sprint 5.20a2 (decisiones 166 y 169): cuántas campañas al 0 % por curso; las condiciones remiten a la página de precios para la cifra.
    exemptCampaigns: String(pricing.exemptCampaignsPerYear),
    t1Max: formatCents(bracket.t1MaxCents, locale),
    t2Max: formatCents(bracket.t2MaxCents, locale),
    t1Rate: formatBps(bracket.ratesBps.t1, locale),
    t2Rate: formatBps(bracket.ratesBps.t2, locale),
    t3Rate: formatBps(bracket.ratesBps.t3, locale),
    sponsorFee: formatBps(pricing.sponsorFeeBps, locale),
    gatewayRate: formatBps(pricing.gatewayPctBps, locale),
    gatewayFixed: formatCents(pricing.gatewayFixedCents, locale),
    refundFee: formatCents(pricing.refundFeeCents, locale),
    // Sprint 5.20c3d (decisión 231): la comisión de PAYCOMET por contracargo, sin IVA (la página dice que se cobra con su IVA encima).
    chargebackFee: formatCents(pricing.chargebackFeeCents, locale),
    ticketFixed: formatCents(pricing.ticketFeeFixedCents, locale),
    ticketRate: formatBps(pricing.ticketFeeBps, locale),
    voucherFixed: formatCents(pricing.voucherFeeFixedCents, locale),
    voucherRate: formatBps(pricing.voucherFeeBps, locale),
    maintFee: formatCents(pricing.maintPerInitCents, locale),
    maintCap: formatCents(pricing.maintAnnualCapCents, locale),
    maxDays: String(pricing.maxCampaignDays),
    // Sprint 5.25e (decisión 84): la exención por recomendación; las condiciones para entidades remiten a la página de precios para las dos cifras.
    referralExempt: formatCents(pricing.referralExemptCents, locale),
    referralPerYear: String(pricing.referralRewardsPerYear)
  };
}

/** Frases del catálogo que dependen de una cifra con plural o la sustituyen entera (Sprint 5.20a2): ya traducidas. */
export interface PricingPhrases {
  /** `marketing.pricing.exemptCampaignsClause` con su número: «hasta 3 campañas por curso…», «una campaña por curso…». */
  exemptCampaignsClause: string;
  /** `marketing.pricing.socialFaq` (con `{exemptCampaigns}`) o, si no hay ninguna campaña al 0 % por curso, `socialFaqNone`, en bruto. */
  socialFaq: string;
}

/** Las marcas de `pricingTokens` más las que salen de frases traducidas: `{exemptCampaigns}` y la respuesta de la FAQ de las causas solidarias. */
export function pricingTokensWith(pricing: PublicPricing, locale: MoneyLocale, phrases: PricingPhrases): PricingTokens {
  const tokens = { ...pricingTokens(pricing, locale), exemptCampaigns: phrases.exemptCampaignsClause };
  return { ...tokens, socialFaq: fillTokens(phrases.socialFaq, tokens) };
}

/** Sustituye cada `{token}` conocido; un token desconocido se deja tal cual para que una prueba lo detecte. */
export function fillTokens(text: string, tokens: PricingTokens): string {
  return text.replace(/\{(\w+)\}/g, (match, name: string) => tokens[name] ?? match);
}

/** Aplica `fillTokens` a todas las cadenas de un contenido anidado (objetos y listas). */
export function fillTokensDeep<T>(value: T, tokens: PricingTokens): T {
  if (typeof value === 'string') return fillTokens(value, tokens) as T;
  if (Array.isArray(value)) return value.map((item: unknown) => fillTokensDeep(item, tokens)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fillTokensDeep(item, tokens)])) as T;
  }
  return value;
}
