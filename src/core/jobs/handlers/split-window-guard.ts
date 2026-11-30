import { evaluateSplitWindow, SPLIT_WINDOW_DAYS, SPLIT_WINDOW_WARNING_DAYS } from '@/core/finance/campaign-window';
import { autoDeliveryStopAt, payoutResumeStopAt } from '@/core/payouts/auto-delivery-rules';
import { reportError } from '@/lib/error-reporting';
import { resumeCampaignPayouts } from '@/services/payments/campaign-payout-settlement';
import { runCampaignAutoDeliveries } from '@/services/payouts/auto-delivery';
import { emptyAutoDeliveryRun } from '@/services/payouts/auto-delivery-run';
import type { JobHandler } from '../job-types';
import { notifySigners } from '../notify';
import { raiseAlert, resolveAlertsNotIn } from '../ops-alerts';

const DAY_MS = 86_400_000;
/** Iniciativas cuyo dinero aún puede acabar repartido a la entidad: una vez liquidada o devuelta, la ventana ya no importa. */
const AT_RISK_STATUSES = ['FUNDRAISING', 'GOAL_REACHED', 'EXPIRED', 'RESIZE_VOTING'] as const;
/** Liquidación aprobada cuyo envío a PAYCOMET no ha terminado: lo reanuda la tarea, no la entidad. */
const BEING_SENT_STATUSES: ReadonlySet<string> = new Set(['APPROVED', 'PROCESSING', 'FAILED']);

/**
 * `SPLIT_WINDOW_GUARD` (QA-P04): Paycomet solo reparte fondos durante 90 días desde cada cobro. Cuando faltan 15 o menos para que venza la
 * del primer cobro de una iniciativa sin liquidar, se avisa a la entidad (una vez) y se abre una alerta para el Super-Admin; si ya venció,
 * la alerta es crítica. La alerta se cierra sola cuando la iniciativa se liquida, se devuelve o se cancela.
 *
 * Antes, reanuda las liquidaciones de campaña pendientes (Sprint 4.4a): aprueba las que tienen dos firmas, replanifica los repartos bloqueados y reenvía,
 * con su tiempo tasado (`payoutResumeStopAt`, Sprint 5.19a2): lo que no dé tiempo a enviar hoy sigue mañana y las entregas automáticas siempre tienen turno.
 *
 * Después, y antes de los avisos, la **entrega automática** (Sprint 5.19a2, decisión 148): a cinco días del final de la ventana del cobro más antiguo de una
 * campaña conseguida que nadie ha liquidado, todo su dinero se entrega de una vez a la cuenta verificada de la entidad y la campaña se cierra. Primero las
 * firmadas (una liquidación con sus firmas completas sale como firmada, no como automática); la campaña entregada hoy ya no recibe el aviso de «liquidad ya».
 *
 * Una campaña vencida (`EXPIRED`) no se liquida: se decide (votar o devolver). No recibe el aviso genérico «liquidad ya»: desde el Sprint 5.17 tiene su propio
 * plazo de 14 días, con sus avisos de 7, 3 y 1 días y la devolución automática, en la tarea `CAMPAIGN_EXPIRY` (`runExpiredDeadlines`).
 */
export const splitWindowGuardHandler: JobHandler = async ({ db, now, batchSize, deadline, deps }) => {
  const pendingPayouts = await db.escrowPayout.count({ where: { OR: [{ status: { in: ['APPROVED', 'PROCESSING', 'FAILED'] } }, { status: 'PENDING_DOUBLE_CHECK', signatures: { some: {} } }] } });
  let resumed = { executed: 0, pending: 0, errors: 0 };
  // Un fallo al reanudar (Paycomet sin configurar, un error inesperado) se informa y no impide los avisos de la ventana, que son lo urgente.
  if (pendingPayouts > 0) {
    try {
      resumed = await resumeCampaignPayouts(db, await deps.paymentProvider(), { secret: deps.hmacSecret() }, now, batchSize, payoutResumeStopAt(Date.now(), deadline));
    } catch (error) {
      reportError(error, { stage: 'split-window-guard-resume' });
      resumed.errors += 1;
    }
  }
  // Un fallo general de la entrega automática (Paycomet sin configurar) tampoco impide los avisos, que van después; cada campaña ya trata los suyos por
  // separado. Pero no se calla: al terminar, la tarea falla con él, para que se reintente y la consola lo vea (`JOB_FAILED`). Con tiempo tasado: los avisos
  // del plazo no pueden quedarse sin salir porque haya muchas entregas el mismo día.
  let delivered = emptyAutoDeliveryRun();
  let deliveryFailure: unknown = null;
  try {
    delivered = await runCampaignAutoDeliveries(db, deps.paymentProvider, { secret: deps.hmacSecret() }, now, { stopAt: autoDeliveryStopAt(Date.now(), deadline) });
  } catch (error) {
    reportError(error, { stage: 'split-window-guard-auto-delivery' });
    delivered.errors += 1;
    deliveryFailure = error;
  }
  const threshold = new Date(now.getTime() - (SPLIT_WINDOW_DAYS - SPLIT_WINDOW_WARNING_DAYS) * DAY_MS);
  const initiatives = await db.initiative.findMany({
    where: { status: { in: [...AT_RISK_STATUSES] }, firstPayinAt: { not: null, lte: threshold }, NOT: { payout: { is: { status: 'EXECUTED' } } } },
    orderBy: { firstPayinAt: 'asc' },
    select: { id: true, organizationId: true, status: true, walletEscrowId: true, firstPayinAt: true, raisedCents: true, payout: { select: { status: true } } }
  });

  const activeKeys: string[] = [];
  let expired = 0;
  for (const initiative of initiatives) {
    if (!initiative.firstPayinAt) continue;
    const window = evaluateSplitWindow(initiative.firstPayinAt, now);
    if (!window.shouldWarn) continue;
    const dedupeKey = `SPLIT_WINDOW_EXPIRING:${initiative.id}`;
    activeKeys.push(dedupeKey);
    if (window.expired) expired += 1;
    await raiseAlert(
      db,
      { type: 'SPLIT_WINDOW_EXPIRING', severity: window.expired ? 'CRITICAL' : 'WARNING', dedupeKey, organizationId: initiative.organizationId, targetType: 'Initiative', targetId: String(initiative.id), detail: { daysLeft: window.daysLeft, expired: window.expired, raisedCents: initiative.raisedCents } },
      now
    );
    // Con la liquidación ya aprobada (firmada o por la entrega automática) y el envío sin terminar, quienes firman no pueden hacer nada: la alerta sigue
    // para la consola, pero no se les pide que liquiden algo que ya está saliendo.
    const beingSent = initiative.payout !== null && BEING_SENT_STATUSES.has(initiative.payout.status);
    if (initiative.status === 'EXPIRED' || beingSent) continue;
    await notifySigners(db, initiative.organizationId, window.expired ? 'split.windowExpired' : 'split.windowExpiring', String(initiative.id), {
      initiativeId: initiative.id,
      walletEscrowId: initiative.walletEscrowId,
      daysLeft: window.daysLeft
    });
  }
  await resolveAlertsNotIn(db, 'SPLIT_WINDOW_EXPIRING', activeKeys, now);
  if (deliveryFailure) throw deliveryFailure;
  return {
    processed: Math.min(activeKeys.length, batchSize) + resumed.executed + delivered.delivered + delivered.signed,
    hasMore: false,
    detail: {
      warned: activeKeys.length,
      expired,
      payoutsExecuted: resumed.executed,
      payoutsPending: resumed.pending,
      payoutErrors: resumed.errors,
      autoDelivered: delivered.delivered,
      autoDeliverySigned: delivered.signed,
      autoDeliveryPending: delivered.pending,
      autoDeliveryBlocked: delivered.blocked,
      autoDeliveryErrors: delivered.errors,
      autoDeliveryDeferred: delivered.deferred
    }
  };
};
