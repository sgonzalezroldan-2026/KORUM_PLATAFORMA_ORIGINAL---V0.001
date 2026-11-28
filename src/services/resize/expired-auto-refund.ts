import { daysUntil } from '@/core/finance/fourteen-day-rule';
import { notifySigners } from '@/core/jobs/notify';
import { raiseAlert, resolveAlert, resolveAlertsNotIn } from '@/core/jobs/ops-alerts';
import { expiredRefundAt, expiredReminderDue, isAutoRefundDue } from '@/core/resize/expired-deadline';
import { resizeVoteBlockers } from '@/core/resize/resize-rules';
import { inTransaction, type Db } from '@/lib/db';
import { recordStatusChange } from '@/services/audit/status-change-audit';
import { queueSupporterBroadcast } from '@/services/notifications/supporter-broadcast';

/**
 * Devolución automática de una campaña vencida sin decisión (Sprint 5.17, decisión 29; reglas en `expired-deadline.ts`).
 *
 * - Al vencer, la tarea `CAMPAIGN_EXPIRY` guarda la fecha (`expiredRefundAt`) y avisa a quienes firman y a quienes donaron con ella. Si no se puede votar, la
 *   devolución empieza ya (decisión 125).
 * - Cada ejecución recorre las campañas vencidas: si ha llegado la fecha, o ya no se puede votar, la campaña pasa a `REFUNDING` sin el Super-Admin. Es el mismo
 *   camino que cuando la entidad elige devolver: `MASS_REFUND` devuelve cada donación al medio de pago original, los comercios siguen la regla de la entidad y,
 *   al terminar, los cupos vuelven. Si aún no ha llegado, envía el aviso de 7, 3 o 1 días que toque.
 * - Una suspensión no lo para (decisión 126): devolver es siempre lo seguro para quien aportó.
 */

export type AutoRefundReason = 'AUTO_REFUND_NO_DECISION' | 'AUTO_REFUND_NO_VOTE';
const DAY_MS = 86_400_000;

interface ExpiredRow {
  id: number;
  organizationId: string;
  format: string;
  firstPayinAt: Date | null;
  raisedCents: number;
  goalCents: number;
  hasPoll: boolean;
}

/** ¿Se puede lanzar hoy la votación? Lo mismo que comprueba `launchResizeVote`: presupuesto, donaciones de familias, sin votación previa y con margen en la ventana. */
export async function canLaunchVote(tx: Db, initiative: ExpiredRow, now: Date): Promise<boolean> {
  if (initiative.raisedCents <= 0) return false;
  const donations = await tx.contribution.count({ where: { initiativeId: initiative.id, type: 'DONATION', status: 'COMPLETED' } });
  return resizeVoteBlockers({ format: initiative.format, firstPayinAt: initiative.firstPayinAt, donations, hasPoll: initiative.hasPoll }, now).length === 0;
}

/**
 * Pasa una campaña vencida y bloqueada a `REFUNDING` sin decisión de la entidad, con su rastro y el aviso a quienes donaron. `false` si ya no estaba vencida (la
 * entidad decidió a la vez): entonces no hace nada.
 */
export async function startAutoRefundInTx(tx: Db, initiative: Pick<ExpiredRow, 'id' | 'organizationId' | 'raisedCents' | 'goalCents'>, reason: AutoRefundReason, now: Date): Promise<boolean> {
  const { count } = await tx.initiative.updateMany({ where: { id: initiative.id, status: 'EXPIRED' }, data: { status: 'REFUNDING' } });
  if (count !== 1) return false;
  await recordStatusChange(tx, { initiativeId: initiative.id, organizationId: initiative.organizationId, from: 'EXPIRED', to: 'REFUNDING', reason });
  await tx.auditLog.create({
    data: { actorType: 'SYSTEM', organizationId: initiative.organizationId, action: 'initiative.auto_refunded', targetType: 'Initiative', targetId: String(initiative.id), metadataJson: { reason, raisedCents: initiative.raisedCents, goalCents: initiative.goalCents } }
  });
  await queueSupporterBroadcast(tx, initiative.id, 'initiative.refundingSupporter', now);
  return true;
}

type Outcome = 'REFUNDING' | 'REMINDED' | null;

async function settleExpired(db: Db, id: number, now: Date): Promise<Outcome> {
  return inTransaction(db, async (tx) => {
    // Bloquea la fila: la decisión de la entidad, un cobro tardío o un contracargo que lleguen a la vez esperan.
    await tx.initiative.updateMany({ where: { id }, data: { ticketsHeld: { increment: 0 } } });
    const row = await tx.initiative.findUniqueOrThrow({
      where: { id },
      select: { id: true, organizationId: true, status: true, format: true, closesAt: true, firstPayinAt: true, raisedCents: true, goalCents: true, walletEscrowId: true, expiredRefundAt: true, resizePoll: { select: { id: true } } }
    });
    if (row.status !== 'EXPIRED') return null;
    const initiative: ExpiredRow = { ...row, hasPoll: row.resizePoll !== null };
    const canVote = await canLaunchVote(tx, initiative, now);
    let refundAt = row.expiredRefundAt;
    if (refundAt === null) {
      // Vencida sin fecha (no debería quedar ninguna tras la migración): se le pone ahora, con las mismas reglas.
      refundAt = expiredRefundAt({ closesAt: row.closesAt, firstPayinAt: row.firstPayinAt, canVote, now });
      await tx.initiative.update({ where: { id }, data: { expiredRefundAt: refundAt } });
    }
    if (isAutoRefundDue(refundAt, now, canVote)) {
      const started = await startAutoRefundInTx(tx, initiative, canVote ? 'AUTO_REFUND_NO_DECISION' : 'AUTO_REFUND_NO_VOTE', now);
      if (!started) return null;
      await notifySigners(tx, row.organizationId, 'initiative.expiredDecided', `${id}:auto`, { initiativeId: id, decision: 'AUTO_REFUND', refundAt: refundAt.toISOString(), reason: canVote ? 'NO_DECISION' : 'NO_VOTE' });
      return 'REFUNDING';
    }
    // El día del vencimiento ya salió el aviso con las fechas: los recordatorios empiezan al día siguiente. Se mide desde que venció de verdad (el rastro
    // `initiative.expired`): una campaña reabierta por un contracargo vence días después de su fecha límite (auditoría financiera del 5.17, R1).
    const expiredAudit = await tx.auditLog.findFirst({ where: { action: 'initiative.expired', targetType: 'Initiative', targetId: String(id) }, orderBy: { occurredAt: 'desc' }, select: { occurredAt: true } });
    if (now.getTime() - (expiredAudit?.occurredAt ?? row.closesAt).getTime() < DAY_MS) return null;
    const stage = expiredReminderDue(refundAt, now);
    if (stage === null) return null;
    const sent = await notifySigners(tx, row.organizationId, 'expired.decisionReminder', `${id}:auto:${stage}`, {
      initiativeId: id,
      walletEscrowId: row.walletEscrowId,
      daysLeft: daysUntil(refundAt, now),
      refundAt: refundAt.toISOString()
    });
    return sent > 0 ? 'REMINDED' : null;
  });
}

/**
 * Una devolución automática que falló y después dejó de hacer falta (la entidad decidió, votó o el Super-Admin la devolvió por una suspensión) ya no está entre las
 * vencidas: su alerta `JOB_FAILED` se cierra aquí, sin el Super-Admin (auditoría financiera del 5.17, R2).
 */
async function resolveSettledFailures(db: Db, now: Date): Promise<void> {
  const open = await db.opsAlert.findMany({ where: { type: 'JOB_FAILED', status: 'OPEN', dedupeKey: { startsWith: 'EXPIRED_AUTO_REFUND:' } }, select: { dedupeKey: true } });
  for (const { dedupeKey } of open) {
    const id = Number(dedupeKey.slice('EXPIRED_AUTO_REFUND:'.length));
    if (!Number.isSafeInteger(id)) continue;
    const initiative = await db.initiative.findUnique({ where: { id }, select: { status: true } });
    if (initiative?.status !== 'EXPIRED') await resolveAlert(db, dedupeKey, now);
  }
}

export interface ExpiredDeadlinesResult {
  refunding: number[];
  reminded: number;
  examined: number;
  hasMore: boolean;
  failure: unknown;
}

/**
 * Recorre las campañas vencidas por identificador (una que falla no frena a las demás: se anota, se avisa con `JOB_FAILED` y la tarea falla al final). Hasta el
 * límite de tiempo; lo que quede lo recoge la siguiente ejecución.
 */
export async function runExpiredDeadlines(db: Db, now: Date, batchSize: number, deadline?: number): Promise<ExpiredDeadlinesResult> {
  const result: ExpiredDeadlinesResult = { refunding: [], reminded: 0, examined: 0, hasMore: false, failure: null };
  let cursor = 0;
  for (;;) {
    const page = await db.initiative.findMany({ where: { status: 'EXPIRED', id: { gt: cursor } }, orderBy: { id: 'asc' }, take: batchSize, select: { id: true, organizationId: true } });
    for (const { id, organizationId } of page) {
      const dedupeKey = `EXPIRED_AUTO_REFUND:${id}`;
      try {
        const outcome = await settleExpired(db, id, now);
        if (outcome === 'REFUNDING') result.refunding.push(id);
        else if (outcome === 'REMINDED') result.reminded += 1;
        // Lo que falló en otra ejecución ya se ha resuelto: su alerta se cierra sola.
        await resolveAlert(db, dedupeKey, now);
      } catch (error) {
        result.failure ??= error;
        await raiseAlert(db, { type: 'JOB_FAILED', severity: 'CRITICAL', dedupeKey, organizationId, targetType: 'Initiative', targetId: String(id), detail: { job: 'CAMPAIGN_EXPIRY', error: error instanceof Error ? error.message.slice(0, 300) : 'desconocido' } }, now);
      }
    }
    result.examined += page.length;
    const last = page[page.length - 1];
    if (!last || page.length < batchSize) break;
    if (deadline !== undefined && Date.now() > deadline) {
      result.hasMore = true;
      return result;
    }
    cursor = last.id;
  }
  // La alerta antigua de «campaña vencida sin decidir» (Sprint 5.5b) ya no se abre: la plataforma devuelve sola. Las que quedaran abiertas se cierran.
  await resolveAlertsNotIn(db, 'EXPIRED_DECISION_PENDING', [], now);
  await resolveSettledFailures(db, now);
  return result;
}
