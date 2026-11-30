import { planPayoutSplits, SPLIT_WINDOW_DAYS } from '@/core/finance/campaign-window';
import { findBlockingSuspension, findPayoutBlockingSuspension } from '@/repositories/entity-standing';
import { getAccountBalance, postJournal } from '@/core/finance/ledger.service';
import { payoutApprovalLines } from '@/core/finance/payment-journals';
import { payoutFigures, payoutRequestAgainReason, type PayoutRequestAgainReason } from '@/core/payouts/campaign-payout-rules';
import { isGoalMet } from '@/core/ticketing/ticket-goal';
import { openRefundWindowUntil } from '@/services/ticketing/reschedule-window';
import { shrinkReservedMaintenance } from '@/core/finance/quota-reservation';
import { evaluateDoubleCheck, type SignatureInvalidReason } from '@/core/security/double-check-evaluation';
import { payoutDigestFor } from '@/core/security/signature-hash';
import { inTransaction, type Db } from '@/lib/db';
import { queueReleaseNotice } from '@/services/payouts/release-notice';
import { closeInitiativeAfterPayout } from './campaign-close';
import { payoutCandidates } from './payout-candidates';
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
 */

export { PayoutNotAllowedError, type PayoutBlockCode } from './payout-errors';

/** Hay firmas guardadas que no superan la comprobación: manipuladas, sin OTP, de otro importe o de quien ya no tiene el rol. */
class PayoutSignaturesRejectedError extends PayoutNotAllowedError {
  constructor(
    payoutId: number,
    readonly organizationId: string,
    readonly reasons: SignatureInvalidReason[]
  ) {
    super(payoutId, `faltan las firmas válidas que exige la entidad: DIRECTOR y COSIGNER, dos personas distintas, o solo DIRECTOR con firma única (${reasons.join(', ')})`, 'SIGNATURES');
  }
}

const DAY_MS = 86_400_000;

function assertVerifiedOrganization(payoutId: number, organization: { kybStatus: string; archivedAt: Date | null }): void {
  if (organization.kybStatus !== 'VERIFIED') throw new PayoutNotAllowedError(payoutId, 'la entidad no ha superado la verificación (KYB)', 'KYB_NOT_VERIFIED');
  if (organization.archivedAt) throw new PayoutNotAllowedError(payoutId, 'la entidad está archivada', 'KYB_NOT_VERIFIED');
}

/**
 * Con la entidad o la campaña suspendidas no sale dinero hacia la entidad (condiciones §15.2), salvo que el Super-Admin haya dejado liquidar esa campaña
 * (decisión 97), y entonces solo a la cuenta verificada de la propia entidad.
 */
async function assertPayoutNotSuspended(db: Db, payoutId: number, organizationId: string, initiativeId: number): Promise<void> {
  if (!(await findBlockingSuspension(db, organizationId, initiativeId))) return;
  if (await findPayoutBlockingSuspension(db, organizationId, initiativeId)) throw new PayoutNotAllowedError(payoutId, 'la entidad o la campaña están suspendidas', 'ENTITY_SUSPENDED');
}

const REQUEST_AGAIN_TEXT: Record<PayoutRequestAgainReason, string> = {
  PROVIDER_UNAVAILABLE: 'el pago directo a un proveedor está aplazado: el dinero se entrega solo a la cuenta de la entidad',
  PURPOSE_NOT_CONFIRMED: 'falta la confirmación del destino del dinero: hay que pedirla de nuevo'
};

/**
 * Comprueba las dos firmas y que las cifras cuadran, reparte el neto entre los cobros y mueve el dinero de la hucha a lo debido a la entidad.
 * Las firmas se verifican aquí, en la misma transacción que mueve el dinero: huella, OTP y que cada firmante sigue teniendo su rol.
 */
export async function approvePayout(db: Db, payoutId: number, signatureSecret: string, now: Date = new Date()): Promise<{ approved: boolean; splits: number }> {
  try {
    return await approveSignedPayout(db, payoutId, signatureSecret, now);
  } catch (error) {
    // Una vez por liquidación: la tarea diaria vuelve a intentarlo y no debe llenar la auditoría con el mismo rechazo.
    if (error instanceof PayoutSignaturesRejectedError && error.reasons.length > 0) {
      const audited = await db.auditLog.count({ where: { action: 'payout.signatures_rejected', targetType: 'EscrowPayout', targetId: String(payoutId) } });
      if (audited === 0) await db.auditLog.create({ data: { actorType: 'SYSTEM', organizationId: error.organizationId, action: 'payout.signatures_rejected', targetType: 'EscrowPayout', targetId: String(payoutId), metadataJson: { reasons: error.reasons } } });
    }
    throw error;
  }
}

async function approveSignedPayout(db: Db, payoutId: number, signatureSecret: string, now: Date): Promise<{ approved: boolean; splits: number }> {
  return inTransaction(db, async (tx) => {
    const { initiativeId } = await tx.escrowPayout.findUniqueOrThrow({ where: { id: payoutId }, select: { initiativeId: true } });
    // Se bloquea la iniciativa antes de leer nada: un contracargo simultáneo espera, y después ya la verá liquidada.
    const initiative = await tx.initiative.update({ where: { id: initiativeId }, data: { updatedAt: now }, include: { resizePoll: { select: { status: true } } } });
    const payout = await tx.escrowPayout.findUniqueOrThrow({
      where: { id: payoutId },
      include: {
        signatures: true,
        organization: { select: { paycometSplitId: true, kybStatus: true, archivedAt: true, generalEmail: true, contentLocale: true } },
        providerInvoiceFile: { select: { sha256: true, organizationId: true, purpose: true, deletedAt: true } }
      }
    });
    if (payout.status !== 'PENDING_DOUBLE_CHECK') return { approved: false, splits: 0 };
    // Solo a la cuenta verificada de la entidad (decisión 36) y con el destino del dinero confirmado por quien la pidió (decisión 149): una liquidación
    // pedida hacia un proveedor, o antes de que existiera la casilla, no se aprueba; se pide de nuevo.
    const requestAgain = payoutRequestAgainReason(payout);
    if (requestAgain) throw new PayoutNotAllowedError(payoutId, REQUEST_AGAIN_TEXT[requestAgain], requestAgain);
    const account = payout.organization.paycometSplitId;
    const doubleCheck = await evaluateDoubleCheck(tx, signatureSecret, { organizationId: payout.organizationId, targetType: 'ESCROW_PAYOUT', targetId: payoutId, targetDigest: payoutDigestFor(signatureSecret, payout, account) }, payout.signatures);
    if (!doubleCheck.complete) throw new PayoutSignaturesRejectedError(payoutId, payout.organizationId, doubleCheck.invalid.map((entry) => entry.reason));
    assertVerifiedOrganization(payoutId, payout.organization);
    // El justificante es opcional (decisión 149), pero el adjunto forma parte de lo firmado: tiene que seguir siendo de esta entidad, un justificante de
    // liquidación y estar sin borrar (heredado del Sprint 2.2). Su contenido ya está dentro de la huella firmada.
    const invoice = payout.providerInvoiceFile;
    if (payout.providerInvoiceFileId !== null && !(invoice && invoice.organizationId === payout.organizationId && invoice.purpose === 'PROVIDER_INVOICE' && invoice.deletedAt === null)) {
      throw new PayoutNotAllowedError(payoutId, 'el justificante adjunto ya no es válido', 'INVOICE_INVALID');
    }
    if (!account) throw new PayoutNotAllowedError(payoutId, 'no hay cuenta destino en Paycomet', 'DESTINATION_ACCOUNT_MISSING');
    await assertPayoutNotSuspended(tx, payoutId, payout.organizationId, initiativeId);

    // Un evento cuya fecha ya pasó se liquida aunque un contracargo lo baje de la meta: ya no puede vender más.
    const eventHeld = initiative.format === 'TICKETING' && initiative.closesAt <= now;
    // Una campaña redimensionada por votación (Sprint 4.4b) tampoco vuelve a recaudar: un contracargo posterior solo baja lo que se liquida.
    const resized = initiative.resizePoll?.status === 'CLOSED_APPROVED';
    if (initiative.status !== 'GOAL_REACHED' || !(isGoalMet(initiative) || eventHeld || resized)) throw new PayoutNotAllowedError(payoutId, 'la iniciativa no ha alcanzado la meta', 'NOT_GOAL');
    // Tras un cambio de fecha (Sprint 5.13) o tras comprar vales (Sprint 5.14c), quien compró puede pedir su dinero durante 14 días: hasta que se cierre el plazo no se liquida.
    if (await openRefundWindowUntil(tx, initiativeId, now)) throw new PayoutNotAllowedError(payoutId, 'sigue abierto un plazo de devolución de 14 días', 'REFUND_WINDOW_OPEN');
    // El dinero de un comercio cobrado y sin revisar ya cuenta para la meta, pero el centro aún puede rechazarlo y devolvérselo: liquidar antes lo
    // haría imposible (heredado del Sprint 3.5, punto 9). La iniciativa está bloqueada: nadie aprueba ni rechaza a un comercio mientras tanto.
    const unreviewed = await tx.sponsor.count({ where: { initiativeId, status: 'PENDING', paidAt: { not: null }, contribution: { status: 'COMPLETED' } } });
    if (unreviewed > 0) throw new PayoutNotAllowedError(payoutId, `hay ${unreviewed} comercio(s) cobrado(s) sin aprobar ni rechazar`, 'SPONSORS_PENDING');
    const figures = payoutFigures(initiative);
    if (payout.korumFeeSettledCents !== figures.korumFeeSettledCents || payout.netPaidCents !== figures.netPaidCents) {
      throw new PayoutNotAllowedError(payoutId, 'el reparto no suma lo recaudado; hay que recalcularlo', 'FIGURES_CHANGED');
    }
    const scope = { organizationId: payout.organizationId, initiativeId: payout.initiativeId };
    const escrow = (await getAccountBalance(tx, 'INITIATIVE_ESCROW', scope)).balanceCents;
    if (escrow !== initiative.raisedCents) throw new PayoutNotAllowedError(payoutId, `la hucha tiene ${escrow} céntimos y lo recaudado es ${initiative.raisedCents}`, 'ESCROW_MISMATCH');

    let plan;
    const candidates = await payoutCandidates(tx, payout.initiativeId, payoutId);
    try {
      plan = planPayoutSplits(candidates, payout.netPaidCents, now);
    } catch {
      throw new PayoutNotAllowedError(payoutId, `no quedan cobros dentro de la ventana de ${SPLIT_WINDOW_DAYS} días para repartir el neto`, 'WINDOW_EXPIRED');
    }
    // Un evento liquidado por lo vendido cobra menos mantenimiento del reservado al publicarlo: la diferencia vuelve al tope anual de la entidad, como en una
    // campaña redimensionada (auditoría financiera del Sprint 5.13). Se hace aquí, al fijar las cifras, porque hasta liquidar lo vendido aún puede cambiar.
    if (initiative.format === 'TICKETING') await shrinkReservedMaintenance(tx, initiativeId, initiative.maintFeeCents);
    // Primero aprobada: la base solo admite repartos de una liquidación aprobada.
    await tx.escrowPayout.update({ where: { id: payoutId }, data: { status: 'APPROVED', approvedAt: now, destinationSplitId: account } });
    await tx.escrowPayoutSplit.createMany({ data: plan.map((split) => ({ payoutId, contributionId: split.contributionId, amountCents: split.amountCents })) });
    await postJournal(tx, {
      ...scope,
      payoutId,
      idempotencyKey: `payment:payout-approval:${payoutId}`,
      kind: 'PAYOUT_APPROVAL',
      description: `Liquidación aprobada con doble firma: ${initiative.title}`,
      occurredAt: now,
      createdById: 'system',
      // La comisión y la pasarela de la reserva adicional del proyecto (Sprint 5.17b) van a las mismas cuentas que las de la meta: son comisión de tramo y pasarela recuperada.
      lines: payoutApprovalLines(scope, {
        raisedCents: initiative.raisedCents,
        netPaidCents: payout.netPaidCents,
        bracketFeeCents: initiative.bracketFeeCents + figures.surplus.surplusFeeCents,
        maintFeeCents: initiative.maintFeeCents,
        gatewayInGoalCents: figures.gatewayInGoalCents + figures.surplus.surplusGatewayCents
      })
    });
    // Con firma única, cada liberación de dinero se avisa al email general de la entidad, si lo tiene, para que alguien más la vea (decisión 37).
    const generalEmailNotified = await queueReleaseNotice(tx, {
      kind: 'CAMPAIGN',
      mode: doubleCheck.mode,
      organizationId: payout.organizationId,
      generalEmail: payout.organization.generalEmail,
      locale: payout.organization.contentLocale,
      payoutId,
      initiativeId,
      amountCents: payout.netPaidCents,
      signerUserIds: payout.signatures.map((signature) => signature.signerUserId)
    });
    await tx.auditLog.create({
      data: {
        actorType: 'SYSTEM',
        organizationId: payout.organizationId,
        action: 'payout.approved',
        targetType: 'EscrowPayout',
        targetId: String(payoutId),
        metadataJson: { netPaidCents: payout.netPaidCents, splits: plan.length, destinationType: payout.destinationType, signatureMode: doubleCheck.mode, generalEmailNotified }
      }
    });
    return { approved: true, splits: plan.length };
  });
}

export type PayoutExecutionStatus = 'EXECUTED' | 'FAILED' | 'NEEDS_REVIEW';
/** Mensajes de un reparto que reintentar no arregla (cobro fuera de su ventana o deshecho): se replanifica desde otros cobros. */
export const BLOCKED_PAYOUT_SPLIT_MESSAGES = [`Fuera de la ventana de ${SPLIT_WINDOW_DAYS} días`, 'El cobro está en estado'] as const;

/**
 * Ejecuta los repartos pendientes de una liquidación aprobada. Se puede repetir: lo ya hecho no se envía otra vez. Un reparto cuyo cobro ya
 * no vale (contracargado o fuera de la ventana) no se envía y queda para revisión: hay que replanificarlo, y reintentar no lo arreglaría.
 * Con todo enviado, la iniciativa pasa a `CLOSED` en la misma transacción que marca la liquidación como hecha.
 */
export async function executeApprovedPayout(db: Db, provider: PaymentProvider, payoutId: number, now: Date = new Date()): Promise<{ status: PayoutExecutionStatus; doneCents: number }> {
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
    // Primero la fila de la entidad (Sprint 5.18a): el cierre cuenta la campaña para la medalla y cambia sus contadores y su beca. Así el orden es el de la decisión
    // sobre el dinero de una entidad suspendida (entidad → iniciativa) y las dos operaciones nunca se esperan en cruz.
    await tx.organization.updateMany({ where: { id: payout.organizationId }, data: { updatedAt: now } });
    // También desde FAILED: otra ejecución pudo marcarla así en el instante entre dos repartos.
    const { count } = await tx.escrowPayout.updateMany({ where: { id: payoutId, status: { in: ['PROCESSING', 'FAILED'] } }, data: { status: 'EXECUTED', executedAt: now, paycometTransferId: done[0]?.splitAuthCode ?? null } });
    if (count === 1) await closeInitiativeAfterPayout(tx, { payoutId, initiativeId: payout.initiativeId, organizationId: payout.organizationId, netPaidCents: payout.netPaidCents, destinationType: payout.destinationType }, now);
  });
  return { status: 'EXECUTED', doneCents };
}

