import { z } from 'zod';
import { newDebtPaymentOrder } from '@/core/finance/entity-debt-payment-rules';
import { supportAmountError, type SupportAmountError } from '@/core/finance/korum-payment-rules';
import type { Locale } from '@/i18n/routing';
import { inTransaction, type Db } from '@/lib/db';
import { reserveAttempt } from '@/lib/rate-limit';
import { DEBT_PAYMENT_RULE } from '@/lib/rate-limit-rules';
import type { SessionActor } from '@/repositories/tenant-guard';
import { openPanelPaymentPage, panelPaymentInProgress, requireDebtSigner, type DebtPaymentDeps } from '@/services/debts/debt-payments';
import { isLeaving } from '@/services/debts/entity-debts';

/**
 * Pagar a KORUM desde el panel algo que no es una deuda (Sprint 5.20c4, N58; decisiones 198 y 232 a 234): una **aportación voluntaria** de la entidad o un
 * **servicio** que KORUM le pidió desde la consola. Lo paga una persona firmante con su segundo factor reciente, con tarjeta o Bizum en la página de PAYCOMET, con
 * el mismo pedido `KE` y la misma vuelta que un pago de deuda. El importe lo comprueba el servidor; lo que de verdad cuenta es el aviso de PAYCOMET
 * (`korum-payment-events.ts`). Un pago desde el panel cada vez, sea de lo que sea.
 *
 * - **La aportación** no se puede hacer con la entidad suspendida, con la baja pedida o el cierre anunciado, ni debiendo algo a KORUM: primero va lo que se debe y
 *   nadie aporta por error mientras la entidad se va o está parada.
 * - **El servicio** se paga entero y se puede pagar también suspendida o con la baja pedida: es cumplir lo pedido, como una deuda (sin serlo).
 */

export const korumPaymentSchema = z.discriminatedUnion('purpose', [
  z.object({ purpose: z.literal('VOLUNTARY'), amountCents: z.number().int().positive().max(100_000_000), method: z.enum(['CARD', 'BIZUM']) }).strict(),
  z.object({ purpose: z.literal('SERVICE'), serviceRequestId: z.number().int().positive().max(2_147_483_647), method: z.enum(['CARD', 'BIZUM']) }).strict()
]);

export type KorumPaymentRejection =
  | 'INVALID_INPUT'
  | SupportAmountError
  | 'SUPPORT_SUSPENDED'
  | 'SUPPORT_LEAVING'
  | 'SUPPORT_WITH_DEBT'
  | 'NOT_FOUND'
  | 'SERVICE_NOT_OPEN'
  | 'PAYMENT_IN_PROGRESS'
  | 'RATE_LIMITED'
  | 'UNAVAILABLE';
export type KorumPaymentStart = { status: 'REDIRECT'; url: string } | { status: 'REJECTED'; reason: KorumPaymentRejection };

export const KORUM_PAYMENT_ACTION = 'korum_payment.pay';

/** ¿Puede la entidad aportar ahora? Sin suspensión de la entidad, sin baja ni cierre abiertos y sin deber nada. `null` si puede. */
export async function supportBlockedReason(db: Db, organizationId: string): Promise<Extract<KorumPaymentRejection, `SUPPORT_${string}`> | null> {
  if ((await db.organizationSuspension.count({ where: { organizationId, initiativeId: null, liftedAt: null } })) > 0) return 'SUPPORT_SUSPENDED';
  if (await isLeaving(db, organizationId)) return 'SUPPORT_LEAVING';
  if ((await db.entityDebt.count({ where: { organizationId, settledAt: null } })) > 0) return 'SUPPORT_WITH_DEBT';
  return null;
}

export async function startKorumPayment(deps: DebtPaymentDeps, actor: SessionActor, organizationId: string, input: { payload: unknown; locale: Locale; ip: string | null }, now: Date = new Date()): Promise<KorumPaymentStart> {
  const { db } = deps;
  const signer = await requireDebtSigner(db, actor, organizationId, KORUM_PAYMENT_ACTION);
  const parsed = korumPaymentSchema.safeParse(input.payload);
  if (!parsed.success) return { status: 'REJECTED', reason: 'INVALID_INPUT' };
  const request = parsed.data;
  if (request.purpose === 'VOLUNTARY') {
    const amountError = supportAmountError(request.amountCents);
    if (amountError) return { status: 'REJECTED', reason: amountError };
  }
  // El mismo cupo que los pagos de deuda: es la misma página de pago y el mismo riesgo de abuso.
  if (!(await reserveAttempt(db, `${DEBT_PAYMENT_RULE.prefix}${organizationId}:${signer.userId}`, DEBT_PAYMENT_RULE, now))) return { status: 'REJECTED', reason: 'RATE_LIMITED' };

  const created = await inTransaction(db, async (tx): Promise<{ id: number; order: string; slug: string; amountCents: number } | KorumPaymentRejection> => {
    // La entidad antes que el servicio, el mismo orden que su cierre y que el cobro (la retirada solo bloquea el servicio). La fila de la entidad, bloqueada:
    // dos personas que pagan a la vez van una detrás de otra y la segunda ve el pago de la primera.
    const organization = await tx.organization.update({ where: { id: organizationId }, data: { updatedAt: now }, select: { slug: true, archivedAt: true } });
    const service =
      request.purpose === 'SERVICE'
        ? await (async () => {
            const { count } = await tx.korumServiceRequest.updateMany({ where: { id: request.serviceRequestId, organizationId }, data: { updatedAt: now } });
            return count === 0 ? null : tx.korumServiceRequest.findUniqueOrThrow({ where: { id: request.serviceRequestId }, select: { id: true, status: true, totalCents: true } });
          })()
        : null;
    if (request.purpose === 'SERVICE' && !service) return 'NOT_FOUND';
    if (organization.archivedAt !== null) return 'UNAVAILABLE';
    if (await panelPaymentInProgress(tx, organizationId, now)) return 'PAYMENT_IN_PROGRESS';
    if (service && service.status !== 'OPEN') return 'SERVICE_NOT_OPEN';
    if (request.purpose === 'VOLUNTARY') {
      const blocked = await supportBlockedReason(tx, organizationId);
      if (blocked) return blocked;
    }
    const amountCents = service ? service.totalCents : request.purpose === 'VOLUNTARY' ? request.amountCents : 0;
    const order = newDebtPaymentOrder();
    const payment = await tx.entityDebtPayment.create({
      data: {
        organizationId,
        purpose: request.purpose,
        serviceRequestId: service?.id ?? null,
        paycometOrder: order,
        paymentMethod: request.method,
        amountCents,
        payerUserId: signer.userId,
        locale: input.locale,
        createdAt: now
      },
      select: { id: true }
    });
    await tx.auditLog.create({
      data: {
        actorType: 'USER',
        actorUserId: signer.userId,
        organizationId,
        action: 'korum_payment.started',
        targetType: 'EntityDebtPayment',
        targetId: String(payment.id),
        metadataJson: { purpose: request.purpose, amountCents, method: request.method, ...(service ? { serviceId: service.id } : {}) }
      }
    });
    return { id: payment.id, order, slug: organization.slug, amountCents };
  });
  if (typeof created === 'string') return { status: 'REJECTED', reason: created };
  return openPanelPaymentPage(deps, { ...created, method: request.method, locale: input.locale, ip: input.ip }, now);
}
