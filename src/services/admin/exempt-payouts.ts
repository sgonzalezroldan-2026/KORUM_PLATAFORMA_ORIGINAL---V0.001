import { debtReference } from '@/core/finance/entity-debt-rules';
import type { EntityBreachKind, ExemptPurposeType, MemberRole, PayoutStatus } from '@/generated/prisma/enums';
import type { Db } from '@/lib/db';

/**
 * Liquidaciones de las campañas al 0 % (Sprint 5.20c3, N32; decisiones 143, 149 y 196): lo que la consola necesita para comprobar que el dinero fue a lo declarado.
 * Por cada liquidación aprobada (o ya enviada) de una campaña que declaró su destino, las más recientes primero: el destino declarado, a quién se pagaría y la
 * fecha de la actividad; quién confirmó con su casilla que el dinero va a ese destino (por su puesto, nunca por su nombre) y cuándo, o si salió como entrega
 * automática (sin esa casilla, decisión 148); el justificante de la liquidación y el de la revisión, si los hay; y las deudas por incumplimiento que ya tiene.
 * Si algo no cuadra, el Super-Admin pone la deuda desde la ficha 360º de la entidad (`#deuda-manual`). Quien llama ya pasó `authorizeConsoleSession`.
 */

export const EXEMPT_PAYOUTS_LIMIT = 50;
const SETTLED_STATUSES: readonly PayoutStatus[] = ['APPROVED', 'PROCESSING', 'EXECUTED', 'FAILED'];

export type ExemptPayoutConfirmation = { kind: 'CONFIRMED'; at: string; role: MemberRole | null } | { kind: 'AUTOMATIC'; at: string } | { kind: 'NONE' };

export interface ExemptPayoutBreachDebt {
  reference: string;
  kind: EntityBreachKind;
  originalCents: number;
  outstandingCents: number;
}

export interface ExemptPayoutRow {
  payoutId: number;
  initiativeId: number;
  walletEscrowId: string;
  title: string;
  organizationId: string;
  organizationName: string;
  organizationSlug: string;
  purposeType: ExemptPurposeType;
  payeeName: string | null;
  activityOn: string | null;
  /** Revisada y aprobada por KORUM (sello «Causa solidaria revisada por KORUM»). */
  sealed: boolean;
  /**
   * La campaña ya está cerrada: su liquidación se envió y admite la deuda por «dinero en otro destino» (`EXEMPT_PURPOSE_MISUSE`). Mientras se envía, la consola
   * lo dice en lugar del enlace.
   */
  closed: boolean;
  raisedCents: number;
  netPaidCents: number;
  status: PayoutStatus;
  approvedAt: string | null;
  confirmation: ExemptPayoutConfirmation;
  /** Justificante opcional de la liquidación (factura, proforma, albarán…). */
  payoutEvidenceFileId: string | null;
  /** Justificante opcional que trajo al enviarse a revisión. */
  reviewEvidenceFileId: string | null;
  breachDebts: ExemptPayoutBreachDebt[];
}

export async function loadExemptPayouts(db: Db): Promise<ExemptPayoutRow[]> {
  const payouts = await db.escrowPayout.findMany({
    where: { status: { in: [...SETTLED_STATUSES] }, initiative: { exemptPurposeType: { not: null } } },
    orderBy: [{ approvedAt: 'desc' }, { id: 'desc' }],
    take: EXEMPT_PAYOUTS_LIMIT,
    select: {
      id: true,
      status: true,
      approvedAt: true,
      netPaidCents: true,
      requestedById: true,
      purposeConfirmedAt: true,
      autoDeliveredAt: true,
      providerInvoiceFileId: true,
      initiativeId: true,
      initiative: {
        select: {
          title: true,
          walletEscrowId: true,
          status: true,
          raisedCents: true,
          exemptPurposeType: true,
          exemptPayeeName: true,
          exemptActivityOn: true,
          exemptEvidenceFileId: true,
          exemptApprovedAt: true,
          organization: { select: { id: true, name: true, slug: true } }
        }
      }
    }
  });
  if (payouts.length === 0) return [];
  const payoutIds = payouts.map((payout) => payout.id);
  const initiativeIds = payouts.map((payout) => payout.initiativeId);
  // Una detrás de otra: `db` puede ser una transacción.
  const signatures = await db.doubleCheckSignature.findMany({ where: { targetType: 'ESCROW_PAYOUT', payoutId: { in: payoutIds } }, select: { payoutId: true, signerUserId: true, signerRole: true } });
  const debts = await db.entityDebt.findMany({
    where: { origin: 'BREACH', initiativeId: { in: initiativeIds } },
    orderBy: { id: 'asc' },
    select: { id: true, initiativeId: true, breachKind: true, originalCents: true, outstandingCents: true }
  });
  const debtsOf = new Map<number, ExemptPayoutBreachDebt[]>();
  for (const debt of debts) {
    if (debt.breachKind === null) continue;
    const list = debtsOf.get(debt.initiativeId) ?? [];
    list.push({ reference: debtReference(debt.id), kind: debt.breachKind, originalCents: debt.originalCents, outstandingCents: debt.outstandingCents });
    debtsOf.set(debt.initiativeId, list);
  }
  return payouts.flatMap((payout): ExemptPayoutRow[] => {
    const initiative = payout.initiative;
    if (initiative.exemptPurposeType === null) return [];
    // El puesto de quien la pidió, por su firma en esta liquidación (con firma única, la de Dirección); sin firma, solo la fecha.
    const requesterRole = payout.requestedById === null ? null : (signatures.find((signature) => signature.payoutId === payout.id && signature.signerUserId === payout.requestedById)?.signerRole ?? null);
    const confirmation: ExemptPayoutConfirmation =
      payout.autoDeliveredAt !== null
        ? { kind: 'AUTOMATIC', at: payout.autoDeliveredAt.toISOString() }
        : payout.purposeConfirmedAt !== null
          ? { kind: 'CONFIRMED', at: payout.purposeConfirmedAt.toISOString(), role: requesterRole }
          : { kind: 'NONE' };
    return [
      {
        payoutId: payout.id,
        initiativeId: payout.initiativeId,
        walletEscrowId: initiative.walletEscrowId,
        title: initiative.title,
        organizationId: initiative.organization.id,
        organizationName: initiative.organization.name,
        organizationSlug: initiative.organization.slug,
        purposeType: initiative.exemptPurposeType,
        payeeName: initiative.exemptPayeeName,
        activityOn: initiative.exemptActivityOn,
        sealed: initiative.exemptApprovedAt !== null,
        closed: initiative.status === 'CLOSED',
        raisedCents: initiative.raisedCents,
        netPaidCents: payout.netPaidCents,
        status: payout.status,
        approvedAt: payout.approvedAt?.toISOString() ?? null,
        confirmation,
        payoutEvidenceFileId: payout.providerInvoiceFileId,
        reviewEvidenceFileId: initiative.exemptEvidenceFileId,
        breachDebts: debtsOf.get(payout.initiativeId) ?? []
      }
    ];
  });
}
