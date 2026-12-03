import { pledgeWithdrawalDeadline } from '@/core/pledges/pledge-rules';
import type { Db } from '@/lib/db';

/**
 * Escritura en la bandeja de salida de los emails que provoca el flujo del dinero. Siempre dentro de la transacción del cambio que los
 * origina (el asiento y el aviso se confirman juntos o no se confirma nada) y con clave de idempotencia: repetir el webhook no duplica el
 * email. El envío lo hace `dispatchOutbox`. Los avisos a quienes firman están en `src/core/jobs/notify.ts`.
 */

/** Destinatario de una aportación: la cuenta si la hay, o el email de invitado. `null` si no hay a quién escribir. */
async function recipientOf(tx: Db, contribution: { userId: string | null; guestEmail: string | null }): Promise<string | null> {
  if (contribution.guestEmail) return contribution.guestEmail;
  if (!contribution.userId) return null;
  const user = await tx.user.findUnique({ where: { id: contribution.userId }, select: { email: true, gdprAnonymizedAt: true } });
  return user && !user.gdprAnonymizedAt ? user.email : null;
}

/**
 * Recibo de una donación confirmada (`contribution.receipt`). Las entradas llevan su propio email con el QR (`ticket.pass`) y los vales el suyo (`voucher.pass`). Un mes de
 * Mi Hucha lleva el suyo (`pledge.charged`): el mismo recibo más el mes, la gestión y el enlace para pausar o cambiar. Una aportación «sin producto» de una venta de vales
 * (Sprint 5.14b, decisión 64) lleva su recibo, sin certificado: `voucher.noProductReceipt`.
 */
export async function queueContributionReceipt(tx: Db, contributionId: number): Promise<void> {
  const contribution = await tx.contribution.findUniqueOrThrow({
    where: { id: contributionId },
    select: {
      id: true,
      type: true,
      organizationId: true,
      initiativeId: true,
      userId: true,
      guestEmail: true,
      locale: true,
      amountCents: true,
      guaranteeContributionCents: true,
      totalChargedCents: true,
      groupName: true,
      paycometOrder: true,
      pledgeCycle: true,
      walletSubscription: { select: { totalMonths: true, activatedAt: true, termsVersion: true } },
      voucherNoProduct: true,
      /** La versión de las condiciones aceptada con la casilla (Sprint 5.15): va en el recibo. */
      legalAcceptances: { select: { version: true }, take: 1 },
      initiative: { select: { ticketPriceCents: true, ticketFeeMode: true } },
      organization: { select: { ley49: true, ley49VerifiedAt: true } }
    }
  });
  const termsVersion = contribution.legalAcceptances[0]?.version;
  if (contribution.type === 'TICKET' && contribution.voucherNoProduct && contribution.paycometOrder) {
    await queueNoProductReceipt(tx, { ...contribution, paycometOrder: contribution.paycometOrder, termsVersion });
    return;
  }
  if (contribution.type !== 'DONATION' || !contribution.paycometOrder) return;
  const toAddress = await recipientOf(tx, contribution);
  if (!toAddress) return;
  // Certificado fiscal solo si el régimen está acreditado (Regla 02 §9); si no, justificante nominativo.
  const fiscalCertificate = contribution.organization.ley49 && contribution.organization.ley49VerifiedAt !== null;
  if (contribution.walletSubscription && contribution.pledgeCycle !== null) {
    await tx.outboxMessage.createMany({
      data: [
        {
          idempotencyKey: `pledge.charged:${contribution.id}`,
          templateKey: 'pledge.charged',
          locale: contribution.locale,
          toAddress,
          userId: contribution.userId,
          organizationId: contribution.organizationId,
          payloadJson: {
            initiativeId: contribution.initiativeId,
            // Para su factura simplificada (Sprint 5.20b), que se lee al enviar.
            contributionId: contribution.id,
            amountCents: contribution.amountCents,
            feeCents: contribution.totalChargedCents - contribution.amountCents,
            totalCents: contribution.totalChargedCents,
            reference: contribution.paycometOrder,
            cycle: contribution.pledgeCycle,
            totalMonths: contribution.walletSubscription.totalMonths,
            fiscalCertificate,
            // El primer mes es la bienvenida (Sprint 5.15): hasta cuándo cancelar devuelve la gestión, y las condiciones aceptadas.
            ...(contribution.pledgeCycle === 1 && contribution.walletSubscription.activatedAt ? { withdrawalUntil: pledgeWithdrawalDeadline(contribution.walletSubscription.activatedAt).toISOString() } : {}),
            ...(contribution.walletSubscription.termsVersion ? { termsVersion: contribution.walletSubscription.termsVersion } : {})
          }
        }
      ],
      skipDuplicates: true
    });
    return;
  }
  await tx.outboxMessage.createMany({
    data: [
      {
        idempotencyKey: `contribution.receipt:${contribution.id}`,
        templateKey: 'contribution.receipt',
        locale: contribution.locale,
        toAddress,
        userId: contribution.userId,
        organizationId: contribution.organizationId,
        payloadJson: {
          initiativeId: contribution.initiativeId,
          amountCents: contribution.amountCents,
          guaranteeCents: contribution.guaranteeContributionCents,
          totalCents: contribution.totalChargedCents,
          reference: contribution.paycometOrder,
          groupName: contribution.groupName,
          fiscalCertificate,
          ...(termsVersion ? { termsVersion } : {})
        }
      }
    ],
    skipDuplicates: true
  });
}

/**
 * Recibo de una aportación «sin producto» (decisión 64): sin vales, sin QR y sin certificado. Se mide en vales: el precio de la venta no cambia una vez publicada, así
 * que a cuántos vales equivale sale del importe (en `ADD`, lo que llega a la venta; en `INC`, lo cobrado por los vales, con la gestión dentro).
 */
async function queueNoProductReceipt(
  tx: Db,
  contribution: {
    id: number;
    organizationId: string;
    initiativeId: number;
    userId: string | null;
    guestEmail: string | null;
    locale: 'es' | 'ca' | 'en';
    amountCents: number;
    guaranteeContributionCents: number;
    totalChargedCents: number;
    paycometOrder: string;
    initiative: { ticketPriceCents: number | null; ticketFeeMode: 'ADD' | 'INC' | null };
    termsVersion: string | undefined;
  }
): Promise<void> {
  const toAddress = await recipientOf(tx, contribution);
  const price = contribution.initiative.ticketPriceCents;
  if (!toAddress || price === null || price <= 0) return;
  const grossCents = contribution.initiative.ticketFeeMode === 'INC' ? contribution.totalChargedCents - contribution.guaranteeContributionCents : contribution.amountCents;
  const feeCents = contribution.totalChargedCents - contribution.guaranteeContributionCents - contribution.amountCents;
  await tx.outboxMessage.createMany({
    data: [
      {
        idempotencyKey: `voucher.noProductReceipt:${contribution.id}`,
        templateKey: 'voucher.noProductReceipt',
        locale: contribution.locale,
        toAddress,
        userId: contribution.userId,
        organizationId: contribution.organizationId,
        payloadJson: {
          initiativeId: contribution.initiativeId,
          contributionId: contribution.id,
          equivalentVouchers: Math.max(1, Math.round(grossCents / price)),
          amountCents: contribution.amountCents,
          // Lo cobrado (sin la aportación voluntaria) menos lo que llega a la venta: en `ADD` la gestión se sumó y en `INC` iba dentro del importe de los vales.
          feeCents,
          guaranteeCents: contribution.guaranteeContributionCents,
          totalCents: contribution.totalChargedCents,
          reference: contribution.paycometOrder,
          ...(contribution.termsVersion ? { termsVersion: contribution.termsVersion } : {})
        }
      }
    ],
    skipDuplicates: true
  });
}

/**
 * Aviso de que el dinero ya vuelve al medio de pago (`refund.issued`). Se escribe cuando el reembolso queda asentado. `amountCents` cuando no vuelve todo lo
 * cobrado: lo no gastado de unos vales (Sprint 5.14c, `partial`), la gestión de Mi Hucha devuelta en sus 14 días (`pledgeFee`) o, después de ella, el resto del
 * cobro (`rest`) (Sprint 5.15). Cada una tiene su clave: un mismo cobro puede recibir los dos últimos avisos.
 */
export type RefundIssuedVariant = 'full' | 'partial' | 'pledgeFee' | 'rest';

export const refundIssuedKey = (contributionId: number, variant: RefundIssuedVariant = 'full'): string =>
  variant === 'pledgeFee' ? `refund.issued:${contributionId}:fee` : variant === 'rest' ? `refund.issued:${contributionId}:rest` : `refund.issued:${contributionId}`;

/**
 * La devolución de la gestión de Mi Hucha se anuló porque quien pagó ya recuperó el cobro entero (Sprint 5.19c, decisión 160): se le avisa para que no espere otra
 * devolución. Una vez por cobro.
 */
export async function queuePledgeFeeRefundCancelled(tx: Db, contributionId: number, options: { feeCents: number; via: 'CHARGEBACK' | 'REFUND' }): Promise<void> {
  const contribution = await tx.contribution.findUniqueOrThrow({ where: { id: contributionId }, select: { organizationId: true, userId: true, guestEmail: true, locale: true, totalChargedCents: true } });
  const toAddress = await recipientOf(tx, contribution);
  if (!toAddress) return;
  await tx.outboxMessage.createMany({
    data: [{ idempotencyKey: `pledge.feeRefundCancelled:${contributionId}`, templateKey: 'pledge.feeRefundCancelled', locale: contribution.locale, toAddress, userId: contribution.userId, organizationId: contribution.organizationId, payloadJson: { feeCents: options.feeCents, chargedCents: contribution.totalChargedCents, via: options.via } }],
    skipDuplicates: true
  });
}

export async function queueRefundIssued(tx: Db, contributionId: number, options: { amountCents?: number; variant?: RefundIssuedVariant } = {}): Promise<void> {
  const variant = options.variant ?? 'full';
  const contribution = await tx.contribution.findUniqueOrThrow({
    where: { id: contributionId },
    select: { id: true, organizationId: true, initiativeId: true, userId: true, guestEmail: true, locale: true, totalChargedCents: true }
  });
  const toAddress = await recipientOf(tx, contribution);
  if (!toAddress) return;
  await tx.outboxMessage.createMany({
    data: [
      {
        idempotencyKey: refundIssuedKey(contribution.id, variant),
        templateKey: 'refund.issued',
        locale: contribution.locale,
        toAddress,
        userId: contribution.userId,
        organizationId: contribution.organizationId,
        payloadJson: { initiativeId: contribution.initiativeId, contributionId: contribution.id, amountCents: options.amountCents ?? contribution.totalChargedCents, ...(variant === 'pledgeFee' ? { pledgeFee: true } : {}) }
      }
    ],
    skipDuplicates: true
  });
}
