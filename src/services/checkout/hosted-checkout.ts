import { isTrustedChallengeUrl, signCheckoutResult, signPaymentSimulator } from '@/core/checkout/checkout-rules';
import { absoluteUrl, localizedPath } from '@/lib/seo/marketing-routes';
import { checkoutResultPath, paymentSimulatorPath } from '@/lib/seo/portal-routes';
import { PaymentProviderError, type PaymentProvider } from '@/services/payments/payment-provider';

/** Dónde vuelve y, con el simulador, dónde paga: en el portal (checkout, comercios, Mi Hucha) o en el panel de la entidad (pago de una deuda, Sprint 5.20c2). */
type HostedTarget =
  | {
      orgSlug: string;
      initiativeId: number;
      /** Vuelta propia (Mi Hucha vuelve a `/mi-hucha`); por defecto, la pantalla de resultado del checkout con su firma. */
      returnUrl?: string;
    }
  | {
      /** Vuelta y página del simulador propias, ya con su idioma: el pago de una deuda vuelve al panel, que exige la sesión de quien firma. */
      returnUrl: string;
      simulatorUrl: string;
    };

/**
 * Envío a la página de pago de Paycomet, común al checkout de familias, al patrocinio de comercios y al pago de una deuda desde el panel. Devuelve la dirección a
 * la que enviar a la persona o `null` si no hay una página de pago fiable (entonces quien llama deja el pago como fallido). Solo se redirige a `https://*.paycomet.com`.
 */
export async function startHostedRedirect(
  provider: PaymentProvider,
  hmacSecret: string,
  input: {
    order: string;
    totalChargedCents: number;
    method: 'CARD' | 'BIZUM';
    locale: 'es' | 'ca' | 'en';
    ip: string | null;
    /** Primer pago de una aportación mensual: Paycomet guarda la tarjeta. */
    saveCard?: boolean;
  } & HostedTarget
): Promise<string | null> {
  const query = (signature: string) => `?${new URLSearchParams({ pedido: input.order, sig: signature }).toString()}`;
  const resultUrl = input.returnUrl ?? ('orgSlug' in input ? `${absoluteUrl(input.locale, checkoutResultPath(input.orgSlug, input.initiativeId))}${query(signCheckoutResult(hmacSecret, input.order))}` : '');
  try {
    const hosted = await provider.startHostedPayment({
      order: input.order,
      amountCents: input.totalChargedCents,
      method: input.method,
      originalIp: input.ip ?? '0.0.0.0',
      locale: input.locale,
      urlOk: resultUrl,
      urlKo: resultUrl,
      ...(input.saveCard ? { saveCard: true } : {})
    });
    if (provider.mode === 'mock') {
      if ('simulatorUrl' in input) return input.simulatorUrl;
      return `${localizedPath(input.locale, paymentSimulatorPath(input.orgSlug, input.initiativeId))}${query(signPaymentSimulator(hmacSecret, input.order))}`;
    }
    if (hosted.challengeUrl && isTrustedChallengeUrl(hosted.challengeUrl)) return hosted.challengeUrl;
  } catch (error) {
    if (!(error instanceof PaymentProviderError)) throw error;
  }
  return null;
}
