import { selfBoostAtClose } from '@/core/finance/self-boost';
import { expiredRefundAt } from '@/core/resize/expired-deadline';
import { closeEventAtDate } from '@/core/ticketing/event-date-reached';
import { isGoalMet } from '@/core/ticketing/ticket-goal';
import { closeVoucherSaleAtDate } from '@/core/ticketing/voucher-sale-close';
import { raiseAlert } from '../ops-alerts';
import { inTransaction, type Db } from '@/lib/db';
import { reportError } from '@/lib/error-reporting';
import { advanceSupporterBroadcastNow, queueSupporterBroadcast, type SupporterTemplate } from '@/services/notifications/supporter-broadcast';
import { canLaunchVote, runExpiredDeadlines, startAutoRefundInTx } from '@/services/resize/expired-auto-refund';
import { closeDueResizePolls } from '@/services/resize/resize-close';
import { notifyIndexNow } from '@/services/seo/indexnow.service';
import type { JobHandler } from '../job-types';
import { notifySigners } from '../notify';
import { recordStatusChange } from '@/services/audit/status-change-audit';
import { closeReachedCampaign, closeWithSelfBoost } from '@/services/payments/goal-reached';
import { findBlockingSuspension } from '@/repositories/entity-standing';
import { publishDueExemptReviews, type DueReviewsResult } from '@/services/admin/exempt-review-admin.service';

/**
 * `CAMPAIGN_EXPIRY` (PRD §4.1): una iniciativa `FUNDRAISING` cuya fecha límite ha pasado sin llegar a la meta pasa a `EXPIRED`, una
 * sola vez, y se avisa a quienes firman. Desde ahí decide la entidad (votación de redimensionamiento o reembolso). Un evento ya celebrado que logró su meta
 * está en `GOAL_REACHED` y nunca entra aquí.
 *
 * Desde el Sprint 5.17 (decisión 29), si la entidad calla **la plataforma devuelve el 100 % sola**: al vencer se guarda la fecha de la devolución automática
 * (14 días naturales, o antes si deja de dar tiempo a votar) y se avisa con ella a quienes firman y a cada persona que donó; sin votación posible, se devuelve
 * ya (decisión 125). Después, cada ejecución devuelve las que llegan a su fecha y envía los avisos de 7, 3 y 1 días (`runExpiredDeadlines`).
 *
 * Desde el Sprint 5.21 (decisión 239), una campaña con presupuesto que llega a su fecha sin la meta y con el **Auto-Impulso armado** por el Super-Admin se cierra
 * conseguida si lo que falta cabe en su tope (decisión 81): la bonificación de KORUM sobre su comisión cubre lo que falta y se avisa como una sorpresa
 * (`closeWithSelfBoost`). Se mira aquí, cuando ya no entra ningún pago. Si las familias llegaron solas no se aplica nada; si lo que falta pasa del tope o la
 * campaña está suspendida, vence como siempre (y queda anotado para la consola). El Auto-Impulso ya no mete dinero en la hucha, así que no hay nada que devolver a KORUM.
 *
 * Desde el Sprint 4.4b cierra además las votaciones de redimensionamiento cuyos 7 días han pasado (`closeDueResizePolls`): corre antes que `MASS_REFUND`,
 * así que una votación sin proyecto empieza a devolverse el mismo día.
 *
 * Desde el Sprint 5.5b, al terminar avisa a IndexNow de las iniciativas públicas que han cambiado (vencidas hoy, conseguidas o cerradas desde el último aviso):
 * es el barrido diario de respaldo. Nunca hace fallar la tarea.
 *
 * Desde el Sprint 5.13 (decisión 30 del promotor) un **evento con entradas** que llega a su fecha sin agotar el aforo ya no vence: con algo vendido pasa a
 * liquidable por lo vendido (`GOAL_REACHED`) y sin nada se cierra sin dinero que mover (`CANCELLED`). Lo hace `closeEventAtDate`.
 *
 * Desde el Sprint 5.17b (decisión 68), una **campaña con presupuesto que superó su meta** sigue recaudando hasta su fecha: al llegar, pasa aquí a liquidable
 * (`GOAL_REACHED`) y se avisa a quienes firman (`closeReachedCampaign`).
 *
 * Desde el Sprint 5.14c, una **venta de vales** que llega a su cierre hace lo mismo con sus reglas (`closeVoucherSaleAtDate`): se liquida por lo vendido, también
 * agotada (no pasa a `GOAL_REACHED` al agotarse: sigue abierta a la aportación «sin producto» hasta el cierre), y sin nada se cierra sin dinero.
 *
 * Desde el Sprint 5.18a3 (decisión 138), antes que nada publica sola, sin sello, cada **campaña al 0 % cuya revisión lleva sus 5 días sin respuesta del
 * Super-Admin** (`publishDueExemptReviews`). Un fallo ahí no frena los vencimientos del día: la tarea falla al final.
 */
export const campaignExpiryHandler: JobHandler = async ({ db, now, batchSize, deadline, deps }) => {
  let expired = 0;
  let refundedAtExpiry = 0;
  let eventsSettle = 0;
  let eventsEmpty = 0;
  let reachedClosed = 0;
  let selfBoosted = 0;
  let examined = 0;
  let cursor = 0;
  // Una campaña que no se puede vencer (p. ej. un fallo de la base al cambiarla) no frena a las demás: se anota, se avisa y la tarea falla al final.
  let failure: unknown = null;
  const polls = await closeDueResizePolls(db, now, batchSize, deadline, deps.hmacSecret);
  const pollDetail = { pollsClosed: polls.closed, resized: polls.resized, pollsRefunding: polls.refunding, pollsFailed: polls.failed };
  let reviews: DueReviewsResult = { autoApproved: 0, published: 0, failed: 0, hasMore: false, failure: null };
  try {
    reviews = await publishDueExemptReviews(db, now, batchSize, deadline);
  } catch (error) {
    reviews = { ...reviews, failure: error };
  }
  const reviewFailure = reviews.failure;
  const reviewDetail = { exemptAutoApproved: reviews.autoApproved, exemptPublished: reviews.published, exemptPublishFailed: reviews.failed };
  // Avisos a quienes donaron que conviene repartir ya, sin esperar a la tarea de difusión (el de la fecha sale el mismo día del vencimiento).
  const broadcasts: Array<{ id: number; templateKey: SupporterTemplate }> = [];
  // Una votación que no terminó sus devoluciones (o más votaciones de las que caben) no retrasa el vencimiento de las campañas del día (reauditoría, L2).
  // Recorre las candidatas por identificador: las que no pueden caducar (p. ej. una que ya cumplió la meta) no se quedan al principio de la cola y no dejan sin atender a las demás.
  for (;;) {
    const page = await db.initiative.findMany({ where: { status: 'FUNDRAISING', closesAt: { lte: now }, id: { gt: cursor } }, orderBy: { id: 'asc' }, take: batchSize, select: { id: true } });
    for (const { id } of page) {
      try {
        const outcome = await expireIfDue(db, id, now, deps.hmacSecret);
        if (outcome === 'EXPIRED') {
          expired += 1;
          broadcasts.push({ id, templateKey: 'initiative.expiredSupporter' });
        } else if (outcome === 'REFUNDING') {
          refundedAtExpiry += 1;
          broadcasts.push({ id, templateKey: 'initiative.refundingSupporter' });
        }
        else if (outcome === 'SETTLE') eventsSettle += 1;
        else if (outcome === 'CLOSE_EMPTY') eventsEmpty += 1;
        else if (outcome === 'REACHED') reachedClosed += 1;
        else if (outcome === 'BOOSTED') {
          selfBoosted += 1;
          broadcasts.push({ id, templateKey: 'initiative.goalReachedSupporter' });
        }
      } catch (error) {
        failure ??= error;
        await raiseAlert(db, { type: 'JOB_FAILED', severity: 'CRITICAL', dedupeKey: `CAMPAIGN_EXPIRY:${id}`, targetType: 'Initiative', targetId: String(id), detail: { job: 'CAMPAIGN_EXPIRY', error: error instanceof Error ? error.message.slice(0, 300) : 'desconocido' } }, now);
      }
    }
    examined += page.length;
    const last = page[page.length - 1];
    if (!last || page.length < batchSize) {
      // Las vencidas que llegan a su fecha (o ya no pueden votar) se devuelven solas; las demás reciben su aviso de 7, 3 o 1 días.
      const deadlines = await runExpiredDeadlines(db, now, batchSize, deadline);
      for (const id of deadlines.refunding) broadcasts.push({ id, templateKey: 'initiative.refundingSupporter' });
      await pushBroadcasts(db, broadcasts, now, batchSize, deadline, deps.hmacSecret);
      // Las campañas ya han vencido: ahora sí, la tarea falla por la votación que no se pudo cerrar (reintento con espera y alerta JOB_FAILED).
      const indexNow = await notifyIndexNow({ db, keyring: () => deps.keyring() });
      if (polls.failure !== null) throw polls.failure;
      if (reviewFailure !== null) throw reviewFailure;
      if (failure !== null) throw failure;
      if (deadlines.failure !== null) throw deadlines.failure;
      return {
        processed: examined + polls.closed + deadlines.examined,
        hasMore: polls.hasMore || deadlines.hasMore || reviews.hasMore,
        detail: { ...reviewDetail, expired, refundedAtExpiry, reachedClosed, selfBoosted, autoRefunded: deadlines.refunding.length, expiredReminders: deadlines.reminded, eventsSettle, eventsEmpty, ...pollDetail, indexNowUrls: indexNow.status === 'SENT' ? indexNow.urls : 0 }
      };
    }
    if (deadline !== undefined && Date.now() > deadline) {
      await pushBroadcasts(db, broadcasts, now, batchSize, deadline, deps.hmacSecret);
      if (reviewFailure !== null) throw reviewFailure;
      if (failure !== null) throw failure;
      return { processed: examined + polls.closed, hasMore: true, detail: { ...reviewDetail, expired, refundedAtExpiry, reachedClosed, selfBoosted, eventsSettle, eventsEmpty, ...pollDetail } };
    }
    cursor = last.id;
  }
};

/**
 * Reparte ya los avisos a quienes donaron de las campañas que han cambiado en esta ejecución. Lo que no quepa en el tiempo lo reparte `SUPPORTER_BROADCAST` desde
 * su cursor, sin repetir a nadie. Un fallo aquí se informa y no hace fallar la tarea: la difusión sigue pendiente.
 */
async function pushBroadcasts(db: Db, broadcasts: ReadonlyArray<{ id: number; templateKey: SupporterTemplate }>, now: Date, batchSize: number, deadline: number | undefined, hmacSecret: () => string): Promise<void> {
  for (const { id, templateKey } of broadcasts) {
    try {
      await advanceSupporterBroadcastNow(db, id, templateKey, { now, batchSize, ...(deadline !== undefined ? { deadline } : {}), hmacSecret: hmacSecret() });
    } catch (error) {
      reportError(error, { stage: 'campaign-expiry-broadcast' });
    }
  }
}

async function expireIfDue(db: Db, id: number, now: Date, hmacSecret: () => string): Promise<'EXPIRED' | 'REFUNDING' | 'SETTLE' | 'CLOSE_EMPTY' | 'REACHED' | 'BOOSTED' | null> {
  return inTransaction(db, async (tx) => {
    // Bloquea la fila: un cobro que llega a la vez no puede cumplir la meta entre la lectura y el cambio de estado.
    await tx.initiative.updateMany({ where: { id }, data: { ticketsHeld: { increment: 0 } } });
    const initiative = await tx.initiative.findUniqueOrThrow({
      where: { id },
      select: {
        organizationId: true,
        format: true,
        ticketSubtype: true,
        status: true,
        closesAt: true,
        firstPayinAt: true,
        raisedCents: true,
        goalCents: true,
        ticketsSold: true,
        ticketMax: true,
        voucherTargetCount: true,
        walletEscrowId: true,
        maintFeeCents: true,
        quotaReservedMaintCents: true,
        bracketFeeCents: true,
        gatewayFeeCents: true,
        gatewayVatOnTop: true,
        absorbsGatewayCostByKorum: true,
        selfBoostArmedAt: true,
        selfBoostCents: true,
        resizePoll: { select: { id: true } }
      }
    });
    if (initiative.status !== 'FUNDRAISING' || initiative.closesAt > now) return null;
    // Una venta de vales se cierra en su día aunque esté agotada (Sprint 5.14c): se liquida por lo vendido cuando pasen los 14 días de devolución.
    if (initiative.ticketSubtype === 'VOUCHER') return closeVoucherSaleAtDate(tx, { id, ...initiative }, now);
    // Una campaña con presupuesto que superó su meta recauda hasta su fecha (Sprint 5.17b, decisión 68): al llegar, pasa a liquidable.
    if (isGoalMet(initiative)) {
      if (initiative.format !== 'BUDGET') return null;
      return (await closeReachedCampaign(tx, { id, organizationId: initiative.organizationId }, now, { kind: 'DEADLINE' }, hmacSecret)) ? 'REACHED' : null;
    }
    if (initiative.format === 'TICKETING') return closeEventAtDate(tx, { id, ...initiative }, now);
    // Auto-Impulso armado (Sprint 5.21, decisión 239): ya no entra ningún pago, así que lo que falta es el hueco final.
    const armed = initiative.selfBoostArmedAt !== null;
    const suspended = armed && (await findBlockingSuspension(tx, initiative.organizationId, id)) !== null;
    const boost = selfBoostAtClose({ ...initiative, armed, suspended });
    if (boost.kind === 'APPLY') {
      return (await closeWithSelfBoost(tx, { id, organizationId: initiative.organizationId, raisedCents: initiative.raisedCents, goalCents: initiative.goalCents }, boost, now, hmacSecret)) ? 'BOOSTED' : null;
    }
    const { count } = await tx.initiative.updateMany({ where: { id, status: 'FUNDRAISING' }, data: { status: 'EXPIRED' } });
    if (count !== 1) return null;
    await recordStatusChange(tx, { initiativeId: id, organizationId: initiative.organizationId, from: 'FUNDRAISING', to: 'EXPIRED', reason: 'DEADLINE_PASSED' });
    if (boost.kind === 'SUSPENDED' || boost.kind === 'OVER_CAP') {
      // Solo en la consola: el Auto-Impulso armado no se enseña a la entidad (decisión 239).
      await tx.auditLog.create({
        data: { actorType: 'SYSTEM', organizationId: initiative.organizationId, action: 'selfboost.not_applied', targetType: 'Initiative', targetId: String(id), metadataJson: { why: boost.kind, gapCents: boost.gapCents, capCents: boost.capCents } }
      });
    }
    const raisedCents = initiative.raisedCents;
    // La fecha de la devolución automática (decisión 29): sin votación posible, ya (decisión 125).
    const row = { id, organizationId: initiative.organizationId, format: initiative.format, firstPayinAt: initiative.firstPayinAt, raisedCents, goalCents: initiative.goalCents, hasPoll: initiative.resizePoll !== null };
    // Si la fecha cae hoy (el día 72 desde el primer cobro, cuando ya no se vota), tampoco hay votación posible (auditoría financiera del 5.17, H2).
    const refundAt = expiredRefundAt({ closesAt: initiative.closesAt, firstPayinAt: initiative.firstPayinAt, canVote: await canLaunchVote(tx, row, now), now });
    const canVote = refundAt.getTime() > now.getTime();
    await tx.initiative.update({ where: { id }, data: { expiredRefundAt: refundAt } });
    await tx.auditLog.create({
      data: { actorType: 'SYSTEM', organizationId: initiative.organizationId, action: 'initiative.expired', targetType: 'Initiative', targetId: String(id), metadataJson: { raisedCents, goalCents: initiative.goalCents, refundAt: refundAt.toISOString(), canVote } }
    });
    const notice = { initiativeId: id, walletEscrowId: initiative.walletEscrowId, raisedCents, goalCents: initiative.goalCents, refundAt: refundAt.toISOString() };
    if (!canVote) {
      await startAutoRefundInTx(tx, row, 'AUTO_REFUND_NO_VOTE', now);
      await notifySigners(tx, initiative.organizationId, 'initiative.expired', String(id), { ...notice, refundingNow: true });
      return 'REFUNDING';
    }
    await notifySigners(tx, initiative.organizationId, 'initiative.expired', String(id), { ...notice, refundingNow: false });
    await queueSupporterBroadcast(tx, id, 'initiative.expiredSupporter', now);
    return 'EXPIRED';
  });
}
