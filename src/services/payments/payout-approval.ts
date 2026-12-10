import { issuePayoutInvoiceInTx } from '@/services/invoicing/payout-invoice';
import { planPayoutSplits, SPLIT_WINDOW_DAYS } from '@/core/finance/campaign-window';
import { collectedByAccount } from '@/core/finance/entity-debt-rules';
import { getAccountBalance, postJournal } from '@/core/finance/ledger.service';
import { payoutApprovalLines } from '@/core/finance/payment-journals';
import { shrinkReservedMaintenance } from '@/core/finance/quota-reservation';
import { autoDeliveryDueAt, autoDeliveryIsDue, candidateCharges } from '@/core/payouts/auto-delivery-rules';
import { isPayoutInvoiceValid, payoutRequestAgainReason, type PayoutRequestAgainReason } from '@/core/payouts/campaign-payout-rules';
import { evaluateDoubleCheck, type SignatureInvalidReason } from '@/core/security/double-check-evaluation';
import { payoutDigestFor } from '@/core/security/signature-hash';
import { isGoalMet } from '@/core/ticketing/ticket-goal';
import type { SignatureMode } from '@/generated/prisma/enums';
import type { Db } from '@/lib/db';
import { findBlockingSuspension, findPayoutBlockingSuspension, suspendedOnlyForDebt } from '@/repositories/entity-standing';
import { queueDebtCollectedNotice } from '@/services/debts/debt-notices';
import { afterDebtsPaidInTx } from '@/services/debts/debt-standing';
import { lockOutstandingDebts, recordPayoutCollectionsInTx } from '@/services/debts/entity-debts';
import { queueAutoDeliveryNotices, queueReleaseNotice } from '@/services/payouts/release-notice';
import { openRefundWindowUntil } from '@/services/ticketing/reschedule-window';
import { createEntityChargeInTx, payoutFiguresWithCharge } from './entity-charge';
import { closeInitiativeAfterPayout } from './campaign-close';
import { heldRefundHoldsPayout } from './held-refund-state';
import { payoutCandidates } from './payout-candidates';
import { PayoutNotAllowedError } from './payout-errors';

/**
 * La aprobación de una liquidación de campaña, dentro de la transacción de quien llama (separada de `split-transfer.service.ts` en el Sprint 5.19a2). Hay
 * **un solo camino** con dos puertas, y solo cambia lo que cada puerta exige para dejar salir el dinero:
 *
 * - **Firmada** (`approveSignedPayoutInTx`): las firmas que pide la entidad, comprobadas aquí, y la confirmación del destino de quien la pidió (decisión 149).
 * - **Entrega automática** (`approveAutoDeliveryInTx`, decisión 148): sin firmas ni confirmación, pero solo si el cobro más antiguo del que queda algo por
 *   repartir ha llegado a su día 85. Se comprueba aquí, con la iniciativa bloqueada, y la base de datos lo vuelve a exigir al aprobar.
 *
 * - **Cerrada por el cargo** (`approveClosedByChargeInTx`, Sprint 5.20b2, decisión 184): una venta cuyas devoluciones provocadas por la entidad se llevan todo
 *   lo que queda. No entrega nada (neto 0), así que no pide firmas, ni confirmación, ni documentos ni cuenta; la cierra la plataforma sola y la base de datos
 *   solo lo admite con neto 0 y con su cargo escrito.
 *
 * - **Cerrada por la deuda** (`approveClosedByDebtInTx`, Sprint 5.20c, decisión 191): lo que la entidad debe a KORUM se lleva todo lo que queda. Tampoco
 *   entrega nada y la cierra la plataforma sola; la base de datos solo lo admite con neto 0 y algo descontado de la deuda.
 *
 * En un evento o una venta de vales, el cargo a la entidad por las devoluciones que provocó nace aquí (`createEntityChargeInTx`): se descuenta de lo que queda
 * y el resto es deuda suya, con su propia factura. De lo que queda después se descuentan las deudas de la entidad con KORUM (decisión 191), con sus deudas
 * bloqueadas, y cada parte baja su deuda con un movimiento (`EntityDebtMovement`) del mismo asiento. Todo lo demás es idéntico y no se salta nunca: solo a la cuenta verificada de la entidad, documentos verificados, sin suspensión, meta conseguida, ningún
 * plazo de devolución abierto, ningún comercio sin decidir, cifras y hucha cuadradas y un plan de repartos que no pasa de lo cobrado.
 */

/** Hay firmas guardadas que no superan la comprobación: manipuladas, sin OTP, de otro importe o de quien ya no tiene el rol. */
export class PayoutSignaturesRejectedError extends PayoutNotAllowedError {
  constructor(
    payoutId: number,
    readonly organizationId: string,
    readonly reasons: SignatureInvalidReason[]
  ) {
    super(payoutId, `faltan las firmas válidas que exige la entidad: DIRECTOR y COSIGNER, dos personas distintas, o solo DIRECTOR con firma única (${reasons.join(', ')})`, 'SIGNATURES');
  }
}

export function assertVerifiedOrganization(payoutId: number, organization: { kybStatus: string; archivedAt: Date | null }): void {
  if (organization.kybStatus !== 'VERIFIED') throw new PayoutNotAllowedError(payoutId, 'la entidad no ha superado la verificación (KYB)', 'KYB_NOT_VERIFIED');
  if (organization.archivedAt) throw new PayoutNotAllowedError(payoutId, 'la entidad está archivada', 'KYB_NOT_VERIFIED');
}

/**
 * Con la entidad o la campaña suspendidas no sale dinero hacia la entidad (condiciones §15.2), salvo que el Super-Admin haya dejado liquidar esa campaña
 * (decisión 97), y entonces solo a la cuenta verificada de la propia entidad.
 */
export async function assertPayoutNotSuspended(db: Db, payoutId: number, organizationId: string, initiativeId: number): Promise<void> {
  if (!(await findBlockingSuspension(db, organizationId, initiativeId))) return;
  if (await findPayoutBlockingSuspension(db, organizationId, initiativeId)) throw new PayoutNotAllowedError(payoutId, 'la entidad o la campaña están suspendidas', 'ENTITY_SUSPENDED');
}

/**
 * Al aprobar: lo mismo, salvo que la suspensión sea solo por una deuda vencida (decisión 207). Entonces la liquidación sigue (`debtRelief`), descuenta primero toda
 * la deuda que quepa y, si deja algo a la entidad, solo se aprueba si con ella la suspensión se ha levantado (se comprueba al final, en la misma transacción).
 */
async function suspensionAtApproval(db: Db, payoutId: number, organizationId: string, initiativeId: number, now: Date): Promise<{ debtRelief: boolean }> {
  if (!(await findBlockingSuspension(db, organizationId, initiativeId))) return { debtRelief: false };
  if (!(await findPayoutBlockingSuspension(db, organizationId, initiativeId))) return { debtRelief: false };
  if (await suspendedOnlyForDebt(db, organizationId, { initiativeId }, now)) return { debtRelief: true };
  throw new PayoutNotAllowedError(payoutId, 'la entidad o la campaña están suspendidas', 'ENTITY_SUSPENDED');
}

export const REQUEST_AGAIN_TEXT: Record<PayoutRequestAgainReason, string> = {
  PROVIDER_UNAVAILABLE: 'el pago directo a un proveedor está aplazado: el dinero se entrega solo a la cuenta de la entidad',
  PURPOSE_NOT_CONFIRMED: 'falta la confirmación del destino del dinero: hay que pedirla de nuevo'
};

/**
 * Lo que había antes de una entrega automática, para su auditoría: la liquidación que esperaba firmas se reescribe (o no existía) y, sin este rastro, se
 * perdería cuándo se confirmó el destino del dinero y con qué importe. Solo fechas e importes, nunca una persona: quién la pidió ya consta en su anotación
 * `payout.requested`, que se desvincula a los 6 años como las demás (un identificador en los detalles no se desvincularía nunca).
 */
export interface AutoDeliveryTrail {
  reused: boolean;
  previousPurposeConfirmedAt: string | null;
  previousNetPaidCents: number | null;
}

type Gate = { kind: 'SIGNED'; signatureSecret: string } | { kind: 'AUTO' | 'CHARGE' | 'DEBT'; trail: AutoDeliveryTrail };
/** Por qué puerta ha pasado, con lo que cada una deja para el final: el modo de firma evaluado, o el rastro de lo que había antes. */
type Door = { kind: 'SIGNED'; mode: SignatureMode } | { kind: 'AUTO' | 'CHARGE' | 'DEBT'; trail: AutoDeliveryTrail };
/** Las puertas que no entregan nada: ni firmas, ni documentos, ni cuenta, ni repartos. */
const closesWithoutMoney = (door: Door): boolean => door.kind === 'CHARGE' || door.kind === 'DEBT';

/** Lo que se firma de una liquidación tal como está guardada: la misma huella para preguntar si ya tiene sus firmas y para aprobarla con ellas. */
const signatureTargetOf = (signatureSecret: string, payout: Parameters<typeof payoutDigestFor>[1] & { id: number }, account: string | null) =>
  ({ organizationId: payout.organizationId, targetType: 'ESCROW_PAYOUT', targetId: payout.id, targetDigest: payoutDigestFor(signatureSecret, payout, account) }) as const;

const PAYOUT_FOR_SIGNATURES = { signatures: true, organization: { select: { paycometSplitId: true } }, providerInvoiceFile: { select: { sha256: true } } } as const;

/**
 * ¿Tiene ya esta liquidación todas las firmas que exige su entidad, válidas para lo que hoy dice (huella, cargo vigente, personas distintas)? Lo pregunta la
 * entrega automática, con la fila ya bloqueada, antes de tocarla: lo firmado manda y entonces sale como firmada. No aprueba nada.
 */
export async function signedApprovalReady(tx: Db, payoutId: number, signatureSecret: string): Promise<boolean> {
  const payout = await tx.escrowPayout.findUniqueOrThrow({ where: { id: payoutId }, include: PAYOUT_FOR_SIGNATURES });
  if (payout.status !== 'PENDING_DOUBLE_CHECK' || payout.signatures.length === 0 || payoutRequestAgainReason(payout) !== null) return false;
  return (await evaluateDoubleCheck(tx, signatureSecret, signatureTargetOf(signatureSecret, payout, payout.organization.paycometSplitId), payout.signatures)).complete;
}

export interface PayoutApproval {
  approved: boolean;
  splits: number;
}

/** Aprueba con las firmas que exige la entidad y la confirmación del destino de quien la pidió. */
export const approveSignedPayoutInTx = (tx: Db, payoutId: number, signatureSecret: string, now: Date): Promise<PayoutApproval> => approveInTx(tx, payoutId, { kind: 'SIGNED', signatureSecret }, now);

/** Aprueba sin firmas una liquidación a la que ya le toca la entrega automática. Si no le toca, lanza `AUTO_NOT_DUE` y no se mueve nada. */
export const approveAutoDeliveryInTx = (tx: Db, payoutId: number, now: Date, trail: AutoDeliveryTrail = { reused: false, previousPurposeConfirmedAt: null, previousNetPaidCents: null }): Promise<PayoutApproval> =>
  approveInTx(tx, payoutId, { kind: 'AUTO', trail }, now);

/**
 * Cierra sin firmas una venta que el cargo a la entidad se lleva entera (decisión 184): la liquidación, ya escrita con neto 0 y su marca, se aprueba, se da por
 * hecha (no hay nada que enviar) y la venta se cierra. Si le queda algo para la entidad, o algo lo impide, lanza y no se mueve nada.
 */
export async function approveClosedByChargeInTx(tx: Db, payoutId: number, now: Date, trail: AutoDeliveryTrail): Promise<PayoutApproval> {
  return approveInTx(tx, payoutId, { kind: 'CHARGE', trail }, now);
}

/** Cierra sin firmas una liquidación que la deuda de la entidad se lleva entera (decisión 191), escrita con neto 0 y su marca. Si le queda algo, lanza. */
export async function approveClosedByDebtInTx(tx: Db, payoutId: number, now: Date, trail: AutoDeliveryTrail): Promise<PayoutApproval> {
  return approveInTx(tx, payoutId, { kind: 'DEBT', trail }, now);
}

async function approveInTx(tx: Db, payoutId: number, gate: Gate, now: Date): Promise<PayoutApproval> {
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
  const account = payout.organization.paycometSplitId;
  const candidates = await payoutCandidates(tx, payout.initiativeId, payoutId, now);

  // La puerta: lo único que cambia entre una liquidación firmada y una entrega automática.
  let door: Door;
  if (gate.kind === 'SIGNED') {
    // Solo a la cuenta verificada de la entidad (decisión 36) y con el destino del dinero confirmado por quien la pidió (decisión 149): una liquidación
    // pedida hacia un proveedor, o antes de que existiera la casilla, no se aprueba; se pide de nuevo.
    const requestAgain = payoutRequestAgainReason(payout);
    if (requestAgain) throw new PayoutNotAllowedError(payoutId, REQUEST_AGAIN_TEXT[requestAgain], requestAgain);
    const doubleCheck = await evaluateDoubleCheck(tx, gate.signatureSecret, signatureTargetOf(gate.signatureSecret, payout, account), payout.signatures);
    if (!doubleCheck.complete) throw new PayoutSignaturesRejectedError(payoutId, payout.organizationId, doubleCheck.invalid.map((entry) => entry.reason));
    door = { kind: 'SIGNED', mode: doubleCheck.mode };
  } else if (gate.kind === 'CHARGE') {
    // No sale nada hacia la entidad: ni firmas ni confirmación del destino. Que de verdad no quede nada se comprueba con las cifras, más abajo.
    if (payout.closedByChargeAt === null || payout.destinationType !== 'ORGANIZATION') throw new PayoutNotAllowedError(payoutId, 'no está escrita como una venta cerrada por el cargo', 'WRONG_STATUS');
    door = gate;
  } else if (gate.kind === 'DEBT') {
    // Tampoco sale nada hacia la entidad: todo lo que queda va a su deuda. Que de verdad sea así se comprueba con las cifras, más abajo.
    if (payout.closedByDebtAt === null || payout.destinationType !== 'ORGANIZATION') throw new PayoutNotAllowedError(payoutId, 'no está escrita como una liquidación cerrada por la deuda', 'WRONG_STATUS');
    door = gate;
  } else {
    // Sin firmas solo sale el dinero cuando el plazo de PAYCOMET está a punto de vencer (decisión 148), y nunca hacia un proveedor.
    if (payout.destinationType !== 'ORGANIZATION') throw new PayoutNotAllowedError(payoutId, REQUEST_AGAIN_TEXT.PROVIDER_UNAVAILABLE, 'PROVIDER_UNAVAILABLE');
    if (!autoDeliveryIsDue(autoDeliveryDueAt(candidateCharges(candidates)), now)) throw new PayoutNotAllowedError(payoutId, 'aún no le toca la entrega automática', 'AUTO_NOT_DUE');
    door = gate;
  }

  // Sin nada que enviar, la entidad no necesita documentos verificados ni cuenta en PAYCOMET para cerrar la venta.
  if (!closesWithoutMoney(door)) assertVerifiedOrganization(payoutId, payout.organization);
  // El justificante es opcional (decisión 149), pero el adjunto forma parte de lo firmado: tiene que seguir siendo de esta entidad, un justificante de
  // liquidación y estar sin borrar (heredado del Sprint 2.2). Su contenido ya está dentro de la huella firmada.
  if (payout.providerInvoiceFileId !== null && !isPayoutInvoiceValid(payout.providerInvoiceFile, payout.organizationId)) {
    throw new PayoutNotAllowedError(payoutId, 'el justificante adjunto ya no es válido', 'INVOICE_INVALID');
  }
  if (!account && !closesWithoutMoney(door)) throw new PayoutNotAllowedError(payoutId, 'no hay cuenta destino en Paycomet', 'DESTINATION_ACCOUNT_MISSING');
  const { debtRelief } = await suspensionAtApproval(tx, payoutId, payout.organizationId, initiativeId, now);

  // Un evento cuya fecha ya pasó se liquida aunque un contracargo lo baje de la meta: ya no puede vender más.
  const eventHeld = initiative.format === 'TICKETING' && initiative.closesAt <= now;
  // Una campaña redimensionada por votación (Sprint 4.4b) tampoco vuelve a recaudar: un contracargo posterior solo baja lo que se liquida.
  const resized = initiative.resizePoll?.status === 'CLOSED_APPROVED';
  if (initiative.status !== 'GOAL_REACHED' || !(isGoalMet(initiative) || eventHeld || resized)) throw new PayoutNotAllowedError(payoutId, 'la iniciativa no ha alcanzado la meta', 'NOT_GOAL');
  // Tras un cambio de fecha (Sprint 5.13) o tras comprar vales (Sprint 5.14c), quien compró puede pedir su dinero durante 14 días: hasta que se cierre el plazo no se liquida.
  if (await openRefundWindowUntil(tx, initiativeId, now)) throw new PayoutNotAllowedError(payoutId, 'sigue abierto un plazo de devolución de 14 días', 'REFUND_WINDOW_OPEN');
  if (await heldRefundHoldsPayout(tx, initiativeId, now)) throw new PayoutNotAllowedError(payoutId, 'lo no gastado de unos vales aún no se ha devuelto o lo revisa KORUM', 'REFUND_UNDER_REVIEW');
  // El dinero de un comercio cobrado y sin revisar ya cuenta para la meta, pero el centro aún puede rechazarlo y devolvérselo: liquidar antes lo
  // haría imposible (heredado del Sprint 3.5, punto 9). La iniciativa está bloqueada: nadie aprueba ni rechaza a un comercio mientras tanto.
  const unreviewed = await tx.sponsor.count({ where: { initiativeId, status: 'PENDING', paidAt: { not: null }, contribution: { status: 'COMPLETED' } } });
  if (unreviewed > 0) throw new PayoutNotAllowedError(payoutId, `hay ${unreviewed} comercio(s) cobrado(s) sin aprobar ni rechazar`, 'SPONSORS_PENDING');
  // Lo que la entidad paga por las devoluciones que provocó en esta venta, leído con la iniciativa bloqueada: se descuenta del neto (Sprint 5.20b2, decisión 179).
  // Y las deudas de la entidad con KORUM, bloqueadas antes de leerlas (Sprint 5.20c): se vuelven a calcular hoy, y si lo que se descuenta ya no es lo que se
  // pidió y se firmó (una deuda nueva o pagada, o que ha cambiado de etapa), las firmas ya no valen.
  await lockOutstandingDebts(tx, payout.organizationId, now);
  const { charge, figures } = await payoutFiguresWithCharge(tx, initiative, now);
  if (payout.korumFeeSettledCents !== figures.korumFeeSettledCents || payout.netPaidCents !== figures.netPaidCents || payout.debtCollectedCents !== figures.debt.collectedCents) {
    throw new PayoutNotAllowedError(payoutId, 'el reparto no suma lo recaudado; hay que recalcularlo', 'FIGURES_CHANGED');
  }
  // Una venta solo se cierra por el cargo si el cargo se lo lleva todo; con algo para la entidad, se liquida como siempre.
  if (door.kind === 'CHARGE' && (figures.netPaidCents !== 0 || figures.debt.collectedCents !== 0 || charge.totalCents <= 0)) throw new PayoutNotAllowedError(payoutId, 'a la venta le queda dinero para la entidad', 'FIGURES_CHANGED');
  // Y solo por la deuda si es la deuda la que se lleva lo que queda.
  if (door.kind === 'DEBT' && (figures.netPaidCents !== 0 || figures.debt.collectedCents <= 0)) throw new PayoutNotAllowedError(payoutId, 'a la liquidación le queda dinero para la entidad', 'FIGURES_CHANGED');
  if (!closesWithoutMoney(door) && figures.netPaidCents <= 0) throw new PayoutNotAllowedError(payoutId, 'tras las comisiones no queda nada que entregar', 'NOTHING_TO_PAY');
  const scope = { organizationId: payout.organizationId, initiativeId: payout.initiativeId };
  const escrow = (await getAccountBalance(tx, 'INITIATIVE_ESCROW', scope)).balanceCents;
  if (escrow !== initiative.raisedCents) throw new PayoutNotAllowedError(payoutId, `la hucha tiene ${escrow} céntimos y lo recaudado es ${initiative.raisedCents}`, 'ESCROW_MISMATCH');

  let plan: ReturnType<typeof planPayoutSplits> = [];
  if (!closesWithoutMoney(door)) {
    try {
      plan = planPayoutSplits(candidates, payout.netPaidCents, now);
    } catch {
      throw new PayoutNotAllowedError(payoutId, `no quedan cobros dentro de la ventana de ${SPLIT_WINDOW_DAYS} días para repartir el neto`, 'WINDOW_EXPIRED');
    }
  }
  // Un evento liquidado por lo vendido cobra menos mantenimiento del reservado al publicarlo: la diferencia vuelve al tope anual de la entidad, como en una
  // campaña redimensionada (auditoría financiera del Sprint 5.13). Se hace aquí, al fijar las cifras, porque hasta liquidar lo vendido aún puede cambiar.
  if (initiative.format === 'TICKETING') await shrinkReservedMaintenance(tx, initiativeId, initiative.maintFeeCents);
  // El cargo nace antes de aprobar: la base de datos solo deja cerrar una venta por el cargo con el cargo de esa liquidación ya escrito.
  // Una venta tiene un solo cargo y nace aquí: si ya tuviera uno (no debería: el de deuda es de ventas que ya no se liquidan), descontarlo otra vez dejaría la
  // deuda de la entidad en negativo, así que no se aprueba.
  const chargeWritten = (await tx.entityRefundCharge.count({ where: { initiativeId } })) > 0;
  if (chargeWritten && charge.totalCents > 0) throw new PayoutNotAllowedError(payoutId, 'la venta ya tiene escrito su cargo por las devoluciones', 'FIGURES_CHANGED');
  if (charge.totalCents > 0) await createEntityChargeInTx(tx, { initiative, amounts: charge, availableCents: figures.entityCharge.deductedCents, payoutId }, now);
  // Primero aprobada: la base solo admite repartos de una liquidación aprobada. La marca de la entrega automática se pone en este mismo cambio.
  await tx.escrowPayout.update({ where: { id: payoutId }, data: { status: 'APPROVED', approvedAt: now, destinationSplitId: account, ...(door.kind === 'AUTO' ? { autoDeliveredAt: now } : {}) } });
  await tx.escrowPayoutSplit.createMany({ data: plan.map((split) => ({ payoutId, contributionId: split.contributionId, amountCents: split.amountCents })) });
  // La comisión y la pasarela de la reserva adicional del proyecto (Sprint 5.17b) van a las mismas cuentas que las de la meta: son comisión de tramo y pasarela recuperada.
  // La comisión va entera a la factura, con la bonificación del Auto-Impulso debajo (Sprint 5.21, decisión 81); el asiento abona la comisión rebajada.
  const retained = {
    bracketFeeCents: initiative.bracketFeeCents + figures.surplus.surplusFeeCents,
    selfBoostCents: figures.selfBoostCents,
    maintFeeCents: initiative.maintFeeCents,
    gatewayInGoalCents: figures.gatewayInGoalCents + figures.surplus.surplusGatewayCents
  };
  const { journal } = await postJournal(tx, {
    ...scope,
    payoutId,
    idempotencyKey: `payment:payout-approval:${payoutId}`,
    kind: 'PAYOUT_APPROVAL',
    description:
      door.kind === 'SIGNED'
        ? `Liquidación aprobada con doble firma: ${initiative.title}`
        : door.kind === 'AUTO'
          ? `Entrega automática, sin firmas, llegado su día (cinco días antes del final del plazo de PAYCOMET de su cobro más antiguo): ${initiative.title}`
          : door.kind === 'CHARGE'
            ? `Venta cerrada por la plataforma: el cargo por las devoluciones que provocó la entidad se lleva todo lo que quedaba: ${initiative.title}`
            : `Liquidación cerrada por la plataforma: lo que la entidad debe a KORUM se lleva todo lo que quedaba: ${initiative.title}`,
    occurredAt: now,
    createdById: 'system',
    lines: payoutApprovalLines(scope, {
      raisedCents: initiative.raisedCents,
      netPaidCents: payout.netPaidCents,
      bracketFeeCents: retained.bracketFeeCents - retained.selfBoostCents,
      maintFeeCents: retained.maintFeeCents,
      gatewayInGoalCents: retained.gatewayInGoalCents,
      entityChargeDeductedCents: figures.entityCharge.deductedCents,
      debtCollected: collectedByAccount(figures.debt.allocations)
    })
  });
  // Cada deuda baja con lo que se le descuenta, del mismo asiento; la entidad recibe el detalle por email (decisión 191).
  if (figures.debt.collectedCents > 0) {
    await recordPayoutCollectionsInTx(tx, { organizationId: payout.organizationId, source: { payoutId }, journalId: journal.id, collection: figures.debt });
    await queueDebtCollectedNotice(tx, { organizationId: payout.organizationId, initiativeId, payoutId, collectedCents: figures.debt.collectedCents, netPaidCents: payout.netPaidCents });
    const paidDebtIds = figures.debt.allocations.map((allocation) => allocation.debtId);
    // Saldada la deuda, la marca «Descontad toda la deuda» se quita sola y, sin ninguna vencida, la suspensión por deuda vencida se levanta (decisiones 202 y 206).
    const effects = await afterDebtsPaidInTx(tx, payout.organizationId, now, paidDebtIds);
    await tx.auditLog.create({
      data: {
        actorType: 'SYSTEM',
        organizationId: payout.organizationId,
        action: 'entity_debt.collected',
        targetType: 'EscrowPayout',
        targetId: String(payoutId),
        metadataJson: {
          initiativeId,
          collectedCents: figures.debt.collectedCents,
          stage: figures.debt.stage,
          fullDeduction: figures.debt.fullDeduction,
          debts: paidDebtIds,
          suspendedForDebt: debtRelief,
          fullDeductionCleared: effects.fullDeductionCleared,
          liftedSuspensions: effects.liftedSuspensionIds,
          suspensionKept: effects.suspensionKept
        }
      }
    });
  }
  // Suspendida solo por una deuda vencida (decisión 207): el dinero solo llega a la entidad si esta liquidación ha saldado lo vencido y la suspensión se ha
  // levantado con ella. Si no, no se aprueba (la transacción se deshace entera); lo que la deuda se lleva entero lo cierra la plataforma sin entregar nada.
  if (debtRelief && payout.netPaidCents > 0 && (await findPayoutBlockingSuspension(tx, payout.organizationId, initiativeId))) {
    throw new PayoutNotAllowedError(payoutId, 'la entidad sigue suspendida tras descontar su deuda', 'ENTITY_SUSPENDED');
  }
  const audit = { actorType: 'SYSTEM' as const, organizationId: payout.organizationId, targetType: 'EscrowPayout', targetId: String(payoutId) };
  if (door.kind === 'SIGNED') {
    // Con firma única, cada liberación de dinero se avisa al email general de la entidad, si lo tiene, para que alguien más la vea (decisión 37).
    const generalEmailNotified = await queueReleaseNotice(tx, {
      kind: 'CAMPAIGN',
      mode: door.mode,
      organizationId: payout.organizationId,
      generalEmail: payout.organization.generalEmail,
      locale: payout.organization.contentLocale,
      payoutId,
      initiativeId,
      amountCents: payout.netPaidCents,
      signerUserIds: payout.signatures.map((signature) => signature.signerUserId)
    });
    await tx.auditLog.create({
      data: { ...audit, action: 'payout.approved', metadataJson: { netPaidCents: payout.netPaidCents, splits: plan.length, destinationType: payout.destinationType, signatureMode: door.mode, generalEmailNotified, entityChargeDeductedCents: figures.entityCharge.deductedCents, debtCollectedCents: figures.debt.collectedCents } }
    });
  } else if (door.kind === 'CHARGE') {
    await tx.auditLog.create({ data: { ...audit, action: 'payout.closed_by_charge', metadataJson: { initiativeId, entityChargeCents: charge.totalCents, deductedCents: figures.entityCharge.deductedCents, debtCents: figures.entityCharge.debtCents, discardedSignatures: payout.signatures.length, ...door.trail } } });
  } else if (door.kind === 'DEBT') {
    await tx.auditLog.create({ data: { ...audit, action: 'payout.closed_by_debt', metadataJson: { initiativeId, debtCollectedCents: figures.debt.collectedCents, entityChargeDeductedCents: figures.entityCharge.deductedCents, discardedSignatures: payout.signatures.length, ...door.trail } } });
  } else {
    // Nadie de la entidad la ha aprobado: se avisa ya, en esta misma transacción, a quienes firman y al email general (con cualquier modo de firma), antes
    // incluso de que PAYCOMET termine de enviar. Así se enteran aunque el envío se quede a medias, y de que los enlaces de firma que tuvieran ya no sirven.
    const generalEmailNotified = await queueAutoDeliveryNotices(tx, { kind: 'CAMPAIGN', organizationId: payout.organizationId, generalEmail: payout.organization.generalEmail, locale: payout.organization.contentLocale, payoutId, initiativeId, amountCents: payout.netPaidCents });
    await tx.auditLog.create({
      data: { ...audit, action: 'payout.auto_delivered', metadataJson: { initiativeId, netPaidCents: payout.netPaidCents, debtCollectedCents: figures.debt.collectedCents, splits: plan.length, invoice: payout.providerInvoiceFileId !== null, discardedSignatures: payout.signatures.length, generalEmailNotified, ...door.trail } }
    });
  }
  // Una sola factura completa a la entidad por todo lo retenido, con las mismas líneas que el asiento (Sprint 5.20b, decisión 50). Nunca frena la liquidación: sin
  // los datos del emisor o sin un NIF válido de la entidad, queda pendiente en la consola y la tarea `INVOICE_SUBMIT` la reintenta.
  await issuePayoutInvoiceInTx(tx, { payoutId, organizationId: payout.organizationId, initiativeTitle: initiative.title, retained }, now);
  if (closesWithoutMoney(door)) {
    // No hay nada que enviar: la liquidación se da por hecha en esta misma transacción y la venta se cierra. Sin el aviso de «liquidación hecha», que hablaría
    // de un dinero que no sale; el cargo, su factura y la deuda se ven en Liquidaciones, y lo descontado de la deuda ya se avisó.
    await tx.escrowPayout.update({ where: { id: payoutId }, data: { status: 'PROCESSING' } });
    await tx.escrowPayout.update({ where: { id: payoutId }, data: { status: 'EXECUTED', executedAt: now } });
    await closeInitiativeAfterPayout(
      tx,
      { payoutId, initiativeId, organizationId: payout.organizationId, netPaidCents: 0, destinationType: 'ORGANIZATION', automatic: true, ...(door.kind === 'CHARGE' ? { closedByCharge: true } : { closedByDebt: true }) },
      now
    );
  }
  return { approved: true, splits: plan.length };
}
