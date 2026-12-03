import { getTranslations } from 'next-intl/server';
import type { PublicPricing } from '@/core/finance/public-pricing';
import type { Locale } from '@/i18n/routing';
import { pricingTokensWith, type PricingTokens } from './pricing-tokens';

/**
 * Las marcas de tarifas de `pricingTokens` más las que necesitan una frase del catálogo (Sprint 5.20a2): `{exemptCampaigns}` dice
 * «hasta 3 campañas por curso…» o «una campaña por curso…» según el tope global de campañas al 0 % que fija la consola (0 a 100), con la gramática de
 * cada idioma, y `{socialFaq}` es la respuesta entera de la FAQ de las causas solidarias: con el tope a 0 no promete el 0 %, la revisión ni el sello.
 * Solo en el servidor: lo usan la tabla de `/precios`, las páginas pilar y `llms.txt`.
 */
export async function localizedPricingTokens(pricing: PublicPricing, locale: Locale): Promise<PricingTokens> {
  const t = await getTranslations({ locale, namespace: 'marketing.pricing' });
  const count = pricing.exemptCampaignsPerYear;
  return pricingTokensWith(pricing, locale, {
    exemptCampaignsClause: t('exemptCampaignsClause', { count }),
    socialFaq: String(t.raw(count > 0 ? 'socialFaq' : 'socialFaqNone'))
  });
}
