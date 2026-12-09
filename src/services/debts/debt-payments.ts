import { z } from 'zod';
import { debtPaymentAmountError, DEBT_PAYMENT_PENDING_MINUTES, newDebtPaymentOrder, type DebtPaymentAmountError } from '@/core/finance/entity-debt-payment-rules';
import { SIGNER_ROLES } from '@/core/security/double-check-evaluation';
import type { Locale } from '@/i18n/routing';
import { inTransaction } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { reserveAttempt } from '@/lib/rate-limit';
import { DEBT_PAYMENT_RULE } from '@/lib/rate-limit-rules';
import { absoluteUrl, localizedPath } from '@/lib/seo/marketing-routes';
import { authorizeTenant, recordAudit, TenantAccessError, type SessionActor } from '@/repositories/tenant-guard';
import { startHostedRedirect } from '@/services/checkout/hosted-checkout';
import { formatBankDateTime, type MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { handlePaymentWebhook } from '@/services/payments/paycomet-webhook.service';
import type { PaymentProvider } from '@/services/payments/payment-provider';
import { refundDebtPaymentExcess } from './debt-payment-refunds';
import { outstandingDebtsOf } from './entity-debts';

/**
 * La entidad paga lo que debe a KORUM desde su panel (Sprint 5.20c2, decisiones 188, 195 y 201). Una persona firmante, con su segundo factor reciente, elige una
 * deuda o todas y cuánto (entero o una parte, mínimo 5 € salvo que quede menos) y paga con tarjeta o Bizum en la página de PAYCOMET. El importe lo comprueba el
 * servidor con lo que se debe hoy; lo que de verdad baja la deuda es el aviso de PAYCOMET (`debt-payment-events.ts`). Se puede pagar también con la entidad
 * suspendida: es cumplir una obligación (condiciones §15.2). La otra persona firmante y el email general reciben el justificante al cobrarse.
 */

export const debtPaymentSchema = z
  .object({
    debtId: z.number().int().positive().max(2_147_483_647).nullable(),
    amountCents: z.number().int().positive().max(100_000_000),
    method: z.enum(['CARD', 'BIZUM'])
  })
  .strict();

export type DebtPaymentRejection = 'INVALID_INPUT' | 'NOT_FOUND' | DebtPaymentAmountError | 'PAYMENT_IN_PROGRESS' | 'RATE_LIMITED' | 'UNAVAILABLE';
export type DebtPaymentStart = { status: 'REDIRECT'; url: string } | { status: 'REJECTED'; reason: DebtPaymentRejection };

export const DEBT_PAYMENT_ACTION = 'entity_debt.pay';

/** Solo quien firma por la entidad, con su segundo factor: pagar mueve dinero de la entidad. */
export async function requireDebtSigner(db: KorumPrismaClient, actor: SessionActor, organizationId: string, action: string): Promise<Extract<SessionActor, { kind: 'user' }>> {
  if (actor.kind !== 'user' || actor.secondFactor !== true) {
    await recordAudit(db, actor, { action: 'tenant.access_denied', organizationId, targetType: 'Organization', targetId: organizationId, metadata: { reason: 'SECOND_FACTOR_REQUIRED', attempted: action } });
    throw new TenantAccessError(actor.kind === 'user' ? 'ROLE_NOT_ALLOWED' : 'ANONYMOUS');
  }
  await authorizeTenant(db, actor, organizationId, { roles: SIGNER_ROLES, action, targetType: 'Organization', targetId: organizationId, allowSuperadmin: false });
  return actor;
}

/** Dónde vuelve la persona tras pagar: el panel, que exige su sesión. El pedido no da acceso a nada por sí solo. */
export const debtPaymentPath = (orgSlug: string): string => `/panel/${orgSlug}/liquidaciones/pago-deuda`;

export interface DebtPaymentDeps {
  db: KorumPrismaClient;
  provider: PaymentProvider;
  hmacSecret: string;
}

export async function startDebtPayment(deps: DebtPaymentDeps, actor: SessionActor, organizationId: string, input: { payload: unknown; locale: Locale; ip: string | null }, now: Date = new Date()): Promise<DebtPaymentStart> {
  const { db } = deps;
  const signer = await requireDebtSigner(db, actor, organizationId, DEBT_PAYMENT_ACTION);
  const parsed = debtPaymentSchema.safeParse(input.payload);
  if (!parsed.success) return { status: 'REJECTED', reason: 'INVALID_INPUT' };
  const request = parsed.data;
  if (!(await reserveAttempt(db, `${DEBT_PAYMENT_RULE.prefix}${organizationId}:${signer.userId}`, DEBT_PAYMENT_RULE, now))) return { status: 'REJECTED', reason: 'RATE_LIMITED' };

  const created = await inTransaction(db, async (tx): Promise<{ id: number; order: string; slug: string } | DebtPaymentRejection> => {
    // La fila de la entidad, bloqueada: dos personas que pagan a la vez van una detrás de otra y la segunda ve el pago de la primera.
    const organization = await tx.organization.update({ where: { id: organizationId }, data: { updatedAt: now }, select: { slug: true } });
    const recent = await tx.entityDebtPayment.count({ where: { organizationId, status: 'PENDING', createdAt: { gt: new Date(now.getTime() - DEBT_PAYMENT_PENDING_MINUTES * 60_000) } } });
    if (recent > 0) return 'PAYMENT_IN_PROGRESS';
    const debts = await outstandingDebtsOf(tx, organizationId);
    const target = request.debtId === null ? debts : debts.filter((debt) => debt.id === request.debtId);
    if (request.debtId !== null && target.length === 0) return 'NOT_FOUND';
    const error = debtPaymentAmountError(request.amountCents, target.reduce((sum, debt) => sum + debt.outstandingCents, 0));
    if (error) return error;
    const order = newDebtPaymentOrder();
    const payment = await tx.entityDebtPayment.create({
      data: { organizationId, debtId: request.debtId, paycometOrder: order, paymentMethod: request.method, amountCents: request.amountCents, payerUserId: signer.userId, locale: input.locale, createdAt: now },
      select: { id: true }
    });
    await tx.auditLog.create({
      data: { actorType: 'USER', actorUserId: signer.userId, organizationId, action: 'entity_debt.payment_started', targetType: 'EntityDebtPayment', targetId: String(payment.id), metadataJson: { debtId: request.debtId, amountCents: request.amountCents, method: request.method } }
    });
    return { id: payment.id, order, slug: organization.slug };
  });
  if (typeof created === 'string') return { status: 'REJECTED', reason: created };

  const path = debtPaymentPath(created.slug);
  const query = `?${new URLSearchParams({ pedido: created.order }).toString()}`;
  const url = await startHostedRedirect(deps.provider, deps.hmacSecret, {
    order: created.order,
    totalChargedCents: request.amountCents,
    method: request.method,
    locale: input.locale,
    ip: input.ip,
    returnUrl: `${absoluteUrl(input.locale, path)}${query}`,
    simulatorUrl: `${localizedPath(input.locale, `${path}/simulador`)}${query}`
  });
  if (url) return { status: 'REDIRECT', url };
  // Sin una página de pago fiable no se cobra nada: el pago queda fallido y se puede volver a intentar.
  await db.entityDebtPayment.updateMany({ where: { id: created.id, status: 'PENDING' }, data: { status: 'FAILED', failedAt: now } });
  return { status: 'REJECTED', reason: 'UNAVAILABLE' };
}

export type SimulatedDebtPaymentOutcome = 'SETTLED' | 'NOT_PENDING' | 'INVALID';

/**
 * Simulador de la página de pago (solo `PAYCOMET_MODE=mock`): fabrica la misma notificación firmada que enviaría PAYCOMET y la entrega al webhook de verdad.
 * Si sobraba algo, lo devuelve al momento, como haría la tarea `MASS_REFUND`.
 */
export async function settleSimulatedDebtPayment(
  db: KorumPrismaClient,
  provider: MockPaycometProvider,
  actor: SessionActor,
  organizationId: string,
  input: { order: string; approve: boolean },
  now: Date = new Date()
): Promise<SimulatedDebtPaymentOutcome> {
  await requireDebtSigner(db, actor, organizationId, DEBT_PAYMENT_ACTION);
  const payment = await db.entityDebtPayment.findFirst({ where: { paycometOrder: input.order, organizationId }, select: { id: true, status: true, amountCents: true } });
  if (!payment) return 'INVALID';
  if (payment.status !== 'PENDING') return 'NOT_PENDING';
  const notification = provider.buildNotification({ kind: 'PAYMENT', order: input.order, amountCents: payment.amountCents, response: input.approve ? 'OK' : 'KO', bankDateTime: formatBankDateTime(now) });
  const result = await handlePaymentWebhook(db, provider, notification.rawBody, notification.contentType, now);
  if (result.outcome !== 'PROCESSED' && result.outcome !== 'DUPLICATE') return 'INVALID';
  if (input.approve) await refundDebtPaymentExcess(db, provider, payment.id, '127.0.0.1', now);
  return 'SETTLED';
}

export interface DebtPaymentResultView {
  order: string;
  status: 'PENDING' | 'COMPLETED' | 'FAILED' | 'CHARGEBACK';
  method: 'CARD' | 'BIZUM';
  amountCents: number;
  appliedCents: number;
  excessCents: number;
  excessRefunded: boolean;
  outstandingCents: number;
  /**
   * A qué clases de deuda fue, para decir si llevan IVA (N70, Sprint 5.20c2b; decisión 214, Sprint 5.20c3): un cargo y la comisión que correspondía ya lo llevan
   * en su factura; lo reclamado tras un contracargo y una penalización no lo llevan. Vacío si no bajó ninguna.
   */
  paid: DebtVatTag[];
}

/** Una frase por clase de deuda pagada, en este orden. */
export type DebtVatTag = 'CHARGE' | 'COMMISSION' | 'CLAIM' | 'CLAIM_FEE' | 'PENALTY';
const DEBT_VAT_TAGS: readonly DebtVatTag[] = ['CHARGE', 'COMMISSION', 'CLAIM', 'CLAIM_FEE', 'PENALTY'];

/** Lo que ve quien vuelve de pagar: el estado que ya está guardado (lo decide el aviso de PAYCOMET, nunca la vuelta). Solo un pago de su entidad. */
export async function loadDebtPaymentResult(db: KorumPrismaClient, actor: SessionActor, organizationId: string, order: string): Promise<DebtPaymentResultView | null> {
  await authorizeTenant(db, actor, organizationId, { roles: SIGNER_ROLES, action: 'payout.read', targetType: 'Organization', targetId: organizationId });
  const payment = await db.entityDebtPayment.findFirst({
    where: { paycometOrder: order.slice(0, 40), organizationId },
    select: { id: true, paycometOrder: true, status: true, paymentMethod: true, amountCents: true, appliedCents: true, excessCents: true, excessRefundedAt: true }
  });
  if (!payment) return null;
  const paidDebts = await db.entityDebtMovement.findMany({ where: { debtPaymentId: payment.id, kind: 'PANEL_PAYMENT' }, select: { debt: { select: { origin: true, breachKind: true, chargebackCase: { select: { claimFeeCents: true } } } } } });
  const tags = new Set<DebtVatTag>(
    paidDebts.map(({ debt }): DebtVatTag => {
      if (debt.origin === 'REFUND_CHARGE') return 'CHARGE';
      // Con la comisión de PAYCOMET (Sprint 5.20c3d, decisión 225), esa parte lleva su IVA en su factura.
      if (debt.origin === 'CHARGEBACK_CLAIM') return (debt.chargebackCase?.claimFeeCents ?? 0) > 0 ? 'CLAIM_FEE' : 'CLAIM';
      return debt.breachKind === 'COMMISSION' ? 'COMMISSION' : 'PENALTY';
    })
  );
  const remaining = await db.entityDebt.aggregate({ where: { organizationId, settledAt: null }, _sum: { outstandingCents: true } });
  return {
    order: payment.paycometOrder,
    status: payment.status,
    method: payment.paymentMethod === 'BIZUM' ? 'BIZUM' : 'CARD',
    amountCents: payment.amountCents,
    appliedCents: payment.appliedCents,
    excessCents: payment.excessCents,
    excessRefunded: payment.excessRefundedAt !== null,
    outstandingCents: remaining._sum.outstandingCents ?? 0,
    paid: DEBT_VAT_TAGS.filter((tag) => tags.has(tag))
  };
}
