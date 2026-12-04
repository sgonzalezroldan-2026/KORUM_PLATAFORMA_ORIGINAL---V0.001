import { notifySigners } from '@/core/jobs/notify';
import { countCampaignForMedal } from '@/core/medals/medal-count';
import type { Db } from '@/lib/db';
import { queuePhotosBroadcastIfReady } from '@/services/notifications/supporter-broadcast';
import { recordStatusChange } from '@/services/audit/status-change-audit';

/**
 * Cierre de una iniciativa al terminar de enviarse su liquidación (PRD §4.1, `GOAL_REACHED ──doble firma + split transfer──► CLOSED`, Sprint 4.4a), en la
 * transacción que marca la liquidación como hecha. Aviso `payout.executed` a quienes firman (con el paso siguiente: las fotos del Después) y, si las dos
 * fotos ya estaban, el aviso con el Antes y el Después a quienes donaron. Solo cierra una iniciativa en `GOAL_REACHED`: repetirlo no hace nada.
 * Una campaña con presupuesto cuenta aquí para la medalla de su entidad, que puede subir de nivel con su beca (Sprint 5.18a, decisión 132).
 *
 * Una **entrega automática** (Sprint 5.19a2, decisión 148) cierra igual: medalla y fotos. Su aviso a quienes firman y al email general ya salió al aprobarla
 * (`payout.autoDelivered`, con el paso siguiente), así que aquí no se repite el de «liquidación hecha», que habla de unas firmas que no hubo. Tampoco en una
 * venta cerrada por el cargo ni en una liquidación que la deuda de la entidad se lleva entera (Sprint 5.20c): su aviso (`debt.collected`) ya salió al aprobarla.
 */
export async function closeInitiativeAfterPayout(
  tx: Db,
  payout: { payoutId: number; initiativeId: number; organizationId: string; netPaidCents: number; destinationType: 'ORGANIZATION' | 'PROVIDER'; automatic?: boolean; closedByCharge?: boolean; closedByDebt?: boolean },
  now: Date
): Promise<boolean> {
  const { count } = await tx.initiative.updateMany({ where: { id: payout.initiativeId, status: 'GOAL_REACHED' }, data: { status: 'CLOSED', closedAt: now, stepIndex: 6 } });
  if (count === 0) return false;
  await recordStatusChange(tx, { initiativeId: payout.initiativeId, organizationId: payout.organizationId, from: 'GOAL_REACHED', to: 'CLOSED', reason: payout.closedByCharge ? 'CLOSED_BY_CHARGE' : payout.closedByDebt ? 'CLOSED_BY_DEBT' : 'PAYOUT_SENT' });
  await tx.auditLog.create({
    data: { actorType: 'SYSTEM', organizationId: payout.organizationId, action: 'initiative.closed', targetType: 'Initiative', targetId: String(payout.initiativeId), metadataJson: { payoutId: payout.payoutId, netPaidCents: payout.netPaidCents, ...(payout.automatic ? { automatic: true } : {}) } }
  });
  if (!payout.automatic) {
    await notifySigners(tx, payout.organizationId, 'payout.executed', `payout:${payout.payoutId}`, {
      initiativeId: payout.initiativeId,
      payoutId: payout.payoutId,
      amountCents: payout.netPaidCents,
      destinationType: payout.destinationType
    });
  }
  await countCampaignForMedal(tx, { id: payout.initiativeId, organizationId: payout.organizationId }, now);
  await queuePhotosBroadcastIfReady(tx, payout.initiativeId, now);
  return true;
}
