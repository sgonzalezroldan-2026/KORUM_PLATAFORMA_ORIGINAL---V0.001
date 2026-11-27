import type { Db } from '@/lib/db';
import { reportError } from '@/lib/error-reporting';
import { cancelPledgeWithRefund, sendPledgeFeeRefunds, type PledgeCancelDeps } from './pledge-withdrawal';
import { pledgeModeEnabled } from './pledge.service';

/**
 * Mi Hucha deja de estar disponible (Sprint 5.15, decisión 106; condiciones de la aportación mensual §9): cuando el Super-Admin la apaga, cada aportación viva
 * se cancela, su tarjeta se borra en Paycomet y la familia recibe un email; si estaba en sus primeros 14 días, recupera la gestión cobrada. Lo hace la consola
 * justo al guardar (un lote) y, por si quedara alguna, la tarea diaria \`MONTHLY_TOPUP\` mientras Mi Hucha siga apagada.
 */

export const LIVE_PLEDGE_STATUSES = ['ACTIVE', 'PAUSED', 'PENDING'] as const;

/** Aportaciones que quedarían sin servicio al apagar Mi Hucha: lo que la consola enseña antes de confirmar. */
export const countLivePledges = (db: Db): Promise<number> => db.walletSubscription.count({ where: { status: { in: [...LIVE_PLEDGE_STATUSES] } } });

export interface ShutdownOutcome {
  cancelled: number;
  feeRefundCents: number;
  refundContributionIds: number[];
}

/**
 * Cancela, con Mi Hucha apagada, un lote de las aportaciones que siguen vivas. Con Mi Hucha encendida no hace nada (el Super-Admin pudo volver a encenderla).
 * Cada aportación va en su transacción: una que falle no deja sin cancelar a las demás (se reintenta en la ejecución siguiente).
 */
export async function stopPledgesWhileDisabled(deps: PledgeCancelDeps, options: { now: Date; limit: number; actorUserId?: string }): Promise<ShutdownOutcome> {
  const outcome: ShutdownOutcome = { cancelled: 0, feeRefundCents: 0, refundContributionIds: [] };
  if (await pledgeModeEnabled(deps.db)) return outcome;
  const live = await deps.db.walletSubscription.findMany({ where: { status: { in: [...LIVE_PLEDGE_STATUSES] } }, orderBy: { id: 'asc' }, take: options.limit, select: { id: true } });
  for (const { id } of live) {
    try {
      const cancelled = await cancelPledgeWithRefund(deps, { pledgeId: id, reason: 'SERVICE_DISABLED', requestedAt: options.now, now: options.now, ...(options.actorUserId ? { actorUserId: options.actorUserId } : {}) });
      if (!cancelled) continue;
      outcome.cancelled += 1;
      outcome.feeRefundCents += cancelled.feeRefundCents;
      outcome.refundContributionIds.push(...cancelled.refundContributionIds);
    } catch (error) {
      reportError(error, { stage: 'pledge-shutdown', pledgeId: id });
    }
  }
  return outcome;
}

/** Lo mismo y, a continuación, pide a Paycomet las devoluciones de la gestión (lo que no salga lo envía \`MASS_REFUND\`). */
export async function stopPledgesAndRefund(deps: PledgeCancelDeps, originalIp: () => Promise<string>, options: { now: Date; limit: number; actorUserId?: string }): Promise<ShutdownOutcome> {
  const outcome = await stopPledgesWhileDisabled(deps, options);
  if (outcome.refundContributionIds.length > 0) await sendPledgeFeeRefunds(deps.db, await deps.paymentProvider(), await originalIp(), outcome.refundContributionIds, options.now);
  return outcome;
}
