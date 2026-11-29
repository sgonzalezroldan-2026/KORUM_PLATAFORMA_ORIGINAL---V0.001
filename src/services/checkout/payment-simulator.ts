import { verifyPaymentSimulator } from '@/core/checkout/checkout-rules';
import { confirmedAfterClose } from '@/core/checkout/payment-cutoff';
import type { KorumPrismaClient } from '@/lib/prisma';
import { getSimulatedPayment } from '@/repositories/checkout.repository';
import { formatBankDateTime, type MockPaycometProvider } from '@/services/payments/mock-paycomet';
import type { Keyring } from '@/core/security/crypto';
import type { InvoicingContext } from '@/services/payments/sponsorship-events';
import { handlePaymentWebhook } from '@/services/payments/paycomet-webhook.service';

/**
 * Simulador de la página de pago (solo `PAYCOMET_MODE=mock`, desarrollo, demostración y pruebas E2E). Sustituye a la página de Paycomet: la
 * persona confirma o rechaza y el simulador fabrica la **misma notificación firmada** que enviaría Paycomet y la entrega al webhook de verdad,
 * así que el asiento, el pase y los emails siguen exactamente el camino real. No hay ningún atajo que acredite dinero sin esa notificación.
 */


export type SimulatorOutcome = 'SETTLED' | 'NOT_PENDING' | 'INVALID';

export async function settleSimulatedPayment(
  db: KorumPrismaClient,
  provider: MockPaycometProvider,
  input: { orgSlug: string; initiativeId: number; order: string; signature: string; approve: boolean },
  secrets: { hmacSecret: string; qrSecret: string; invoicing?: InvoicingContext; keyring?: Keyring },
  now: Date = new Date()
): Promise<SimulatorOutcome> {
  if (!verifyPaymentSimulator(secrets.hmacSecret, input.order, input.signature)) return 'INVALID';
  const payment = await getSimulatedPayment(db, input.orgSlug, input.initiativeId, input.order);
  if (!payment) return 'INVALID';
  if (payment.status !== 'PENDING') return 'NOT_PENDING';

  // El primer pago de Mi Hucha guarda la tarjeta: como Paycomet, la notificación trae su token.
  const card = payment.walletSubscriptionId !== null && input.approve ? provider.savedCardFor(input.order) : undefined;
  // Como la página de PAYCOMET, la de pago de una familia caduca al cierre de la iniciativa (Sprint 5.17b, decisión 79): pagar después ya no se aprueba. Un comercio
  // no caduca así: su pago tardío espera en su bolsa (Regla 02 §5).
  const expired = payment.type !== 'SPONSORSHIP' && payment.walletSubscriptionId === null && confirmedAfterClose(payment.initiative, now);
  const notification = provider.buildNotification({ kind: 'PAYMENT', order: input.order, amountCents: payment.totalChargedCents, response: input.approve && !expired ? 'OK' : 'KO', bankDateTime: formatBankDateTime(now), card });
  const { keyring } = secrets;
  const result = await handlePaymentWebhook(db, provider, notification.rawBody, notification.contentType, now, { qrSecret: secrets.qrSecret, invoicing: secrets.invoicing, keyring: keyring ? () => keyring : undefined, documentsSecret: secrets.hmacSecret });
  return result.outcome === 'PROCESSED' || result.outcome === 'DUPLICATE' ? 'SETTLED' : 'INVALID';
}
