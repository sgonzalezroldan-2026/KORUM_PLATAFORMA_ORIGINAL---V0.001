import { OPEN_EXIT_STATUSES } from '@/core/entity/standing-rules';
import { SIGNER_ROLES } from '@/core/security/double-check-evaluation';
import type { KorumPrismaClient } from '@/lib/prisma';
import type { Prisma } from '@/generated/prisma/client';
import { READINESS_INITIATIVE_SELECT } from '@/services/payouts/payout-readiness';
import { hasDebtSuspension } from './entity-standing';
import { authorizeTenant, type SessionActor } from './tenant-guard';
import { SETTLED_PAYOUT_STATUSES } from '@/core/payouts/payout-status';

/**
 * Lecturas de la pantalla de liquidaciones de una entidad (Sprint 4.4a). Autoriza primero (`DIRECTOR` o `COSIGNER` de **esa** entidad; el Super-Admin entra
 * con registro y en solo lectura) y elige cada campo: de una liquidación antigua a un proveedor, su nombre y los 4 últimos dígitos del IBAN, nunca el IBAN ni
 * el CIF (van cifrados y no salen de aquí). Del justificante, su tipo y tamaño para enlazarlo. De una campaña al 0 %, su destino declarado (Sprint 5.19).
 */

export const PAYOUT_HISTORY_SHOWN = 20;

const INVOICE_VIEW = { select: { id: true, mimeType: true, sizeBytes: true, sha256: true, organizationId: true, purpose: true, deletedAt: true } } as const;

const PAYOUT_VIEW = {
  id: true,
  organizationId: true,
  status: true,
  destinationType: true,
  beneficiaryName: true,
  beneficiaryDigest: true,
  beneficiaryIbanLast4: true,
  beneficiaryIbanBank: true,
  requestedById: true,
  purposeConfirmedAt: true,
  voidedByReopenAt: true,
  autoDeliveredAt: true,
  closedByChargeAt: true,
  closedByDebtAt: true,
  debtCollectedCents: true,
  providerInvoiceFileId: true,
  providerInvoiceFile: INVOICE_VIEW,
  netPaidCents: true,
  korumFeeSettledCents: true,
  createdAt: true,
  updatedAt: true,
  approvedAt: true,
  executedAt: true
} as const;

const DEBT_PAYMENT_ROW = {
  id: true, purpose: true, paycometOrder: true, status: true, paymentMethod: true, amountCents: true, appliedCents: true, excessCents: true, excessRefundedAt: true, completedAt: true, chargebackAt: true, createdAt: true,
  // Lo que volvió a deberse con su contracargo (Sprint 5.20c3c): con la deuda ya revisada a favor de la entidad, baja lo que KORUM le transfiere y no revive.
  movements: { where: { kind: 'PANEL_PAYMENT_REVERSED' }, select: { amountCents: true } }
} satisfies Prisma.EntityDebtPaymentSelect;

export async function loadCampaignPayoutRows(db: KorumPrismaClient, actor: SessionActor, organizationId: string) {
  await authorizeTenant(db, actor, organizationId, { roles: SIGNER_ROLES, action: 'payout.read', targetType: 'Organization' });
  const [organization, ready, history, charges, chargeTotals, debts, closedBreaches, debtPayments, fundPending, debtSuspended, leaving] = await Promise.all([
    db.organization.findUniqueOrThrow({
      where: { id: organizationId },
      select: {
        legalName: true,
        kybStatus: true,
        archivedAt: true,
        paycometSplitId: true,
        signatureMode: true,
        generalEmail: true,
        debtFullDeductionAt: true,
        debtTermDays: true,
        debtFullCollectionDays: true,
        debtSmallCents: true,
        debtInTermBps: true,
        debtOverdueBps: true
      }
    }),
    db.initiative.findMany({
      where: { organizationId, status: 'GOAL_REACHED' },
      orderBy: [{ firstPayinAt: 'asc' }, { id: 'asc' }],
      select: { ...READINESS_INITIATIVE_SELECT, exemptPayeeName: true, payout: { select: { ...PAYOUT_VIEW, signatures: true } } }
    }),
    db.escrowPayout.findMany({
      // Las aprobadas: una que espera firmas está arriba, y una anulada (su campaña se devolvió o se canceló, Sprint 5.20c3c) no movió nada.
      where: { organizationId, status: { in: [...SETTLED_PAYOUT_STATUSES] } },
      orderBy: { id: 'desc' },
      take: PAYOUT_HISTORY_SHOWN,
      select: {
        ...PAYOUT_VIEW,
        initiative: { select: { id: true, title: true, walletEscrowId: true, status: true, beforeFileId: true, afterFileId: true } },
        splits: { where: { status: { not: 'CANCELLED' } }, select: { amountCents: true, status: true, errorMessage: true } },
        // La factura de KORUM por lo retenido (Sprint 5.20b, decisión 50) y sus rectificativas: la entidad la descarga desde aquí.
        invoices: { where: { invoiceType: 'F1' }, select: { id: true, invoiceNumber: true }, take: 1 }
      }
    }),
    // Lo que la entidad paga por las devoluciones que provocó (Sprint 5.20b2): cada cargo con lo descontado, lo que queda como deuda y su factura.
    db.entityRefundCharge.findMany({
      where: { organizationId, totalCents: { gt: 0 } },
      orderBy: { id: 'desc' },
      take: PAYOUT_HISTORY_SHOWN,
      select: {
        id: true,
        createdAt: true,
        refunds: true,
        totalCents: true,
        deductedCents: true,
        debtCents: true,
        payoutId: true,
        initiative: { select: { id: true, title: true, walletEscrowId: true } },
        invoices: { where: { invoiceType: 'F1' }, select: { id: true, invoiceNumber: true }, take: 1 }
      }
    }),
    // De todos sus cargos, no solo de los que caben en la lista: cuántos hay y lo que queda como deuda (hasta el Sprint 5.20c, solo se ve aquí).
    db.entityRefundCharge.aggregate({ where: { organizationId, totalCents: { gt: 0 } }, _count: { _all: true } }),
    // Lo que la entidad debe hoy a KORUM (Sprint 5.20c): cada deuda sin saldar, de la más antigua a la más nueva, con su origen y su plazo.
    db.entityDebt.findMany({
      where: { organizationId, settledAt: null },
      orderBy: [{ noticeAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        origin: true,
        entityRefundChargeId: true,
        chargebackCaseId: true,
        originalCents: true,
        outstandingCents: true,
        noticeAt: true,
        originalDueAt: true,
        originalFullCollectionAt: true,
        dueAt: true,
        publishBlockLiftedAt: true,
        initiative: { select: { id: true, title: true, walletEscrowId: true } },
        // La factura del cargo, para decir antes de pagar que el IVA ya va en ella (Sprint 5.20c2, decisión 188).
        entityRefundCharge: { select: { invoices: { where: { invoiceType: 'F1' }, select: { id: true, invoiceNumber: true }, take: 1 } } },
        // Una deuda por incumplimiento (Sprint 5.20c3): su tipo, su motivo, la explicación de KORUM y, si es una comisión, su factura.
        breachKind: true,
        breachReason: true,
        breachExplanation: true,
        // Lo reclamado tras un contracargo perdido lleva desde el Sprint 5.20c3d la comisión de PAYCOMET con su IVA y su factura (decisión 225).
        chargebackCase: { select: { claimFeeCents: true } },
        invoices: { where: { invoiceType: 'F1' }, select: { id: true, invoiceNumber: true }, take: 1 }
      }
    }),
    // Las deudas por incumplimiento ya cerradas (pagadas, cobradas en una liquidación o que KORUM dejó de reclamar), de la más nueva a la más antigua: la entidad
    // sigue teniendo a mano su factura (con sus rectificativas dentro del mismo PDF) o su justificante (Sprint 5.20c3, revisión extra).
    db.entityDebt.findMany({
      where: { organizationId, origin: 'BREACH', settledAt: { not: null } },
      orderBy: [{ settledAt: 'desc' }, { id: 'desc' }],
      take: PAYOUT_HISTORY_SHOWN,
      select: {
        id: true,
        breachKind: true,
        originalCents: true,
        settledAt: true,
        initiative: { select: { title: true, walletEscrowId: true } },
        invoices: { where: { invoiceType: 'F1' }, select: { id: true, invoiceNumber: true }, take: 1 }
      }
    }),
    // Los últimos pagos de deuda desde el panel (Sprint 5.20c2): los cobrados o devueltos por el banco, con su justificante, y el que está en curso. Con los pagos
    // a KORUM que no son deuda (Sprint 5.20c4): su historial va en su propia sección y no ocupa este tope, pero el último empezado, de cualquier propósito, se
    // lee aparte porque uno en curso también impide empezar otro.
    Promise.all([
      db.entityDebtPayment.findMany({ where: { organizationId, purpose: 'DEBT', status: { in: ['PENDING', 'COMPLETED', 'CHARGEBACK'] } }, orderBy: { id: 'desc' }, take: PAYOUT_HISTORY_SHOWN, select: DEBT_PAYMENT_ROW }),
      db.entityDebtPayment.findFirst({ where: { organizationId, status: 'PENDING' }, orderBy: { id: 'desc' }, select: DEBT_PAYMENT_ROW })
    ]).then(([history, latestPending]) => (latestPending && !history.some((row) => row.id === latestPending.id) ? [latestPending, ...history] : history)),
    // Una liquidación del Fondo pedida también descuenta la deuda (Sprint 5.20c2b): mientras espera firmas, «Descontad toda la deuda» no se cambia.
    db.activityFundPayout.count({ where: { organizationId, status: 'PENDING_DOUBLE_CHECK' } }),
    // Suspendida por una deuda vencida, cada liquidación descuenta primero toda la deuda que quepa (decisión 207).
    hasDebtSuspension(db, organizationId),
    // Con la baja pedida o el cierre anunciado, también (Sprint 5.20c3b, decisión 215).
    db.organizationExit.count({ where: { organizationId, status: { in: [...OPEN_EXIT_STATUSES] } } })
  ]);
  return { organization, ready, history, charges, chargeTotals: { count: chargeTotals._count._all }, debts, closedBreaches, debtPayments, fundPayoutPending: fundPending > 0, debtSuspended, leaving: leaving > 0 };
}

/** Enlace de firma vigente de esta persona para la liquidación (para decirle que ya lo tiene en su email y hasta cuándo vale). */
export async function openPayoutChallengeOf(db: KorumPrismaClient, organizationId: string, payoutId: number, userId: string, now: Date) {
  return db.doubleCheckChallenge.findFirst({
    where: { organizationId, targetType: 'ESCROW_PAYOUT', payoutId, signerUserId: userId, consumedAt: null, revokedAt: null, expiresAt: { gt: now } },
    orderBy: { createdAt: 'desc' },
    select: { expiresAt: true }
  });
}

/** Justificante de una liquidación de esta entidad (factura, proforma, albarán…), para abrirlo por URL firmada (la llamada ya comprobó el cargo). `null` si no es suya, igual que si no existiera. */
export async function findPayoutInvoice(db: KorumPrismaClient, organizationId: string, fileId: string) {
  const file = await db.fileAsset.findUnique({ where: { id: fileId }, select: { id: true, bucket: true, objectKey: true, organizationId: true, purpose: true, deletedAt: true } });
  if (!file || file.purpose !== 'PROVIDER_INVOICE' || file.deletedAt !== null) return { file: null, ownerOrganizationId: null };
  return { file: file.organizationId === organizationId ? file : null, ownerOrganizationId: file.organizationId };
}
