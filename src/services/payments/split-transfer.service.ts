import { SPLIT_WINDOW_DAYS } from '@/core/finance/campaign-window';
import { inTransaction, type Db } from '@/lib/db';
import { closeInitiativeAfterPayout } from './campaign-close';
import { approveSignedPayoutInTx, assertPayoutNotSuspended, assertVerifiedOrganization, PayoutSignaturesRejectedError, REQUEST_AGAIN_TEXT, type PayoutApproval } from './payout-approval';
import { PayoutNotAllowedError } from './payout-errors';
import { recordSplitDone } from './payout-splits';
import { PaymentProviderError, type PaymentProvider } from './payment-provider';

/**
 * Liquidación con doble firma (skill korum-escrow-payments §8). Paycomet reparte cobro a cobro (`/v1/marketplace/split-transfer` exige el
 * pedido original), así que una liquidación son muchos repartos, cada uno con su propia ventana de 90 días. Se registra cada uno antes de
 * enviarlo, para reanudar sin repetir: si se corta la conexión, ese reparto queda en `SENDING` y una persona comprueba qué pasó, porque
 * reenviarlo a ciegas podría pagar dos veces. La cuenta destino se fija al aprobar: las firmas valen para esa cuenta y no para otra.
 *
 * El destino es **siempre** la cuenta verificada de la entidad en Paycomet (Sprint 5.19, decisión 36): el pago directo a un proveedor queda aplazado y una
 * liquidación que lo tuviera como destino no se aprueba (hay que pedirla de nuevo). Con firma única, la liberación se avisa al email general de la entidad
 * (decisión 37, `queueReleaseNotice`).
 *
 * La aprobación en sí vive en `payout-approval.ts` (Sprint 5.19a2): la comparten esta, con sus firmas, y la entrega automática, sin ellas
 * (`src/services/payouts/auto-delivery.ts`). El envío de abajo es el mismo para las dos.
 */

export { PayoutNotAllowedError, type PayoutBlockCode } from './payout-errors';

const DAY_MS = 86_400_000;

/**
 * Comprueba las dos firmas y que las cifras cuadran, reparte el neto entre los cobros y mueve el dinero de la hucha a lo debido a la entidad.
 * Las firmas se verifican en la misma transacción que mueve el dinero: huella, OTP y que cada firmante sigue teniendo su rol.
 */
export async function approvePayout(db: Db, payoutId: number, signatureSecret: string, now: Date = new Date()): Promise<PayoutApproval> {
  try {
    return await inTransaction(db, (tx) => approveSignedPayoutInTx(tx, payoutId, signatureSecret, now));
  } catch (error) {
    // Una vez por liquidación: la tarea diaria vuelve a intentarlo y no debe llenar la auditoría con el mismo rechazo.
    if (error instanceof PayoutSignaturesRejectedError && error.reasons.length > 0) {
      const audited = await db.auditLog.count({ where: { action: 'payout.signatures_rejected', targetType: 'EscrowPayout', targetId: String(payoutId) } });
      if (audited === 0) await db.auditLog.create({ data: { actorType: 'SYSTEM', organizationId: error.organizationId, action: 'payout.signatures_rejected', targetType: 'EscrowPayout', targetId: String(payoutId), metadataJson: { reasons: error.reasons } } });
    }
    throw error;
  }
}

export type PayoutExecutionStatus = 'EXECUTED' | 'FAILED' | 'NEEDS_REVIEW';
/** Mensajes de un reparto que reintentar no arregla (cobro fuera de su ventana o deshecho): se replanifica desde otros cobros. */
export const BLOCKED_PAYOUT_SPLIT_MESSAGES = [`Fuera de la ventana de ${SPLIT_WINDOW_DAYS} días`, 'El cobro está en estado'] as const;

/**
 * Ejecuta los repartos pendientes de una liquidación aprobada. Se puede repetir: lo ya hecho no se envía otra vez. Un reparto cuyo cobro ya
 * no vale (contracargado o fuera de la ventana) no se envía y queda para revisión: hay que replanificarlo, y reintentar no lo arreglaría.
 * Con todo enviado, la iniciativa pasa a `CLOSED` en la misma transacción que marca la liquidación como hecha.
 */
export async function executeApprovedPayout(db: Db, provider: PaymentProvider, payoutId: number, now: Date = new Date(), stopAt?: number): Promise<{ status: PayoutExecutionStatus; doneCents: number }> {
  const payout = await db.escrowPayout.findUniqueOrThrow({ where: { id: payoutId }, include: { organization: { select: { kybStatus: true, archivedAt: true } } } });
  if (payout.status === 'EXECUTED') return { status: 'EXECUTED', doneCents: payout.netPaidCents };
  if (payout.status === 'PENDING_DOUBLE_CHECK') throw new PayoutNotAllowedError(payoutId, 'aún no está aprobada');
  // Solo sale dinero hacia la cuenta de la entidad (decisión 36): una liquidación aprobada hacia un proveedor antes del Sprint 5.19 (simulador) ya no se envía.
  if (payout.destinationType !== 'ORGANIZATION') throw new PayoutNotAllowedError(payoutId, REQUEST_AGAIN_TEXT.PROVIDER_UNAVAILABLE, 'PROVIDER_UNAVAILABLE');
  assertVerifiedOrganization(payoutId, payout.organization);
  await assertPayoutNotSuspended(db, payoutId, payout.organizationId, payout.initiativeId);
  const { destinationSplitId } = payout;
  if (!destinationSplitId) throw new PayoutNotAllowedError(payoutId, 'no tiene una cuenta destino fijada al aprobar', 'DESTINATION_ACCOUNT_MISSING');
  const scope = { organizationId: payout.organizationId, initiativeId: payout.initiativeId };

  await db.escrowPayout.updateMany({ where: { id: payoutId, status: { in: ['APPROVED', 'FAILED'] } }, data: { status: 'PROCESSING' } });
  const splits = await db.escrowPayoutSplit.findMany({ where: { payoutId, status: { not: 'CANCELLED' } }, orderBy: { id: 'asc' }, include: { contribution: { select: { paycometOrder: true, paycometAuthCode: true, createdAt: true, status: true } } } });

  // Si algún reparto aún sin enviar ya no se puede enviar (cobro contracargado, devuelto o fuera de sus 90 días), no se envía ninguno: así la
  // replanificación puede rehacer todo lo pendiente, también con el margen de los cobros que ya tenían un reparto (auditoría financiera del 4.4a, I1).
  const unusable = (contribution: (typeof splits)[number]['contribution']) =>
    (now.getTime() - contribution.createdAt.getTime()) / DAY_MS > SPLIT_WINDOW_DAYS || contribution.status !== 'COMPLETED' || !contribution.paycometOrder || !contribution.paycometAuthCode;
  let blocked = false;
  for (const split of splits) {
    if ((split.status !== 'PENDING' && split.status !== 'FAILED') || !unusable(split.contribution)) continue;
    const expired = (now.getTime() - split.contribution.createdAt.getTime()) / DAY_MS > SPLIT_WINDOW_DAYS;
    const reason = expired ? BLOCKED_PAYOUT_SPLIT_MESSAGES[0] : `${BLOCKED_PAYOUT_SPLIT_MESSAGES[1]} ${split.contribution.status}`;
    await db.escrowPayoutSplit.updateMany({ where: { id: split.id, status: { in: ['PENDING', 'FAILED'] } }, data: { status: 'FAILED', errorMessage: reason } });
    blocked = true;
  }

  for (const split of blocked ? [] : splits) {
    if (split.status === 'DONE' || split.status === 'SENDING') continue;
    const { contribution } = split;
    if (!contribution.paycometOrder || !contribution.paycometAuthCode) continue;
    // Con tiempo tasado (la tarea diaria, Sprint 5.19a2) no se empieza otro reparto pasado el límite: los que faltan quedan pendientes, la liquidación
    // queda como «sin terminar» y la siguiente pasada la reanuda. Así la función nunca se corta con un reparto a medio enviar.
    if (stopAt !== undefined && Date.now() > stopAt) break;
    // Quien se queda esta fila es el único que envía el reparto, aunque haya dos ejecuciones a la vez.
    const claim = await db.escrowPayoutSplit.updateMany({ where: { id: split.id, status: { in: ['PENDING', 'FAILED'] } }, data: { status: 'SENDING', sentAt: now, attempts: { increment: 1 } } });
    if (claim.count === 0) continue;
    try {
      const { splitAuthCode } = await provider.splitTransfer({ order: contribution.paycometOrder, authCode: contribution.paycometAuthCode, splitId: destinationSplitId, amountCents: split.amountCents });
      await recordSplitDone(db, split, scope, splitAuthCode, now);
    } catch (error) {
      if (!(error instanceof PaymentProviderError)) throw error;
      // Con el resultado desconocido se queda en SENDING; con un rechazo definitivo, en FAILED para reintentarlo.
      await db.escrowPayoutSplit.update({ where: { id: split.id }, data: error.outcomeUnknown ? { errorMessage: error.message.slice(0, 500) } : { status: 'FAILED', errorMessage: error.message.slice(0, 500) } });
      break;
    }
  }

  // El estado sale de lo que hay en la base, no de esta ejecución: otra puede seguir enviando a la vez.
  const current = await db.escrowPayoutSplit.findMany({ where: { payoutId, status: { not: 'CANCELLED' } }, orderBy: { id: 'asc' }, select: { status: true, amountCents: true, splitAuthCode: true } });
  const done = current.filter((split) => split.status === 'DONE');
  const doneCents = done.reduce((total, split) => total + split.amountCents, 0);
  if (blocked || current.some((split) => split.status === 'SENDING')) return { status: 'NEEDS_REVIEW', doneCents };
  if (done.length !== current.length || doneCents !== payout.netPaidCents) {
    await db.escrowPayout.updateMany({ where: { id: payoutId, status: 'PROCESSING' }, data: { status: 'FAILED' } });
    return { status: 'FAILED', doneCents };
  }
  await inTransaction(db, async (tx) => {
    // Primero la iniciativa y después la entidad (Sprint 5.11b, P18 (10) (b)), el orden de toda operación de dinero que bloquea las dos: aprobar una liquidación de
    // campaña o del Fondo, sus entregas automáticas y la decisión sobre el dinero de una entidad suspendida. El cierre cuenta la campaña para la medalla (Sprint 5.18a)
    // y cambia los contadores y la beca de la entidad, así que la entidad también se bloquea, después; con el orden contrario, PostgreSQL abortaba una de las dos.
    await tx.initiative.updateMany({ where: { id: payout.initiativeId }, data: { ticketsHeld: { increment: 0 } } });
    await tx.organization.updateMany({ where: { id: payout.organizationId }, data: { updatedAt: now } });
    // También desde FAILED: otra ejecución pudo marcarla así en el instante entre dos repartos.
    const { count } = await tx.escrowPayout.updateMany({ where: { id: payoutId, status: { in: ['PROCESSING', 'FAILED'] } }, data: { status: 'EXECUTED', executedAt: now, paycometTransferId: done[0]?.splitAuthCode ?? null } });
    if (count === 1) await closeInitiativeAfterPayout(tx, { payoutId, initiativeId: payout.initiativeId, organizationId: payout.organizationId, netPaidCents: payout.netPaidCents, destinationType: payout.destinationType, automatic: payout.autoDeliveredAt !== null }, now);
  });
  return { status: 'EXECUTED', doneCents };
}

