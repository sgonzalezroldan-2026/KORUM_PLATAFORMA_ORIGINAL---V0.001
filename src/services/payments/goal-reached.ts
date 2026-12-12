import { notifySigners } from '@/core/jobs/notify';
import { deadlineConsolidation } from '@/core/tax/donation-consolidation';
import { consolidateCampaignDonations } from '@/services/tax/donation-consolidation.service';
import type { Db } from '@/lib/db';
import { queueSupporterBroadcast } from '@/services/notifications/supporter-broadcast';
import { recordStatusChange } from '@/services/audit/status-change-audit';

/**
 * Una iniciativa llega a su meta, en la transacción del cobro (o del patrocinio o la reasignación) que la completa. Quien llama ya ha comprobado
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
  closedBy: { kind: 'DEADLINE' } | { kind: 'ENTITY'; userId: string },
  hmacSecret?: () => string
): Promise<boolean> {
  const early = closedBy.kind === 'ENTITY';
  const { count } = await tx.initiative.updateMany({
    where: { id: initiative.id, organizationId: initiative.organizationId, status: 'FUNDRAISING', format: 'BUDGET', raisedCents: { gte: tx.initiative.fields.goalCents }, goalCents: { gt: 0 } },
    data: { status: 'GOAL_REACHED', stepIndex: 5, closedEarlyAt: early ? now : undefined, closedEarlyById: early ? closedBy.userId : undefined }
  });
  if (count !== 1) return false;
  // Lo recaudado al cerrar, con la fila ya bloqueada por el cambio de estado: el aviso lo dice así aunque un contracargo la reabra antes de enviarse (N114).
  const { raisedCents } = await tx.initiative.findUniqueOrThrow({ where: { id: initiative.id }, select: { raisedCents: true } });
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
  // Se consigue aquí (decisión 28): en su fecha de cierre si cierra en su fecha, aunque la tarea la procese después; ahora, si la cierra la entidad.
  const { closesAt } = await tx.initiative.findUniqueOrThrow({ where: { id: initiative.id }, select: { closesAt: true } });
  await consolidateCampaignDonations(tx, initiative.id, early ? now : deadlineConsolidation(closesAt, now), hmacSecret ? { now, hmacSecret } : undefined);
  await notifySigners(tx, initiative.organizationId, 'initiative.goalReached', String(initiative.id), { initiativeId: initiative.id, closedEarly: early, raisedCents });
  return true;
}

/**
 * Cierra en su fecha, con la bonificación del Auto-Impulso, una campaña con presupuesto que no llegó a su meta (Sprint 5.21, decisión 239). La llama la tarea de
 * vencimiento con la fila bloqueada, cuando ya no entra ningún pago, el Auto-Impulso estaba armado y lo que falta cabe en su tope (`selfBoostAtClose`).
 *
 * La campaña pasa a conseguida (`FUNDRAISING → GOAL_REACHED`) con la bonificación de lo que falta exacto (`selfBoostCents`): no entra dinero en la hucha ni
 * suma a lo recaudado ni a las aportaciones (decisión 240); al liquidar, KORUM cobra esa cantidad de menos de su comisión y la entidad recibe lo mismo que si
 * las familias hubieran llegado. Se avisa como una sorpresa: a quienes firman, con la bonificación y cómo saldrá en la factura; a quienes donaron, «¡Lo hemos
 * conseguido!» con la frase de la decisión 236 (sin importe), salvo que ya lo recibieran (llegó a la meta antes y un contracargo la bajó). Devuelve `false` si
 * la campaña ya no estaba como se leyó (otra petición se adelantó): no cambia nada.
 */
export async function closeWithSelfBoost(
  tx: Db,
  initiative: { id: number; organizationId: string; raisedCents: number; goalCents: number },
  boost: { amountCents: number; capCents: number },
  now: Date,
  hmacSecret?: () => string
): Promise<boolean> {
  const { count } = await tx.initiative.updateMany({
    where: {
      id: initiative.id,
      organizationId: initiative.organizationId,
      status: 'FUNDRAISING',
      format: 'BUDGET',
      raisedCents: initiative.raisedCents,
      goalCents: initiative.goalCents,
      selfBoostCents: 0,
      selfBoostArmedAt: { not: null }
    },
    data: { status: 'GOAL_REACHED', stepIndex: 5, selfBoostCents: boost.amountCents, selfBoostAppliedAt: now }
  });
  if (count !== 1) return false;
  const unannounced = await tx.initiative.updateMany({ where: { id: initiative.id, goalReachedAt: null }, data: { goalReachedAt: now } });
  await recordStatusChange(tx, { initiativeId: initiative.id, organizationId: initiative.organizationId, from: 'FUNDRAISING', to: 'GOAL_REACHED', reason: 'DEADLINE_WITH_SELF_BOOST' });
  // Conseguida en su fecha de cierre (decisión 28), aunque la tarea la procese después.
  const { closesAt } = await tx.initiative.findUniqueOrThrow({ where: { id: initiative.id }, select: { closesAt: true } });
  await consolidateCampaignDonations(tx, initiative.id, deadlineConsolidation(closesAt, now), hmacSecret ? { now, hmacSecret } : undefined);
  await tx.auditLog.create({
    data: {
      actorType: 'SYSTEM',
      organizationId: initiative.organizationId,
      action: 'selfboost.applied',
      targetType: 'Initiative',
      targetId: String(initiative.id),
      metadataJson: { amountCents: boost.amountCents, capCents: boost.capCents, raisedCents: initiative.raisedCents, goalCents: initiative.goalCents }
    }
  });
  // Una clave por cierre: si un contracargo la reabre y el cierre siguiente la vuelve a aplicar por otro importe, quienes firman reciben ese aviso también.
  await notifySigners(tx, initiative.organizationId, 'initiative.goalReached', `${initiative.id}:boost:${now.toISOString()}`, { initiativeId: initiative.id, closedEarly: false, selfBoostCents: boost.amountCents, raisedCents: initiative.raisedCents });
  if (unannounced.count === 1) await queueSupporterBroadcast(tx, initiative.id, 'initiative.goalReachedSupporter', now);
  return true;
}
