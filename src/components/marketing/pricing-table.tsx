import { getTranslations } from 'next-intl/server';
import type { PublicPricing } from '@/core/finance/public-pricing';
import type { Locale } from '@/i18n/routing';
import { localizedPricingTokens } from '@/lib/seo/localized-pricing-tokens';
import { fillTokens } from '@/lib/seo/pricing-tokens';

/**
 * Tabla de tarifas de `/precios`. Todo sale de `GlobalConfig` (vía `pricingTokens`): la fila de comisión describe el modo de tramos vigente y la de
 * mantenimiento dice «sin cuota» mientras esté apagado. Los textos van en `marketing.pricing` con marcas `{exempt}`, `{t1Rate}`…
 *
 * Desde el Sprint 5.18 (decisión 87) dice desde cuándo valen estas tarifas y que cada campaña conserva las que aceptó al publicarse, y enseña también la tarifa de
 * los vales (`R-43`).
 */
export async function PricingTable({ pricing, locale, tariffsChangedAt = null }: { pricing: PublicPricing; locale: Locale; tariffsChangedAt?: string | null }) {
  const t = await getTranslations({ locale, namespace: 'marketing.pricing' });
  const tokens = await localizedPricingTokens(pricing, locale);
  const text = (key: string) => fillTokens(String(t.raw(key)), tokens);

  const rows: Array<[label: string, value: string]> = [
    [text('exemptLabel'), text('exemptValue')],
    [text('tier1Label'), text('tier1Value')],
    [text('tier2Label'), text('tier2Value')],
    [text('tier3Label'), text('tier3Value')],
    // Sprint 5.18a3 (decisión 142): las causas solidarias van al 0 % y KORUM las revisa; el sello es el reclamo para los colegios. Con el tope
    // global de campañas al 0 % a 0 (Sprint 5.20a2), la fila no promete el 0 %, la revisión ni el sello.
    [text('socialLabel'), text(pricing.exemptCampaignsPerYear > 0 ? 'socialValue' : 'socialValueNone')],
    [text('maintLabel'), text(pricing.maintActive ? 'maintOn' : 'maintOff')],
    [text('gatewayLabel'), text('gatewayValue')],
    [text('ticketsLabel'), text('ticketsValue')],
    [text('vouchersLabel'), text('vouchersValue')],
    // Sprint 5.20c2b (decisión 208): lo que paga la entidad por las devoluciones que provoca, con el coste por devolución de PAYCOMET, que ya es una tarifa (sin
    // él, la fila no lo nombra).
    [text('refundsLabel'), text(pricing.refundFeeCents > 0 ? 'refundsValue' : 'refundsValueNoFee')],
    // Sprint 5.20c3d (decisiones 224, 225 y 231): un contracargo perdido de algo ya liquidado, con la comisión de PAYCOMET, que es una tarifa (sin ella, la fila no la nombra).
    [text('chargebacksLabel'), text(pricing.chargebackFeeCents > 0 ? 'chargebacksValue' : 'chargebacksValueNoFee')],
    // Sprint 5.25e (decisión 84): la exención por recomendación, solo con el programa encendido.
    ...(pricing.referralProgramActive ? [[text('referralLabel'), text('referralValue')] as [string, string]] : []),
    [text('sponsorsLabel'), text('sponsorsValue')],
    [text('voluntaryLabel'), text('voluntaryValue')],
    [text('setupLabel'), text('setupValue')],
    [text('durationLabel'), text('durationValue')]
  ];

  return (
    <section aria-labelledby="tarifas" className="korum-trust-vault p-5 sm:p-6">
      <h2 id="tarifas" className="font-corp text-xl font-extrabold text-varsity-navy">
        {text('title')}
      </h2>
      <p className="mt-2 text-ink-soft">{text(pricing.bracket.mode === 'FLAT' ? 'noteFlat' : 'noteMarginal')}</p>
      <table className="mt-4 w-full table-fixed border-collapse text-start text-sm sm:text-base">
        <caption className="sr-only">{text('caption')}</caption>
        <thead>
          <tr className="border-b-2 border-varsity-navy text-varsity-navy">
            <th scope="col" className="w-2/5 py-2 pe-3 text-start font-bold">
              {text('colConcept')}
            </th>
            <th scope="col" className="py-2 text-start font-bold">
              {text('colPrice')}
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([label, value]) => (
            <tr key={label} className="border-b border-patio-rule align-top">
              <th scope="row" className="py-3 pe-3 text-start font-semibold text-varsity-navy">
                {label}
              </th>
              <td className="py-3">{value}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-4 text-sm text-ink-soft" data-testid="pricing-in-force">
        {tariffsChangedAt ? `${t('inForceSince', { date: new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeZone: 'Europe/Madrid' }).format(new Date(tariffsChangedAt)) })} ` : null}
        {text('keptPerCampaign')}
      </p>
      <p className="mt-2 text-sm text-ink-soft">{text('disclaimer')}</p>
    </section>
  );
}
