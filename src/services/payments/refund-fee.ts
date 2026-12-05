import { postJournal } from '@/core/finance/ledger.service';
import { refundFeeKey, refundFeeLines } from '@/core/finance/refund-costs';
import type { RefundCause } from '@/generated/prisma/enums';
import type { Db } from '@/lib/db';

/**
 * Coste de PAYCOMET por cada devolución (Sprint 5.20a3, decisión 175) y motivo de las devoluciones que lanza la tarea `MASS_REFUND` (decisión 177).
 *
 * El coste se asienta **al confirmarse** la devolución, en la misma transacción que su asiento de ejecución y una sola vez por devolución (su clave): la entera
 * (`settleRefundInTx`) y la parcial (`settlePartialRefundInTx`). Nunca cuando el banco hace la devolución por un contracargo: ahí PAYCOMET cobra la tasa por
 * contracargo, que ya se asienta aparte. Con el importe que vale para la entidad en el momento de confirmarse (el suyo o el del motor de reglas, decisión 187);
 * a 0 € no se asienta nada.
 */

/** El coste por devolución del motor de reglas (el general). */
export async function loadGlobalRefundFee(db: Db): Promise<number> {
  return (await db.globalConfig.findUnique({ where: { id: 'GLOBAL' }, select: { refundFeeCents: true } }))?.refundFeeCents ?? 0;
}

/**
 * El coste por devolución que vale para la entidad: el suyo, si el Super-Admin le ha puesto uno en su ficha 360º (Sprint 5.20c2b, decisión 187), o el general.
 * Vale en todo lo suyo: el que se asienta al confirmarse cada devolución, el del cargo por las devoluciones que provoca y el del aviso de lo que costaría.
 */
export async function loadRefundFee(db: Db, organizationId: string): Promise<number> {
  const own = (await db.organization.findUnique({ where: { id: organizationId }, select: { refundFeeCents: true } }))?.refundFeeCents ?? null;
  return own ?? loadGlobalRefundFee(db);
}

export async function postRefundFeeInTx(
  tx: Db,
  refund: { contributionId: number; organizationId: string; initiativeId: number; order: string | null; partial: boolean; occurredAt: Date }
): Promise<number> {
  const feeCents = await loadRefundFee(tx, refund.organizationId);
  if (feeCents <= 0) return 0;
  await postJournal(tx, {
    idempotencyKey: refundFeeKey(refund.contributionId, refund.partial),
    kind: 'REFUND_FEE',
    description: `Coste de PAYCOMET por la devolución de ${refund.order ?? refund.contributionId}`,
    organizationId: refund.organizationId,
    initiativeId: refund.initiativeId,
    contributionId: refund.contributionId,
    paycometReference: refund.order,
    occurredAt: refund.occurredAt,
    createdById: 'system',
    lines: refundFeeLines(refund.organizationId, feeCents)
  });
  return feeCents;
}

/**
 * Por qué se devuelve lo de una venta de vales cancelada antes de liquidarla: la entidad la canceló, o KORUM al devolver el dinero de una suspensión (el motivo
 * queda en la auditoría de la cancelación, `voucher.sale_cancelled`; las anteriores al Sprint 5.20a3 no lo guardan y son de la entidad).
 */
export async function voucherSaleCancelCause(tx: Db, initiativeId: number): Promise<'VOUCHER_SALE_CANCELLED' | 'KORUM_SUSPENSION'> {
  const cancel = await tx.auditLog.findFirst({
    where: { action: 'voucher.sale_cancelled', targetType: 'Initiative', targetId: String(initiativeId) },
    orderBy: { id: 'desc' },
    select: { metadataJson: true }
  });
  return (cancel?.metadataJson as { reason?: unknown } | null)?.reason === 'SUSPENSION_REFUND' ? 'KORUM_SUSPENSION' : 'VOUCHER_SALE_CANCELLED';
}

/**
 * Por qué devuelve `MASS_REFUND` un cobro de una iniciativa en devolución o cancelada: lo dice el último cambio de estado de la iniciativa (su motivo, en la auditoría).
 * KORUM, si la devolvió por una suspensión; si no, la entidad canceló su evento o su venta de vales, o la campaña con presupuesto no se consiguió.
 */
export async function closedInitiativeRefundCause(tx: Db, initiative: { id: number; format: string; ticketSubtype: string | null }): Promise<RefundCause> {
  const change = await tx.auditLog.findFirst({
    where: { action: 'initiative.status_changed', targetType: 'Initiative', targetId: String(initiative.id) },
    orderBy: { id: 'desc' },
    select: { metadataJson: true }
  });
  const reason = (change?.metadataJson as { reason?: unknown } | null)?.reason;
  if (reason === 'SUSPENSION_REFUND') return 'KORUM_SUSPENSION';
  if (initiative.format === 'TICKETING') return initiative.ticketSubtype === 'VOUCHER' ? 'VOUCHER_SALE_CANCELLED' : 'EVENT_CANCELLED';
  return 'CAMPAIGN_FAILED';
}
