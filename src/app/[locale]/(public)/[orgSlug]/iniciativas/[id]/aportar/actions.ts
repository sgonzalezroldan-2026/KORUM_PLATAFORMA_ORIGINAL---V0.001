'use server';

import { headers } from 'next/headers';
import { after } from 'next/server';
import { z } from 'zod';
import { getEnv } from '@/config/env';
import { getKeyring } from '@/config/keyring';
import { signCheckoutResult } from '@/core/checkout/checkout-rules';
import { isLocale } from '@/i18n/routing';
import { getAuthSession } from '@/lib/auth/session';
import { reportError } from '@/lib/error-reporting';
import { getPrisma } from '@/lib/prisma';
import { localizedPath } from '@/lib/seo/marketing-routes';
import { checkoutResultPath, entitySponsorshipPath, huchaResultPath, sponsorRenewalPath } from '@/lib/seo/portal-routes';
import { isEntitySponsorshipOrder } from '@/repositories/sponsorship.repository';
import { startCheckout, type CheckoutStart } from '@/services/checkout/checkout.service';
import { startSponsorship, type SponsorshipStart } from '@/services/checkout/sponsorship.service';
import { settleSimulatedPayment } from '@/services/checkout/payment-simulator';
import { buildOutboxDeps } from '@/services/email/outbox-deps';
import { loadInvoicingContext } from '@/services/invoicing/invoicing-context';
import { dispatchOutbox } from '@/services/email/outbox-processor';
import { MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { getPaymentProvider, PaymentConfigurationError } from '@/services/payments/provider-factory';

/**
 * Acciones del checkout (Sprint 3.4). Quién paga sale de la sesión (o del email de invitado), nunca de lo que envía el navegador; la entidad y
 * la iniciativa se comprueban por su `orgSlug` público. Los importes los recalcula el servidor.
 */

async function clientIp(): Promise<string | null> {
  const requestHeaders = await headers();
  return requestHeaders.get('x-forwarded-for')?.split(',')[0]?.trim() || requestHeaders.get('x-real-ip')?.trim() || null;
}

export async function startCheckoutAction(payload: unknown): Promise<CheckoutStart> {
  const db = getPrisma();
  const env = getEnv();
  let provider;
  try {
    provider = await getPaymentProvider(db);
  } catch (error) {
    // Sin credenciales de Paycomet no se puede cobrar: se dice en lenguaje llano y la consola ya lo marca como pendiente de configurar.
    if (error instanceof PaymentConfigurationError) return { status: 'UNAVAILABLE' };
    throw error;
  }
  const [session, ip] = await Promise.all([getAuthSession(), clientIp()]);
  return startCheckout({ db, provider, keyring: getKeyring(), hmacSecret: env.DATA_HMAC_SECRET }, payload, { session: session ? { userId: session.userId, email: session.email } : null, ip });
}

/** Pago de un comercio (pestaña «Soy comercio local»). Mismas garantías que el de las familias: la entidad sale del `orgSlug` y los importes los recalcula el servidor. */
export async function startSponsorshipAction(payload: unknown): Promise<SponsorshipStart> {
  const db = getPrisma();
  const env = getEnv();
  let provider;
  try {
    provider = await getPaymentProvider(db);
  } catch (error) {
    if (error instanceof PaymentConfigurationError) return { status: 'UNAVAILABLE' };
    throw error;
  }
  return startSponsorship({ db, provider, keyring: getKeyring(), hmacSecret: env.DATA_HMAC_SECRET }, payload, { session: null, ip: await clientIp() });
}

const simulatorInput = z.object({
  orgSlug: z.string().min(1).max(80),
  initiativeId: z.number().int().positive(),
  locale: z.string(),
  order: z.string().max(40),
  signature: z.string().max(80),
  approve: z.boolean()
});

/** Confirma o rechaza un pago del simulador. Solo existe con `PAYCOMET_MODE=mock`: con cobros reales responde `null` sin hacer nada. */
export async function settleSimulatedPaymentAction(raw: unknown): Promise<{ url: string } | null> {
  const parsed = simulatorInput.safeParse(raw);
  if (!parsed.success || !isLocale(parsed.data.locale)) return null;
  const input = parsed.data;
  const locale = parsed.data.locale;
  const env = getEnv();
  if (env.PAYCOMET_MODE !== 'mock') return null;
  const db = getPrisma();
  const provider = await getPaymentProvider(db);
  if (!(provider instanceof MockPaycometProvider)) return null;

  const outcome = await settleSimulatedPayment(db, provider, input, { hmacSecret: env.DATA_HMAC_SECRET, qrSecret: env.QR_HMAC_SECRET, invoicing: await loadInvoicingContext(db), keyring: getKeyring() });
  if (outcome === 'INVALID') return null;
  if (outcome === 'SETTLED') {
    // Como el webhook real: el recibo y las entradas salen en el propio flujo del cobro, cuando ya se ha respondido.
    after(async () => {
      try {
        await dispatchOutbox(db, buildOutboxDeps(db), { limit: 25, deadline: Date.now() + 40_000 });
      } catch (error) {
        reportError(error, { stage: 'outbox-after-simulated-payment' });
      }
    });
  }
  // El primer pago de Mi Hucha vuelve a Mi Hucha, como con Paycomet: allí se ve si la aportación mensual quedó activada.
  if (input.order.startsWith('KH')) return { url: localizedPath(locale, huchaResultPath(input.order)) };
  const query = new URLSearchParams({ pedido: input.order, sig: signCheckoutResult(env.DATA_HMAC_SECRET, input.order) });
  // La renovación de un comercio (Sprint 4.2d) vuelve a la propia renovación, como con Paycomet: no va a una campaña concreta.
  if (input.order.startsWith('KR')) return { url: `${localizedPath(locale, sponsorRenewalPath(input.orgSlug))}?${query.toString()}` };
  // El patrocinio de un colegio con ánimo de lucro sin campaña (Sprint 5.22b) vuelve a su página, como con Paycomet: la iniciativa del cobro solo es su apoyo.
  if (await isEntitySponsorshipOrder(db, input.order)) return { url: `${localizedPath(locale, entitySponsorshipPath(input.orgSlug))}?${query.toString()}` };
  return { url: `${localizedPath(locale, checkoutResultPath(input.orgSlug, input.initiativeId))}?${query.toString()}` };
}
