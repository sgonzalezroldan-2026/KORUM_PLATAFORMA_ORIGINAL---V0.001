import { collectedByAccount } from '@/core/finance/entity-debt-rules';
import type { JournalLine } from '@/core/finance/ledger-accounts';
import { getAccountBalance, postJournal } from '@/core/finance/ledger.service';
import { autoDeliveryDueAt, autoDeliveryIsDue } from '@/core/payouts/auto-delivery-rules';
import { evaluateDoubleCheck } from '@/core/security/double-check-evaluation';
import { activityFundTargetDigest } from '@/core/security/signature-hash';
import { ActivityFundError, allocateFundDebt, withinSplitWindow } from '@/core/sponsors/activity-fund-rules';
import type { SignatureMode } from '@/generated/prisma/enums';
import type { Db } from '@/lib/db';
import { findFundBlockingSuspension, suspendedOnlyForDebt } from '@/repositories/entity-standing';
import { queueFundDebtCollectedNotice } from '@/services/debts/debt-notices';
import { afterDebtsPaidInTx } from '@/services/debts/debt-standing';
import { fundDebtCollection, lockOutstandingDebts, recordPayoutCollectionsInTx } from '@/services/debts/entity-debts';
import { queueAutoDeliveryNotices, queueReleaseNotice } from '@/services/payouts/release-notice';
import { lockInitiativesInOrder } from '@/services/sponsors/sponsor-money';

/**
 * La aprobación de una liquidación del Fondo de actividades, dentro de la transacción de quien llama (separada de `activity-fund-payout.service.ts` en el
 * Sprint 5.19a2). Como en las campañas (`payout-approval.ts`), hay **un solo camino** con tres puertas:
 *
 * - **Firmada** (`approveSignedFundInTx`): las firmas que pide la entidad, sobre el importe, lo que se descuenta de la deuda, el destino escrito y la cuenta.
 * - **Entrega automática** (`approveAutoFundInTx`, decisión 148): sin firmas, solo para una liquidación nacida como automática (`autoDeliveredAt`) y solo si
 *   el cobro más antiguo de sus repartos ha llegado a su día 85. La base de datos lo vuelve a exigir al aprobar.
 * - **Cerrada por la deuda** (`closeFundPayoutByDebtInTx`, Sprint 5.20c2b): la que pidió la entidad y que su deuda con KORUM se lleva entera. Sin firmas,
 *   documentos ni cuenta destino, porque no se envía nada: se da por hecha en la misma transacción.
 *
 * Toda liquidación del Fondo descuenta primero lo que la entidad debe a KORUM (decisión 191 en el Fondo), con los mismos umbrales que una de campaña y de los
 * cobros más antiguos a los más nuevos. Lo descontado queda fijado al pedirla (y se firma); al aprobarla se vuelve a calcular con las deudas bloqueadas y, si ya
 * no es lo mismo, no se aprueba (`DEBT_CHANGED`). Suspendida la entidad solo por una deuda vencida (decisión 207), la liquidación sigue, descuenta toda la deuda
 * que quepa y solo deja dinero a la entidad si con ella la suspensión se levanta.
 *
 * Lo demás no se salta nunca: documentos verificados y cuenta destino (si sale dinero hacia la entidad), sin otra suspensión, cada comercio sigue teniendo su
 * parte en el Fondo, cada cobro que se envía está dentro de su ventana y ningún cobro se reparte por encima de lo cobrado.
 */

/** Lo repartido de un cobro en otras liquidaciones (de campaña o del Fondo, sin las retiradas): un cobro nunca se reparte por encima de lo cobrado. */
export async function splitUsageOf(tx: Db, contributionIds: readonly number[], excludeFundPayoutId?: number): Promise<Map<number, number>> {
  // Una detrás de otra: dentro de una transacción solo hay una conexión.
  const escrow = await tx.escrowPayoutSplit.groupBy({ by: ['contributionId'], where: { contributionId: { in: [...contributionIds] }, status: { not: 'CANCELLED' } }, _sum: { amountCents: true } });
  const fund = await tx.activityFundSplit.groupBy({
    by: ['contributionId'],
    where: { contributionId: { in: [...contributionIds] }, payout: { status: { not: 'CANCELLED' } }, ...(excludeFundPayoutId === undefined ? {} : { payoutId: { not: excludeFundPayoutId } }) },
    _sum: { amountCents: true }
  });
  const used = new Map<number, number>();
  for (const row of [...escrow, ...fund]) used.set(row.contributionId, (used.get(row.contributionId) ?? 0) + (row._sum.amountCents ?? 0));
  return used;
}

/** Firmas guardadas que no superan la comprobación (manipuladas, de otra cuenta destino, de quien perdió el cargo): su auditoría va fuera de la transacción. */
export class FundSignaturesRejectedError extends ActivityFundError {
  constructor(
    readonly organizationId: string,
    readonly reasons: string[]
  ) {
    super('WRONG_STATUS');
  }
}

type Gate = { kind: 'SIGNED'; signatureSecret: string } | { kind: 'AUTO'; replacedPayoutId: number | null } | { kind: 'DEBT' };
/** Por qué puerta ha pasado, con lo que cada una deja para el final: el modo de firma evaluado, o a qué liquidación sustituye. */
type Door = { kind: 'SIGNED'; mode: SignatureMode } | { kind: 'AUTO'; replacedPayoutId: number | null } | { kind: 'DEBT' };

/** Lo que se firma de una liquidación del Fondo tal como está guardada: la misma huella para preguntar si ya tiene sus firmas y para aprobarla con ellas. */
const signatureTargetOf = (signatureSecret: string, payout: Parameters<typeof activityFundTargetDigest>[1], account: string | null) =>
  ({ organizationId: payout.organizationId, targetType: 'ACTIVITY_FUND_PAYOUT', targetId: payout.id, targetDigest: activityFundTargetDigest(signatureSecret, payout, account) }) as const;

/**
 * ¿Tiene ya esta liquidación del Fondo todas las firmas que exige su entidad, válidas para lo que dice? Lo pregunta la entrega automática, con la fila ya
 * bloqueada, antes de anularla: lo firmado manda y entonces sale como firmada. No aprueba nada.
 */
export async function fundSignedApprovalReady(tx: Db, payoutId: number, signatureSecret: string): Promise<boolean> {
  const payout = await tx.activityFundPayout.findUniqueOrThrow({ where: { id: payoutId }, include: { signatures: true, splits: { select: { sponsorId: true, amountCents: true } }, organization: { select: { paycometSplitId: true } } } });
  if (payout.status !== 'PENDING_DOUBLE_CHECK' || payout.signatures.length === 0 || payout.autoDeliveredAt !== null || payout.closedByDebtAt !== null) return false;
  return (await evaluateDoubleCheck(tx, signatureSecret, signatureTargetOf(signatureSecret, payout, payout.organization.paycometSplitId), payout.signatures)).complete;
}

/** Aprueba con las firmas que exige la entidad. Una liquidación nacida como entrega automática, o cerrada por la deuda, no se aprueba por aquí. */
export const approveSignedFundInTx = (tx: Db, payoutId: number, signatureSecret: string, now: Date): Promise<{ approved: boolean }> => approveInTx(tx, payoutId, { kind: 'SIGNED', signatureSecret }, now);

/**
 * Aprueba sin firmas una entrega automática a la que ya le toca. Si no le toca, lanza `AUTO_NOT_DUE` y no se mueve nada. `replacedPayoutId`: la liquidación
 * que esperaba firmas y a la que sustituye, para su auditoría.
 */
export const approveAutoFundInTx = (tx: Db, payoutId: number, now: Date, replacedPayoutId: number | null = null): Promise<{ approved: boolean }> => approveInTx(tx, payoutId, { kind: 'AUTO', replacedPayoutId }, now);

/**
 * Cierra sin firmas la liquidación que pidió la entidad y que su deuda con KORUM se lleva entera (Sprint 5.20c2b): nacida ya con su marca (`closedByDebtAt`),
 * se aprueba y se da por hecha, sin nada que enviar. Si la deuda ya no se la lleva entera, o algo lo impide, lanza y no se mueve nada.
 */
export const closeFundPayoutByDebtInTx = (tx: Db, payoutId: number, now: Date): Promise<{ approved: boolean }> => approveInTx(tx, payoutId, { kind: 'DEBT' }, now);

async function approveInTx(tx: Db, payoutId: number, gate: Gate, now: Date): Promise<{ approved: boolean }> {
  // Primero las campañas de los cobros de cada reparto, en orden de id: son las filas que bloquean los contracargos (`applyChargebackInTx`,
  // `movedPayinLines`) y el paso de la bolsa al Fondo. Así una aprobación y un contracargo simultáneos se ordenan y nunca leen los dos el mismo saldo
  // del Fondo (auditoría financiera del 4.2f, B1). Después, las deudas vivas de la entidad (Sprint 5.20c2b), antes que su fila: el mismo orden que una
  // liquidación de campaña, así que dos liquidaciones de la misma entidad, de campaña o del Fondo, no descuentan a la vez la misma deuda. Y al final la fila de
  // la entidad (frente a una petición nueva) y la de la liquidación.
  const { organizationId, splits: planned } = await tx.activityFundPayout.findUniqueOrThrow({ where: { id: payoutId }, select: { organizationId: true, splits: { select: { contribution: { select: { initiativeId: true } } } } } });
  await lockInitiativesInOrder(tx, planned.map((split) => split.contribution.initiativeId), now);
  await lockOutstandingDebts(tx, organizationId, now);
  const organization = await tx.organization.update({ where: { id: organizationId }, data: { updatedAt: now }, select: { kybStatus: true, archivedAt: true, paycometSplitId: true, generalEmail: true, contentLocale: true } });
  const payout = await tx.activityFundPayout.update({
    where: { id: payoutId },
    data: { amountCents: { increment: 0 } },
    include: { signatures: true, splits: { include: { contribution: { select: { id: true, status: true, createdAt: true, totalChargedCents: true, paycometOrder: true, paycometAuthCode: true } } } } }
  });
  if (payout.status !== 'PENDING_DOUBLE_CHECK') return { approved: false };
  const account = organization.paycometSplitId;
  // La deuda se lleva todo lo que sale del Fondo: no se envía nada a la entidad.
  const closedByDebt = payout.closedByDebtAt !== null;
  const netCents = payout.amountCents - payout.debtCollectedCents;

  // La puerta: lo único que cambia entre una liquidación firmada, una entrega automática y una cerrada por la deuda.
  let door: Door;
  if (gate.kind === 'SIGNED') {
    // Una entrega automática no lleva destino escrito ni admite firmas, y una cerrada por la deuda no entrega nada: no hay nada que firmar en ellas.
    if (payout.autoDeliveredAt !== null || closedByDebt) throw new ActivityFundError('WRONG_STATUS');
    const doubleCheck = await evaluateDoubleCheck(tx, gate.signatureSecret, signatureTargetOf(gate.signatureSecret, payout, account), payout.signatures);
    if (!doubleCheck.complete) throw new FundSignaturesRejectedError(organizationId, doubleCheck.invalid.map((entry) => entry.reason));
    door = { kind: 'SIGNED', mode: doubleCheck.mode };
  } else if (gate.kind === 'AUTO') {
    // Sin firmas solo sale el dinero de una liquidación nacida como automática y cuando el plazo de PAYCOMET está a punto de vencer (decisión 148).
    if (payout.autoDeliveredAt === null) throw new ActivityFundError('WRONG_STATUS');
    const dueAt = autoDeliveryDueAt(payout.splits.map((split) => ({ chargedAt: split.contribution.createdAt, availableCents: split.amountCents })));
    if (!autoDeliveryIsDue(dueAt, now)) throw new ActivityFundError('AUTO_NOT_DUE');
    door = gate;
  } else {
    // Sin firmas solo se cierra la que pidió la entidad y nació cerrada por la deuda.
    if (!closedByDebt || payout.autoDeliveredAt !== null) throw new ActivityFundError('WRONG_STATUS');
    door = gate;
  }

  if (organization.archivedAt) throw new ActivityFundError('KYB_NOT_VERIFIED');
  // Sin nada que enviar, la entidad no necesita documentos verificados ni cuenta en PAYCOMET para pagar su deuda con el Fondo.
  if (!closedByDebt && organization.kybStatus !== 'VERIFIED') throw new ActivityFundError('KYB_NOT_VERIFIED');
  if (!closedByDebt && !account) throw new ActivityFundError('DESTINATION_ACCOUNT_MISSING');
  // Suspendida la entidad (condiciones §15.2), no sale dinero hacia ella salvo que el Super-Admin deje liquidar el Fondo (decisión 100); las firmas siguen
  // valiendo. Si la suspensión es solo por una deuda vencida (decisión 207), la liquidación sigue y se comprueba otra vez al final, ya descontada la deuda.
  let debtRelief = false;
  if (await findFundBlockingSuspension(tx, organizationId)) {
    if (!(await suspendedOnlyForDebt(tx, organizationId, 'FUND', now))) throw new ActivityFundError('ENTITY_SUSPENDED');
    debtRelief = true;
  }

  const total = payout.splits.reduce((sum, split) => sum + split.amountCents, 0);
  if (total !== payout.amountCents) throw new ActivityFundError('FUND_CHANGED');
  const used = await splitUsageOf(tx, payout.splits.map((split) => split.contributionId), payoutId);
  for (const split of payout.splits) {
    const { contribution } = split;
    const { balanceCents } = await getAccountBalance(tx, 'ORG_ACTIVITY_FUND', { organizationId, sponsorId: split.sponsorId });
    const capacity = contribution.totalChargedCents - (used.get(contribution.id) ?? 0);
    const usable = contribution.status === 'COMPLETED' && contribution.paycometOrder !== null && contribution.paycometAuthCode !== null;
    if (!usable || balanceCents < split.amountCents || capacity < split.amountCents) throw new ActivityFundError('FUND_CHANGED');
    // Lo que se queda entero para la deuda no pasa por PAYCOMET: su ventana de 90 días no lo frena.
    if (split.amountCents > split.debtCents && !withinSplitWindow(contribution.createdAt, now)) throw new ActivityFundError('WINDOW_EXPIRED');
  }

  // Lo que se descuenta de la deuda, otra vez hoy y con las deudas bloqueadas: si ya no es lo que se pidió (y se firmó) porque una deuda nació, se pagó o pasó
  // de etapa, no se aprueba; quien llama la anula y la entidad la pide de nuevo con lo que haya. Antes de escribir nada.
  const debt = await fundDebtCollection(tx, organizationId, payout.amountCents, now);
  const ordered = [...payout.splits].sort((a, b) => a.contribution.createdAt.getTime() - b.contribution.createdAt.getTime() || a.sponsorId - b.sponsorId || a.contributionId - b.contributionId);
  const expected = allocateFundDebt(ordered, debt.collectedCents);
  if (debt.collectedCents !== payout.debtCollectedCents || expected.some((split, index) => split.debtCents !== ordered[index]?.debtCents)) throw new ActivityFundError('DEBT_CHANGED');

  const lines: JournalLine[] = payout.splits.map((split) => ({ account: 'ORG_ACTIVITY_FUND', direction: 'DEBIT', amountCents: split.amountCents, organizationId, sponsorId: split.sponsorId }));
  // El libro no admite un apunte a cero: si la deuda se lo lleva todo, no hay nada debido a la entidad.
  if (netCents > 0) lines.push({ account: 'ORG_PAYABLE', direction: 'CREDIT', amountCents: netCents, organizationId });
  // Y cada parte de la deuda a la cuenta donde está (decisión 191). Sin IVA: el de un cargo ya se asentó al nacer.
  const debtByAccount = collectedByAccount(debt.allocations);
  if (debtByAccount.chargesCents > 0) lines.push({ account: 'ORG_CHARGES_RECEIVABLE', direction: 'CREDIT', amountCents: debtByAccount.chargesCents, organizationId });
  if (debtByAccount.claimsCents > 0) lines.push({ account: 'ORG_CLAIMS_RECEIVABLE', direction: 'CREDIT', amountCents: debtByAccount.claimsCents, organizationId });
  const { journal } = await postJournal(tx, {
    idempotencyKey: `fund:payout-approval:${payoutId}`,
    kind: 'ACTIVITY_FUND_PAYOUT_APPROVAL',
    description:
      door.kind === 'SIGNED'
        ? `Liquidación ${payoutId} del Fondo de actividades aprobada con doble firma`
        : door.kind === 'AUTO'
          ? `Entrega automática ${payoutId} del Fondo de actividades, sin firmas, a cinco días o menos del final del plazo de PAYCOMET`
          : `Liquidación ${payoutId} del Fondo de actividades cerrada por la plataforma: lo que la entidad debe a KORUM se lleva todo lo que salía`,
    organizationId,
    occurredAt: now,
    createdById: 'system',
    lines
  });
  await tx.activityFundPayout.update({ where: { id: payoutId }, data: { status: 'APPROVED', approvedAt: now, destinationSplitId: account } });
  // Un reparto que la deuda se lleva entero no se envía a PAYCOMET: queda hecho al aprobar, sin código de reparto (la base solo lo admite así). Uno con parte
  // para la entidad se envía después por esa parte.
  const retainedIds = payout.splits.filter((split) => split.debtCents === split.amountCents).map((split) => split.id);
  if (retainedIds.length > 0) await tx.activityFundSplit.updateMany({ where: { id: { in: retainedIds }, status: 'PENDING' }, data: { status: 'DONE', executedAt: now } });
  const audit = { actorType: 'SYSTEM' as const, organizationId, targetType: 'ActivityFundPayout', targetId: String(payoutId) };

  // Cada deuda baja con lo que se le descuenta, del mismo asiento; la entidad recibe el detalle por email (decisión 191).
  if (debt.collectedCents > 0) {
    await recordPayoutCollectionsInTx(tx, { organizationId, source: { fundPayoutId: payoutId }, journalId: journal.id, collection: debt });
    await queueFundDebtCollectedNotice(tx, { organizationId, fundPayoutId: payoutId, collectedCents: debt.collectedCents, netPaidCents: netCents });
    const paidDebtIds = debt.allocations.map((allocation) => allocation.debtId);
    // Saldada la deuda, «Descontad toda la deuda» se quita sola y, sin ninguna vencida, la suspensión por deuda vencida se levanta (decisiones 202 y 206).
    const effects = await afterDebtsPaidInTx(tx, organizationId, now, paidDebtIds);
    await tx.auditLog.create({
      data: {
        ...audit,
        action: 'entity_debt.collected',
        metadataJson: {
          fund: true,
          collectedCents: debt.collectedCents,
          stage: debt.stage,
          fullDeduction: debt.fullDeduction,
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
  // levantado con ella. Si no, no se aprueba (la transacción se deshace entera); lo que la deuda se lleva entero se cierra sin entregar nada.
  if (debtRelief && netCents > 0 && (await findFundBlockingSuspension(tx, organizationId))) throw new ActivityFundError('ENTITY_SUSPENDED');

  if (closedByDebt) {
    // No hay nada que enviar: se da por hecha en esta misma transacción. Sin el aviso de «liquidado», que hablaría de un dinero que no sale; lo descontado de
    // la deuda ya se avisó.
    await tx.activityFundPayout.update({ where: { id: payoutId }, data: { status: 'PROCESSING' } });
    await tx.activityFundPayout.update({ where: { id: payoutId }, data: { status: 'EXECUTED', executedAt: now } });
    await tx.auditLog.create({
      data: { ...audit, action: 'activity_fund.closed_by_debt', metadataJson: { amountCents: payout.amountCents, debtCollectedCents: debt.collectedCents, splits: payout.splits.length, automatic: door.kind === 'AUTO', discardedSignatures: payout.signatures.length } }
    });
    return { approved: true };
  }
  if (door.kind === 'SIGNED') {
    // Con firma única, cada liberación de dinero se avisa al email general de la entidad, si lo tiene (Sprint 5.19, decisión 37). Con lo que recibe la entidad.
    const generalEmailNotified = await queueReleaseNotice(tx, {
      kind: 'FUND',
      mode: door.mode,
      organizationId,
      generalEmail: organization.generalEmail,
      locale: organization.contentLocale,
      payoutId,
      amountCents: netCents,
      signerUserIds: payout.signatures.map((signature) => signature.signerUserId)
    });
    await tx.auditLog.create({ data: { ...audit, action: 'activity_fund.payout_approved', metadataJson: { amountCents: payout.amountCents, debtCollectedCents: debt.collectedCents, netCents, splits: payout.splits.length, signatureMode: door.mode, generalEmailNotified } } });
  } else {
    // Nadie de la entidad la ha aprobado: se avisa ya, en esta misma transacción, a quienes firman y al email general, antes de que PAYCOMET termine de enviar.
    const generalEmailNotified = await queueAutoDeliveryNotices(tx, { kind: 'FUND', organizationId, generalEmail: organization.generalEmail, locale: organization.contentLocale, payoutId, amountCents: netCents });
    await tx.auditLog.create({
      data: { ...audit, action: 'activity_fund.auto_delivered', metadataJson: { amountCents: payout.amountCents, debtCollectedCents: debt.collectedCents, netCents, splits: payout.splits.length, generalEmailNotified, replacedPayoutId: door.kind === 'AUTO' ? door.replacedPayoutId : null } }
    });
  }
  return { approved: true };
}
