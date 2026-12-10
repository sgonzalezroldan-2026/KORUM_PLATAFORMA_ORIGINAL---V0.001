import { DEBT_PAYMENT_PENDING_MINUTES } from '@/core/finance/entity-debt-payment-rules';
import { KORUM_SUPPORT_MAX_CENTS, KORUM_SUPPORT_MIN_CENTS, serviceReference } from '@/core/finance/korum-payment-rules';
import { SIGNER_ROLES } from '@/core/security/double-check-evaluation';
import type { KorumServiceRequestStatus } from '@/generated/prisma/enums';
import type { KorumPrismaClient } from '@/lib/prisma';
import { authorizeTenant, type SessionActor } from '@/repositories/tenant-guard';
import { serviceInvoicesIssuedOutside } from '@/services/invoicing/korum-service-invoice';
import { supportBlockedReason, type KorumPaymentRejection } from './korum-payments';

/**
 * Lo que enseña «Pagos a KORUM» en Liquidaciones (Sprint 5.20c4): los servicios que KORUM ha pedido a la entidad (pendientes, pagados y retirados), los pagos
 * cobrados o devueltos por el banco con su factura (los servicios) o su justificante (la aportación), si hay un pago en curso y si ahora se puede aportar. Solo de
 * su entidad y para quien firma (o el Super-Admin, sin poder pagar).
 */

const SHOWN = 20;

export interface KorumServiceView {
  id: number;
  reference: string;
  concept: string;
  baseCents: number;
  vatCents: number;
  totalCents: number;
  status: KorumServiceRequestStatus;
  at: string;
  withdrawExplanation: string | null;
}

export interface KorumPaymentView {
  id: number;
  order: string;
  purpose: 'VOLUNTARY' | 'SERVICE';
  status: 'COMPLETED' | 'CHARGEBACK';
  amountCents: number;
  appliedCents: number;
  excessCents: number;
  excessRefunded: boolean;
  serviceReference: string | null;
  /** `rectified`: ya tiene su rectificativa (tras un contracargo puede esperar a que se pueda emitir). */
  invoice: { id: number; number: string; rectified: boolean } | null;
  /** La factura (o su rectificativa) se emitió fuera de la plataforma y el Super-Admin cerró su alerta con una nota. */
  invoiceOutside: boolean;
  at: string;
}

export interface KorumPaymentsPanelView {
  services: KorumServiceView[];
  payments: KorumPaymentView[];
  /** Un pago desde el panel (de lo que sea) empezado hace menos de 30 minutos y sin respuesta: no se empieza otro. */
  inProgress: { order: string; amountCents: number } | null;
  /** Por qué no se puede aportar ahora; `null` si se puede. */
  supportBlocked: Extract<KorumPaymentRejection, `SUPPORT_${string}`> | null;
  supportMinCents: number;
  supportMaxCents: number;
  /** Nada que enseñar aparte del formulario de la aportación. */
  empty: boolean;
}

export async function loadKorumPaymentsPanel(db: KorumPrismaClient, actor: SessionActor, organizationId: string, now: Date = new Date()): Promise<KorumPaymentsPanelView> {
  await authorizeTenant(db, actor, organizationId, { roles: SIGNER_ROLES, action: 'payout.read', targetType: 'Organization', targetId: organizationId });
  const [services, payments, pending, supportBlocked] = await Promise.all([
    db.korumServiceRequest.findMany({
      where: { organizationId },
      orderBy: [{ status: 'asc' }, { id: 'desc' }],
      take: SHOWN,
      select: { id: true, concept: true, baseCents: true, vatCents: true, totalCents: true, status: true, createdAt: true, paidAt: true, withdrawnAt: true, withdrawExplanation: true }
    }),
    db.entityDebtPayment.findMany({
      where: { organizationId, purpose: { in: ['VOLUNTARY', 'SERVICE'] }, status: { in: ['COMPLETED', 'CHARGEBACK'] } },
      orderBy: { id: 'desc' },
      take: SHOWN,
      select: {
        id: true,
        paycometOrder: true,
        purpose: true,
        status: true,
        amountCents: true,
        appliedCents: true,
        excessCents: true,
        excessRefundedAt: true,
        serviceRequestId: true,
        completedAt: true,
        chargebackAt: true,
        createdAt: true,
        invoices: { where: { invoiceType: 'F1' }, select: { id: true, invoiceNumber: true, rectifications: { select: { id: true }, take: 1 } }, take: 1 }
      }
    }),
    db.entityDebtPayment.findFirst({
      where: { organizationId, status: 'PENDING', createdAt: { gt: new Date(now.getTime() - DEBT_PAYMENT_PENDING_MINUTES * 60_000) } },
      orderBy: { id: 'desc' },
      select: { paycometOrder: true, amountCents: true }
    }),
    supportBlockedReason(db, organizationId)
  ]);
  const outside = await serviceInvoicesIssuedOutside(db, payments.filter((row) => row.purpose === 'SERVICE').map((row) => row.id));
  return {
    services: services.map((row) => ({
      id: row.id,
      reference: serviceReference(row.id),
      concept: row.concept,
      baseCents: row.baseCents,
      vatCents: row.vatCents,
      totalCents: row.totalCents,
      status: row.status,
      at: (row.paidAt ?? row.withdrawnAt ?? row.createdAt).toISOString(),
      withdrawExplanation: row.withdrawExplanation
    })),
    payments: payments.flatMap((row): KorumPaymentView[] =>
      row.purpose === 'DEBT' || row.status === 'PENDING' || row.status === 'FAILED'
        ? []
        : [
            {
              id: row.id,
              order: row.paycometOrder,
              purpose: row.purpose,
              status: row.status,
              amountCents: row.amountCents,
              appliedCents: row.appliedCents,
              excessCents: row.excessCents,
              excessRefunded: row.excessRefundedAt !== null,
              serviceReference: row.serviceRequestId === null ? null : serviceReference(row.serviceRequestId),
              invoice: row.invoices[0] ? { id: row.invoices[0].id, number: row.invoices[0].invoiceNumber, rectified: row.invoices[0].rectifications.length > 0 || outside.has(row.id) } : null,
              invoiceOutside: outside.has(row.id),
              at: (row.chargebackAt ?? row.completedAt ?? row.createdAt).toISOString()
            }
          ]
    ),
    inProgress: pending ? { order: pending.paycometOrder, amountCents: pending.amountCents } : null,
    supportBlocked,
    supportMinCents: KORUM_SUPPORT_MIN_CENTS,
    supportMaxCents: KORUM_SUPPORT_MAX_CENTS,
    empty: services.length === 0 && payments.length === 0
  };
}
