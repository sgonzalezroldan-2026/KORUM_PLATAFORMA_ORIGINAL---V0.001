import { autoDeliveryAt, autoDeliveryDueAt, autoDeliveryIsDue, autoDeliveryThreshold, candidateCharges } from '@/core/payouts/auto-delivery-rules';
import { isPayoutInvoiceValid, payoutFiguresMatch } from '@/core/payouts/campaign-payout-rules';
import { revokeOpenChallenges } from '@/core/security/double-check-email';
import { inTransaction, type Db } from '@/lib/db';
import { reportError } from '@/lib/error-reporting';
import { lockOutstandingDebts } from '@/services/debts/entity-debts';
import { sendApprovedPayout } from '@/services/payments/campaign-payout-settlement';
import { payoutFiguresWithCharge } from '@/services/payments/entity-charge';
import { approveAutoDeliveryInTx, approveSignedPayoutInTx, signedApprovalReady } from '@/services/payments/payout-approval';
import { payoutCandidates } from '@/services/payments/payout-candidates';
import { PayoutNotAllowedError, type PayoutBlockCode } from '@/services/payments/payout-errors';
import type { PaymentProvider } from '@/services/payments/payment-provider';
import type { PayoutExecutionStatus } from '@/services/payments/split-transfer.service';
import { runAutoDeliveryQueue, type AutoDeliveryDeps, type AutoDeliveryRun } from './auto-delivery-run';
import { detachInvoice } from './campaign-payout.service';
import { writeAndCloseWithoutMoneyInTx } from './charge-settlement';
import { READINESS_INITIATIVE_SELECT } from './payout-readiness';

/**
 * Entrega automática de una campaña conseguida que nadie ha liquidado (Sprint 5.19a2, decisiones 36 y 148; Regla 02 §4; QA-PAY22).
 *
 * Cinco días antes de que venza la ventana de 90 días de PAYCOMET del cobro más antiguo del que queda algo por repartir, la plataforma entrega **todo** el
 * neto de la campaña, de una vez, a la cuenta verificada de la entidad, y la campaña se cierra como en una liquidación firmada (medalla, fotos, avisos).
 * Vale para toda iniciativa conseguida: campañas con presupuesto, eventos con entradas y ventas de vales.
 *
 * - **Sin firmas, sin la casilla del destino y sin que nadie la pida**, y nada de eso se pide después: queda marcada como «entrega automática»
 *   (`EscrowPayout.autoDeliveredAt`).
 * - **Todo o nada, en una sola transacción** con la iniciativa y su liquidación bloqueadas: se vuelve a comprobar que le toca, se crea la liquidación (o se
 *   reutiliza la que esperaba firmas) y se aprueba por el mismo camino que una firmada (`payout-approval.ts`). Si algo la impide (documentos sin verificar,
 *   suspensión, un plazo de devolución abierto, comercios sin decidir, cifras que no cuadran, cobros que ya no alcanzan), **no cambia nada**: ni siquiera
 *   los enlaces de firma de la que esperaba. Se abre una alerta crítica en la consola y la tarea lo vuelve a intentar al día siguiente.
 * - **Si había una liquidación a medio firmar, se reutiliza:** conserva su justificante (si sigue valiendo), se anulan sus enlaces de firma, se recalculan
 *   sus cifras y se vacían quién la pidió y su confirmación del destino, que no son de una entrega automática (quedan en su auditoría).
 * - **Una venta que el cargo por las devoluciones que provocó la entidad se lleva entera** (Sprint 5.20b2, decisión 184) no tiene nada que entregar: llegado
 *   su día, se cierra por el cargo (`writeAndCloseWithoutMoneyInTx`), como lo hace la tarea antes de las entregas, y con los mismos bloqueos.
 * - **Lo firmado manda:** con la liquidación bloqueada (una firma que se esté registrando en ese instante termina antes y aquí ya se ve), si tiene todas las
 *   firmas que exige la entidad, válidas para las cifras de hoy, se aprueba **con ellas, en esta misma transacción**, y sale como firmada. Una entrega
 *   automática nunca descarta unas firmas completas y válidas.
 */

export type { AutoDeliveryDeps, AutoDeliveryRun } from './auto-delivery-run';

export type CampaignAutoDelivery =
  /** No le toca: no está conseguida, ya tiene una liquidación aprobada o su cobro más antiguo no ha llegado al día 85. */
  | { status: 'NOT_DUE' }
  /** Le toca y algo la impide: no ha salido nada. */
  | { status: 'BLOCKED'; reason: PayoutBlockCode; dueAt: Date }
  /** Aprobada; el envío a PAYCOMET terminó (`EXECUTED`) o lo reanuda la tarea diaria. `automatic: false` si tenía sus firmas completas y salió como firmada. */
  | { status: PayoutExecutionStatus; payoutId: number; reused: boolean; automatic: boolean };

class AutoDeliveryBlockedError extends Error {
  constructor(
    readonly reason: PayoutBlockCode,
    readonly dueAt: Date
  ) {
    super(`La entrega automática no puede salir: ${reason}.`);
  }
}

/** Las alertas del Fondo comparten tipo y llevan otro prefijo: cada tarea abre y cierra solo las suyas. */
export const CAMPAIGN_ALERT_PREFIX = 'AUTO_DELIVERY_BLOCKED:initiative:';

const EXISTING_PAYOUT = {
  id: true,
  status: true,
  netPaidCents: true,
  korumFeeSettledCents: true,
  debtCollectedCents: true,
  purposeConfirmedAt: true,
  providerInvoiceFileId: true,
  providerInvoiceFile: { select: { organizationId: true, purpose: true, deletedAt: true } }
} as const;

/** Crea o reescribe la liquidación y la aprueba (con sus firmas, si las tiene todas; sin ellas, si no), todo o nada. `null` si a la campaña no le toca. */
async function approveInOneTransaction(db: Db, initiativeId: number, deps: AutoDeliveryDeps, now: Date): Promise<{ payoutId: number; reused: boolean; automatic: boolean } | null> {
  return inTransaction(db, async (tx) => {
    // La fila de la iniciativa ordena esta entrega frente a un cobro, un contracargo, una petición de liquidación o la aprobación de otra.
    const initiative = await tx.initiative.update({ where: { id: initiativeId }, data: { updatedAt: now }, select: READINESS_INITIATIVE_SELECT });
    if (initiative.status !== 'GOAL_REACHED') return null;
    const found = await tx.escrowPayout.findUnique({ where: { initiativeId }, select: { id: true } });
    // Y la de su liquidación, frente a una firma: quien firma bloquea esta misma fila (`lockTarget`), así que una firma a medio registrar termina antes.
    const existing = found ? await tx.escrowPayout.update({ where: { id: found.id }, data: { netPaidCents: { increment: 0 } }, select: EXISTING_PAYOUT }) : null;
    // Ya aprobada (firmada, o entregada en una pasada anterior): su envío lo reanuda la tarea diaria.
    if (existing && existing.status !== 'PENDING_DOUBLE_CHECK') return null;
    const dueAt = autoDeliveryDueAt(candidateCharges(await payoutCandidates(tx, initiativeId, existing?.id ?? 0, now)));
    if (!autoDeliveryIsDue(dueAt, now)) return null;

    try {
      // El neto, con lo que la entidad paga por las devoluciones que provocó (Sprint 5.20b2) y lo que debe a KORUM (Sprint 5.20c): si se lo llevan todo, no se
      // entrega nada y la liquidación se cierra. Las deudas, bloqueadas antes de leerlas: otra liquidación de la entidad que las descuenta a la vez espera.
      await lockOutstandingDebts(tx, initiative.organizationId, now);
      const { charge, debt, figures } = await payoutFiguresWithCharge(tx, initiative, now);
      if (figures.netPaidCents === 0 && (charge.totalCents > 0 || figures.debt.collectedCents > 0)) {
        const by = figures.debt.collectedCents > 0 ? 'DEBT' : 'CHARGE';
        const payoutId = await writeAndCloseWithoutMoneyInTx(
          tx,
          { by, initiativeId, organizationId: initiative.organizationId, korumFeeSettledCents: figures.korumFeeSettledCents, debtCollectedCents: figures.debt.collectedCents, existing },
          now
        );
        return { payoutId, reused: existing !== null, automatic: true };
      }
      if (figures.netPaidCents <= 0) throw new PayoutNotAllowedError(existing?.id ?? 0, 'tras las comisiones no queda nada que entregar', 'NOTHING_TO_PAY');
      const invoiceValid = isPayoutInvoiceValid(existing?.providerInvoiceFile, initiative.organizationId);

      // Lo firmado manda: completas, válidas para las cifras de hoy y con su justificante (si lo lleva) en regla, se aprueba con ellas. Un bloqueo de verdad
      // (documentos, suspensión, plazo de devolución…) lo es igual para las dos puertas y deshace la transacción.
      if (existing && (existing.providerInvoiceFileId === null || invoiceValid) && payoutFiguresMatch(existing, { ...initiative, entityChargeCents: charge.totalCents, debt }) && (await signedApprovalReady(tx, existing.id, deps.secret))) {
        const { approved } = await approveSignedPayoutInTx(tx, existing.id, deps.secret, now);
        if (!approved) throw new PayoutNotAllowedError(existing.id, 'la liquidación ya no esperaba su aprobación', 'WRONG_STATUS');
        return { payoutId: existing.id, reused: true, automatic: false };
      }

      const organization = await tx.organization.findUniqueOrThrow({ where: { id: initiative.organizationId }, select: { legalName: true } });
      // El justificante que la entidad adjuntó se conserva si sigue valiendo (suyo, de liquidación y sin borrar); uno que ya no vale no puede parar el dinero.
      const keptInvoiceId = existing && invoiceValid ? existing.providerInvoiceFileId : null;
      // Siempre a la entidad, con las cifras de hoy, y sin quién la pidió ni su confirmación: una entrega automática no las lleva (la base lo exige).
      const data = {
        destinationType: 'ORGANIZATION' as const,
        beneficiaryName: organization.legalName,
        beneficiaryIbanEnc: null,
        providerCifEnc: null,
        beneficiaryKeyVersion: null,
        beneficiaryDigest: null,
        beneficiaryIbanLast4: null,
        beneficiaryIbanBank: null,
        providerInvoiceFileId: keptInvoiceId,
        netPaidCents: figures.netPaidCents,
        korumFeeSettledCents: figures.korumFeeSettledCents,
        debtCollectedCents: figures.debt.collectedCents,
        requestedById: null,
        purposeConfirmedAt: null,
        updatedAt: now
      };
      const payout = existing
        ? await tx.escrowPayout.update({ where: { id: existing.id }, data, select: { id: true } })
        : await tx.escrowPayout.create({ data: { ...data, organizationId: initiative.organizationId, initiativeId, createdAt: now }, select: { id: true } });
      if (existing) {
        // El justificante que se suelta deja de guardarse como parte de una liquidación; los enlaces de firma abiertos ya no sirven.
        if (existing.providerInvoiceFileId && existing.providerInvoiceFileId !== keptInvoiceId) await detachInvoice(tx, existing.providerInvoiceFileId, now);
        await revokeOpenChallenges(tx, { targetType: 'ESCROW_PAYOUT', payoutId: payout.id }, now);
      }
      const trail = {
        reused: existing !== null,
        previousPurposeConfirmedAt: existing?.purposeConfirmedAt?.toISOString() ?? null,
        previousNetPaidCents: existing?.netPaidCents ?? null
      };
      const { approved } = await approveAutoDeliveryInTx(tx, payout.id, now, trail);
      if (!approved) throw new PayoutNotAllowedError(payout.id, 'la liquidación ya no esperaba su aprobación', 'WRONG_STATUS');
      return { payoutId: payout.id, reused: existing !== null, automatic: true };
    } catch (error) {
      // Lanzar deshace la transacción entera: la liquidación que esperaba firmas queda como estaba, con sus enlaces.
      if (error instanceof PayoutNotAllowedError) throw new AutoDeliveryBlockedError(error.code, dueAt);
      throw error;
    }
  });
}

/**
 * Entrega automática de **una** campaña, si le toca. Aprueba en una transacción y después envía los repartos a PAYCOMET como en una liquidación firmada: si el
 * envío no termina (o falla por lo que sea), la liquidación ya está aprobada y la tarea diaria lo reanuda (`resumeCampaignPayouts`); no es un bloqueo.
 */
export async function deliverCampaignAutomatically(db: Db, provider: PaymentProvider, initiativeId: number, deps: AutoDeliveryDeps, now: Date = new Date(), stopAt?: number): Promise<CampaignAutoDelivery> {
  let approved;
  try {
    approved = await approveInOneTransaction(db, initiativeId, deps, now);
  } catch (error) {
    if (error instanceof AutoDeliveryBlockedError) return { status: 'BLOCKED', reason: error.reason, dueAt: error.dueAt };
    throw error;
  }
  if (!approved) return { status: 'NOT_DUE' };
  try {
    const sent = await sendApprovedPayout(db, provider, approved.payoutId, now, stopAt);
    // Aprobada y sin enviar por un motivo esperado (por ejemplo, suspendida en ese instante): queda aprobada y el envío se reanuda cuando se pueda.
    return { status: sent.status === 'NOT_APPROVED' ? 'FAILED' : sent.status, ...approved };
  } catch (error) {
    reportError(error, { stage: 'campaign-auto-delivery-send', payoutId: approved.payoutId });
    return { status: 'FAILED', ...approved };
  }
}

/**
 * Tarea diaria (`SPLIT_WINDOW_GUARD`): todas las campañas conseguidas, sin liquidación aprobada, con algún cobro en su día 85 o más. El orden, el tiempo
 * tasado y las alertas, en `runAutoDeliveryQueue`.
 */
export async function runCampaignAutoDeliveries(db: Db, provider: () => Promise<PaymentProvider>, deps: AutoDeliveryDeps, now: Date, options: { stopAt?: number } = {}): Promise<AutoDeliveryRun> {
  const charged = { status: 'COMPLETED' as const, createdAt: { lte: autoDeliveryThreshold(now) } };
  // Filtro barato: la comprobación de verdad (qué queda por repartir de cada cobro) se hace con la iniciativa bloqueada.
  const due = await db.initiative.findMany({
    where: {
      status: 'GOAL_REACHED',
      AND: [{ OR: [{ payout: { is: null } }, { payout: { is: { status: 'PENDING_DOUBLE_CHECK' } } }] }, { OR: [{ contributions: { some: charged } }, { sponsorAllocations: { some: { withdrawnAt: null, contribution: charged } } }] }]
    },
    orderBy: { id: 'asc' },
    select: { id: true, organizationId: true, firstPayinAt: true }
  });
  return runAutoDeliveryQueue(db, now, {
    items: due,
    alertPrefix: CAMPAIGN_ALERT_PREFIX,
    idOf: (initiative) => initiative.id,
    organizationIdOf: (initiative) => initiative.organizationId,
    // Para ordenar basta el primer cobro propio; la fecha exacta (puede mandar el cobro de un comercio traído) la calcula la entrega, y la guarda su alerta.
    dueOf: (initiative) => (initiative.firstPayinAt ? autoDeliveryAt(initiative.firstPayinAt) : null),
    targetType: 'Initiative',
    stage: 'campaign-auto-delivery',
    provider,
    deliver: (paymentProvider, initiative) => deliverCampaignAutomatically(db, paymentProvider, initiative.id, deps, now, options.stopAt),
    stopAt: options.stopAt
  });
}
