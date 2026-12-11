'use server';

import { headers } from 'next/headers';
import { z } from 'zod';
import { getEnv } from '@/config/env';
import { getKeyring } from '@/config/keyring';
import { isLocale, type Locale } from '@/i18n/routing';
import { getSessionActor } from '@/lib/auth/session';
import { dispatchOutboxSoon } from '@/lib/panel/outbox-soon';
import { getPrisma } from '@/lib/prisma';
import { localizedPath } from '@/lib/seo/marketing-routes';
import { findOrganizationIdBySlug } from '@/repositories/organization.repository';
import { TenantAccessError, type SessionActor } from '@/repositories/tenant-guard';
import { setDebtFullDeduction, type DebtFullDeductionRejection } from '@/services/debts/debt-full-deduction';
import { debtPaymentPath, settleSimulatedDebtPayment, startDebtPayment, type DebtPaymentDeps, type DebtPaymentRejection } from '@/services/debts/debt-payments';
import { loadInvoicingContext } from '@/services/invoicing/invoicing-context';
import { startKorumPayment, type KorumPaymentRejection } from '@/services/korum-payments/korum-payments';
import { MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { getPaymentProvider, PaymentConfigurationError } from '@/services/payments/provider-factory';

/**
 * Acciones del pago de las deudas desde el panel (Sprint 5.20c2, decisiones 188, 202 y 206). La entidad sale de su `orgSlug` y quien actúa, de la sesión con el
 * segundo factor superado; el servicio comprueba que firma por esa entidad y recalcula lo que se debe. Nunca se fía de un importe o una deuda del navegador.
 */

export type DebtPaymentActionResult = { status: 'REDIRECT'; url: string } | { status: 'REJECTED'; reason: DebtPaymentRejection | 'FORBIDDEN' };
export type KorumPaymentActionResult = { status: 'REDIRECT'; url: string } | { status: 'REJECTED'; reason: KorumPaymentRejection | 'FORBIDDEN' };
export type DebtFullDeductionActionResult = { status: 'SAVED'; on: boolean } | { status: 'REJECTED'; reason: DebtFullDeductionRejection | 'FORBIDDEN' };

async function context(orgSlug: string): Promise<{ actor: SessionActor; organizationId: string } | null> {
  const db = getPrisma();
  const organizationId = await findOrganizationIdBySlug(db, orgSlug.slice(0, 64));
  if (!organizationId) return null;
  const actor = await getSessionActor();
  // Sin el segundo factor lo rechaza el servicio (`requireDebtSigner`), que deja el acceso denegado en la auditoría.
  if (actor.kind !== 'user') return null;
  return { actor, organizationId };
}

async function clientIp(): Promise<string | null> {
  const requestHeaders = await headers();
  return requestHeaders.get('x-forwarded-for')?.split(',')[0]?.trim() || requestHeaders.get('x-real-ip')?.trim() || null;
}

type PanelPaymentStart<R extends string> = { status: 'REDIRECT'; url: string } | { status: 'REJECTED'; reason: R };
type PanelPaymentInput = { payload: unknown; locale: Locale; ip: string | null };

/**
 * Lo común a los dos pagos desde el panel (una deuda o un pago a KORUM que no lo es): la entidad y quien actúa, el proveedor de pagos (sin configurar,
 * «UNAVAILABLE») y el servicio que empieza el pago, que comprueba que firma por esa entidad («FORBIDDEN» si no).
 */
async function startPanelPayment<R extends string>(
  orgSlug: string,
  locale: string,
  payload: unknown,
  start: (deps: DebtPaymentDeps, actor: SessionActor, organizationId: string, input: PanelPaymentInput) => Promise<PanelPaymentStart<R>>
): Promise<PanelPaymentStart<R | 'FORBIDDEN' | 'UNAVAILABLE'>> {
  const scope = await context(orgSlug);
  if (!scope || !isLocale(locale)) return { status: 'REJECTED', reason: 'FORBIDDEN' };
  const db = getPrisma();
  let provider;
  try {
    provider = await getPaymentProvider(db);
  } catch (error) {
    if (error instanceof PaymentConfigurationError) return { status: 'REJECTED', reason: 'UNAVAILABLE' };
    throw error;
  }
  try {
    const result = await start({ db, provider, hmacSecret: getEnv().DATA_HMAC_SECRET }, scope.actor, scope.organizationId, { payload, locale, ip: await clientIp() });
    return result.status === 'REDIRECT' ? result : { status: 'REJECTED', reason: result.reason };
  } catch (error) {
    if (error instanceof TenantAccessError) return { status: 'REJECTED', reason: 'FORBIDDEN' };
    throw error;
  }
}

/** Empieza el pago y devuelve la página de PAYCOMET (o la del simulador). */
export async function payDebtAction(orgSlug: string, locale: string, payload: unknown): Promise<DebtPaymentActionResult> {
  return startPanelPayment(orgSlug, locale, payload, startDebtPayment);
}

/**
 * Pagar a KORUM algo que no es una deuda (Sprint 5.20c4): una aportación voluntaria o un servicio que KORUM pidió. El importe de un servicio lo pone el servidor
 * (el total que pidió KORUM); el de la aportación lo vuelve a comprobar. Empieza el pago y devuelve la página de PAYCOMET (o la del simulador).
 */
export async function payKorumAction(orgSlug: string, locale: string, payload: unknown): Promise<KorumPaymentActionResult> {
  return startPanelPayment(orgSlug, locale, payload, startKorumPayment);
}

const simulatorInput = z.object({ orgSlug: z.string().min(1).max(80), locale: z.string(), order: z.string().max(40), approve: z.boolean() });

/**
 * Confirma o rechaza un pago de deuda del simulador. Solo con `PAYCOMET_MODE=mock`: con cobros reales responde `null` sin hacer nada. Quien no firma por esa entidad
 * recibe «FORBIDDEN», como en las demás acciones del panel.
 */
export async function settleSimulatedDebtPaymentAction(raw: unknown): Promise<{ url: string } | { status: 'REJECTED'; reason: 'FORBIDDEN' } | null> {
  const parsed = simulatorInput.safeParse(raw);
  if (!parsed.success || !isLocale(parsed.data.locale) || getEnv().PAYCOMET_MODE !== 'mock') return null;
  const locale: Locale = parsed.data.locale;
  const scope = await context(parsed.data.orgSlug);
  if (!scope) return { status: 'REJECTED', reason: 'FORBIDDEN' };
  const db = getPrisma();
  const provider = await getPaymentProvider(db);
  if (!(provider instanceof MockPaycometProvider)) return null;
  try {
    // Como el aviso real de PAYCOMET (`/api/webhooks/paycomet`): con la facturación, para que el pago de un servicio saque su factura (Sprint 5.20c4).
    const env = getEnv();
    const events = { qrSecret: env.QR_HMAC_SECRET, invoicing: await loadInvoicingContext(db), keyring: getKeyring, documentsSecret: env.DATA_HMAC_SECRET };
    const outcome = await settleSimulatedDebtPayment(db, provider, scope.actor, scope.organizationId, { order: parsed.data.order, approve: parsed.data.approve }, new Date(), events);
    if (outcome === 'INVALID') return null;
  } catch (error) {
    if (error instanceof TenantAccessError) return { status: 'REJECTED', reason: 'FORBIDDEN' };
    throw error;
  }
  // Como el aviso real de PAYCOMET: el justificante sale en cuanto se ha respondido (a quienes firman y al email general).
  const payment = await db.entityDebtPayment.findFirst({ where: { paycometOrder: parsed.data.order, organizationId: scope.organizationId }, select: { id: true, purpose: true } });
  if (payment) {
    // El justificante de un pago de deuda o el de un pago a KORUM (Sprint 5.20c4), cada uno con su plantilla y su clave.
    const [templateKey, key] = payment.purpose === 'DEBT' ? ['debt.paymentReceived', `:debt-payment:${payment.id}`] : ['korum.paymentReceived', `:korum-payment:${payment.id}`];
    const notices = await db.outboxMessage.findMany({ where: { organizationId: scope.organizationId, status: 'PENDING', templateKey, idempotencyKey: { contains: key } }, select: { id: true }, take: 10 });
    dispatchOutboxSoon(db, notices.map((notice) => notice.id), 'outbox-after-debt-payment');
  }
  return { url: `${localizedPath(locale, debtPaymentPath(parsed.data.orgSlug))}?${new URLSearchParams({ pedido: parsed.data.order }).toString()}` };
}

/** «Descontad toda la deuda»: la pide o la quita una persona firmante. */
export async function setDebtFullDeductionAction(orgSlug: string, payload: unknown): Promise<DebtFullDeductionActionResult> {
  const scope = await context(orgSlug);
  if (!scope) return { status: 'REJECTED', reason: 'FORBIDDEN' };
  try {
    return await setDebtFullDeduction(getPrisma(), scope.actor, scope.organizationId, payload);
  } catch (error) {
    if (error instanceof TenantAccessError) return { status: 'REJECTED', reason: 'FORBIDDEN' };
    throw error;
  }
}
