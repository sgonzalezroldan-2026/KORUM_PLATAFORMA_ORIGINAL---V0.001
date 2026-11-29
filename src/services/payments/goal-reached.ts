import { notifySigners } from '@/core/jobs/notify';
import type { Db } from '@/lib/db';
import { queueSupporterBroadcast } from '@/services/notifications/supporter-broadcast';
import { recordStatusChange } from '@/services/audit/status-change-audit';

/**
 * Una iniciativa llega a su meta, en la transacción del cobro (o del patrocinio, la reasignación o el Auto-Impulso) que la completa. Quien llama ya ha comprobado
 * que está en `FUNDRAISING` con la fila bloqueada.
 *
 * - **Evento con entradas agotado:** pasa a liquidable (`FUNDRAISING → GOAL_REACHED`), como siempre.
 * - **Campaña con presupuesto (Sprint 5.17b, decisión 68):** **sigue recaudando hasta su fecha**. Solo se anota la primera vez que llegó (`goalReachedAt`) y se avisa
 *   una vez: a quienes firman, que siguen abiertos y pueden cerrarla antes para liquidar ya; y a quienes donaron, «¡Lo hemos conseguido!» (decisión 131), por lotes
 *   con la tarea `SUPPORTER_BROADCAST`. Si un contracargo la baja de la meta y otra aportación la vuelve a completar, no se repite nada.
 */
export async function markGoalReached(tx: Db, organizationId: string, initiativeId: number, now: Date, options: { triggeredByUserId?: string } = {}): Promise<void> {
  const { format, closesAt } = await tx.initiative.findUniqueOrThrow({ where: { id: initiativeId }, select: { format: true, closesAt: true } });
  if (format === 'BUDGET') {
    const { count } = await tx.initiative.updateMany({ where: { id: initiativeId, organizationId, status: 'FUNDRAISING', goalReachedAt: null }, data: { goalReachedAt: now } });
    if (count !== 1) return;
    await tx.auditLog.create({
      data: { actorType: 'SYSTEM', organizationId, action: 'initiative.goal_surpassed', targetType: 'Initiative', targetId: String(initiativeId), metadataJson: { initiativeId, ...(options.triggeredByUserId ? { triggeredByUserId: options.triggeredByUserId } : {}) } }
    });
    await notifySigners(tx, organizationId, 'initiative.goalReached', `${initiativeId}:open`, { initiativeId, stillOpen: true, closesAt: closesAt.toISOString() });
    await queueSupporterBroadcast(tx, initiativeId, 'initiative.goalReachedSupporter', now);
    return;
  }
  // Solo desde `FUNDRAISING`: así el rastro nunca anota una transición que no ocurrió, y si la iniciativa no estaba recaudando no se cambia nada ni se avisa.
  const { count } = await tx.initiative.updateMany({ where: { id: initiativeId, organizationId, status: 'FUNDRAISING' }, data: { status: 'GOAL_REACHED', stepIndex: 5 } });
  if (count !== 1) return;
  await recordStatusChange(tx, { initiativeId, organizationId, from: 'FUNDRAISING', to: 'GOAL_REACHED', reason: 'GOAL_REACHED', triggeredByUserId: options.triggeredByUserId });
  await notifySigners(tx, organizationId, 'initiative.goalReached', String(initiativeId), { initiativeId });
  await queueSupporterBroadcast(tx, initiativeId, 'initiative.goalReachedSupporter', now);
}

/**
 * Cierra una campaña con presupuesto que ya cumplió su meta (Sprint 5.17b): al llegar su fecha (`CAMPAIGN_EXPIRY`) o porque la entidad la cierra antes con una
 * firma (decisión 68). Pasa a liquidable (`FUNDRAISING → GOAL_REACHED`) y se avisa a quienes firman de que ya pueden liquidar. Quienes donaron ya recibieron su
 * aviso al llegar a la meta. Devuelve `false` si la campaña ya no estaba recaudando con la meta cumplida (otra petición se adelantó): no cambia nada.
 */
export async function closeReachedCampaign(
  tx: Db,
  initiative: { id: number; organizationId: string },
  now: Date,
  closedBy: { kind: 'DEADLINE' } | { kind: 'ENTITY'; userId: string }
): Promise<boolean> {
  const early = closedBy.kind === 'ENTITY';
  const { count } = await tx.initiative.updateMany({
    where: { id: initiative.id, organizationId: initiative.organizationId, status: 'FUNDRAISING', format: 'BUDGET', raisedCents: { gte: tx.initiative.fields.goalCents }, goalCents: { gt: 0 } },
    data: { status: 'GOAL_REACHED', stepIndex: 5, closedEarlyAt: early ? now : undefined, closedEarlyById: early ? closedBy.userId : undefined }
  });
  if (count !== 1) return false;
  // Si nunca se anotó que llegó a la meta (una campaña de antes de este sprint reabierta por un contracargo), se anota ahora y quienes donaron reciben su aviso.
  const unannounced = await tx.initiative.updateMany({ where: { id: initiative.id, goalReachedAt: null }, data: { goalReachedAt: now } });
  if (unannounced.count === 1) await queueSupporterBroadcast(tx, initiative.id, 'initiative.goalReachedSupporter', now);
  await recordStatusChange(tx, {
    initiativeId: initiative.id,
    organizationId: initiative.organizationId,
    from: 'FUNDRAISING',
    to: 'GOAL_REACHED',
    reason: early ? 'CLOSED_EARLY_BY_ENTITY' : 'DEADLINE_WITH_GOAL',
    ...(early ? { actorUserId: closedBy.userId } : {})
  });
  await notifySigners(tx, initiative.organizationId, 'initiative.goalReached', String(initiative.id), { initiativeId: initiative.id, closedEarly: early });
  return true;
}
