import type { JournalLine } from '@/core/finance/ledger-accounts';
import { getAccountBalance, postJournal } from '@/core/finance/ledger.service';
import { autoDeliveryDueAt, autoDeliveryIsDue } from '@/core/payouts/auto-delivery-rules';
import { evaluateDoubleCheck } from '@/core/security/double-check-evaluation';
import { activityFundTargetDigest } from '@/core/security/signature-hash';
import { ActivityFundError, withinSplitWindow } from '@/core/sponsors/activity-fund-rules';
import type { SignatureMode } from '@/generated/prisma/enums';
import type { Db } from '@/lib/db';
import { findFundBlockingSuspension } from '@/repositories/entity-standing';
import { queueAutoDeliveryNotices, queueReleaseNotice } from '@/services/payouts/release-notice';
import { lockInitiativesInOrder } from '@/services/sponsors/sponsor-money';

/**
 * La aprobación de una liquidación del Fondo de actividades, dentro de la transacción de quien llama (separada de `activity-fund-payout.service.ts` en el
 * Sprint 5.19a2). Como en las campañas (`payout-approval.ts`), hay **un solo camino** con dos puertas:
 *
 * - **Firmada** (`approveSignedFundInTx`): las firmas que pide la entidad, sobre el importe, el destino escrito y la cuenta.
 * - **Entrega automática** (`approveAutoFundInTx`, decisión 148): sin firmas, solo para una liquidación nacida como automática (`autoDeliveredAt`) y solo si
 *   el cobro más antiguo de sus repartos ha llegado a su día 85. La base de datos lo vuelve a exigir al aprobar.
 *
 * Lo demás no se salta nunca: documentos verificados, cuenta destino, sin suspensión, cada comercio sigue teniendo su parte en el Fondo, cada cobro está
 * dentro de su ventana y ningún cobro se reparte por encima de lo cobrado.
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

type Gate = { kind: 'SIGNED'; signatureSecret: string } | { kind: 'AUTO'; replacedPayoutId: number | null };
/** Por qué puerta ha pasado, con lo que cada una deja para el final: el modo de firma evaluado, o a qué liquidación sustituye. */
type Door = { kind: 'SIGNED'; mode: SignatureMode } | { kind: 'AUTO'; replacedPayoutId: number | null };

/** Lo que se firma de una liquidación del Fondo tal como está guardada: la misma huella para preguntar si ya tiene sus firmas y para aprobarla con ellas. */
const signatureTargetOf = (signatureSecret: string, payout: Parameters<typeof activityFundTargetDigest>[1], account: string | null) =>
  ({ organizationId: payout.organizationId, targetType: 'ACTIVITY_FUND_PAYOUT', targetId: payout.id, targetDigest: activityFundTargetDigest(signatureSecret, payout, account) }) as const;

/**
 * ¿Tiene ya esta liquidación del Fondo todas las firmas que exige su entidad, válidas para lo que dice? Lo pregunta la entrega automática, con la fila ya
 * bloqueada, antes de anularla: lo firmado manda y entonces sale como firmada. No aprueba nada.
 */
export async function fundSignedApprovalReady(tx: Db, payoutId: number, signatureSecret: string): Promise<boolean> {
  const payout = await tx.activityFundPayout.findUniqueOrThrow({ where: { id: payoutId }, include: { signatures: true, splits: { select: { sponsorId: true, amountCents: true } }, organization: { select: { paycometSplitId: true } } } });
  if (payout.status !== 'PENDING_DOUBLE_CHECK' || payout.signatures.length === 0 || payout.autoDeliveredAt !== null) return false;
  return (await evaluateDoubleCheck(tx, signatureSecret, signatureTargetOf(signatureSecret, payout, payout.organization.paycometSplitId), payout.signatures)).complete;
}

/** Aprueba con las firmas que exige la entidad. Una liquidación nacida como entrega automática no se aprueba por aquí. */
export const approveSignedFundInTx = (tx: Db, payoutId: number, signatureSecret: string, now: Date): Promise<{ approved: boolean }> => approveInTx(tx, payoutId, { kind: 'SIGNED', signatureSecret }, now);

/**
 * Aprueba sin firmas una entrega automática a la que ya le toca. Si no le toca, lanza `AUTO_NOT_DUE` y no se mueve nada. `replacedPayoutId`: la liquidación
 * que esperaba firmas y a la que sustituye, para su auditoría.
 */
export const approveAutoFundInTx = (tx: Db, payoutId: number, now: Date, replacedPayoutId: number | null = null): Promise<{ approved: boolean }> => approveInTx(tx, payoutId, { kind: 'AUTO', replacedPayoutId }, now);

async function approveInTx(tx: Db, payoutId: number, gate: Gate, now: Date): Promise<{ approved: boolean }> {
  // Primero las campañas de los cobros de cada reparto, en orden de id: son las filas que bloquean los contracargos (`applyChargebackInTx`,
  // `movedPayinLines`) y el paso de la bolsa al Fondo. Así una aprobación y un contracargo simultáneos se ordenan y nunca leen los dos el mismo saldo
  // del Fondo (auditoría financiera del 4.2f, B1). Después, la fila de la entidad (frente a una petición nueva) y la de la liquidación.
  const { organizationId, splits: planned } = await tx.activityFundPayout.findUniqueOrThrow({ where: { id: payoutId }, select: { organizationId: true, splits: { select: { contribution: { select: { initiativeId: true } } } } } });
  await lockInitiativesInOrder(tx, planned.map((split) => split.contribution.initiativeId), now);
  const organization = await tx.organization.update({ where: { id: organizationId }, data: { updatedAt: now }, select: { kybStatus: true, archivedAt: true, paycometSplitId: true, generalEmail: true, contentLocale: true } });
  const payout = await tx.activityFundPayout.update({
    where: { id: payoutId },
    data: { amountCents: { increment: 0 } },
    include: { signatures: true, splits: { include: { contribution: { select: { id: true, status: true, createdAt: true, totalChargedCents: true, paycometOrder: true, paycometAuthCode: true } } } } }
  });
  if (payout.status !== 'PENDING_DOUBLE_CHECK') return { approved: false };
  const account = organization.paycometSplitId;

  // La puerta: lo único que cambia entre una liquidación firmada y una entrega automática.
  let door: Door;
  if (gate.kind === 'SIGNED') {
    // Una entrega automática no lleva destino escrito ni admite firmas: no hay nada que firmar en ella.
    if (payout.autoDeliveredAt !== null) throw new ActivityFundError('WRONG_STATUS');
    const doubleCheck = await evaluateDoubleCheck(tx, gate.signatureSecret, signatureTargetOf(gate.signatureSecret, payout, account), payout.signatures);
    if (!doubleCheck.complete) throw new FundSignaturesRejectedError(organizationId, doubleCheck.invalid.map((entry) => entry.reason));
    door = { kind: 'SIGNED', mode: doubleCheck.mode };
  } else {
    // Sin firmas solo sale el dinero de una liquidación nacida como automática y cuando el plazo de PAYCOMET está a punto de vencer (decisión 148).
    if (payout.autoDeliveredAt === null) throw new ActivityFundError('WRONG_STATUS');
    const dueAt = autoDeliveryDueAt(payout.splits.map((split) => ({ chargedAt: split.contribution.createdAt, availableCents: split.amountCents })));
    if (!autoDeliveryIsDue(dueAt, now)) throw new ActivityFundError('AUTO_NOT_DUE');
    door = gate;
  }

  if (organization.kybStatus !== 'VERIFIED' || organization.archivedAt) throw new ActivityFundError('KYB_NOT_VERIFIED');
  if (!account) throw new ActivityFundError('DESTINATION_ACCOUNT_MISSING');
  // Suspendida la entidad (condiciones §15.2), no sale dinero hacia ella salvo que el Super-Admin deje liquidar el Fondo (decisión 100); las firmas siguen valiendo.
  if (await findFundBlockingSuspension(tx, organizationId)) throw new ActivityFundError('ENTITY_SUSPENDED');

  const total = payout.splits.reduce((sum, split) => sum + split.amountCents, 0);
  if (total !== payout.amountCents) throw new ActivityFundError('FUND_CHANGED');
  const used = await splitUsageOf(tx, payout.splits.map((split) => split.contributionId), payoutId);
  for (const split of payout.splits) {
    const { contribution } = split;
    const { balanceCents } = await getAccountBalance(tx, 'ORG_ACTIVITY_FUND', { organizationId, sponsorId: split.sponsorId });
    const capacity = contribution.totalChargedCents - (used.get(contribution.id) ?? 0);
    const usable = contribution.status === 'COMPLETED' && contribution.paycometOrder !== null && contribution.paycometAuthCode !== null;
    if (!usable || balanceCents < split.amountCents || capacity < split.amountCents) throw new ActivityFundError('FUND_CHANGED');
    if (!withinSplitWindow(contribution.createdAt, now)) throw new ActivityFundError('WINDOW_EXPIRED');
  }

  const lines: JournalLine[] = payout.splits.map((split) => ({ account: 'ORG_ACTIVITY_FUND', direction: 'DEBIT', amountCents: split.amountCents, organizationId, sponsorId: split.sponsorId }));
  lines.push({ account: 'ORG_PAYABLE', direction: 'CREDIT', amountCents: payout.amountCents, organizationId });
  await postJournal(tx, {
    idempotencyKey: `fund:payout-approval:${payoutId}`,
    kind: 'ACTIVITY_FUND_PAYOUT_APPROVAL',
    description: door.kind === 'SIGNED' ? `Liquidación ${payoutId} del Fondo de actividades aprobada con doble firma` : `Entrega automática ${payoutId} del Fondo de actividades, sin firmas, a cinco días o menos del final del plazo de PAYCOMET`,
    organizationId,
    occurredAt: now,
    createdById: 'system',
    lines
  });
  await tx.activityFundPayout.update({ where: { id: payoutId }, data: { status: 'APPROVED', approvedAt: now, destinationSplitId: account } });
  const audit = { actorType: 'SYSTEM' as const, organizationId, targetType: 'ActivityFundPayout', targetId: String(payoutId) };
  if (door.kind === 'SIGNED') {
    // Con firma única, cada liberación de dinero se avisa al email general de la entidad, si lo tiene (Sprint 5.19, decisión 37).
    const generalEmailNotified = await queueReleaseNotice(tx, {
      kind: 'FUND',
      mode: door.mode,
      organizationId,
      generalEmail: organization.generalEmail,
      locale: organization.contentLocale,
      payoutId,
      amountCents: payout.amountCents,
      signerUserIds: payout.signatures.map((signature) => signature.signerUserId)
    });
    await tx.auditLog.create({ data: { ...audit, action: 'activity_fund.payout_approved', metadataJson: { amountCents: payout.amountCents, splits: payout.splits.length, signatureMode: door.mode, generalEmailNotified } } });
  } else {
    // Nadie de la entidad la ha aprobado: se avisa ya, en esta misma transacción, a quienes firman y al email general, antes de que PAYCOMET termine de enviar.
    const generalEmailNotified = await queueAutoDeliveryNotices(tx, { kind: 'FUND', organizationId, generalEmail: organization.generalEmail, locale: organization.contentLocale, payoutId, amountCents: payout.amountCents });
    await tx.auditLog.create({ data: { ...audit, action: 'activity_fund.auto_delivered', metadataJson: { amountCents: payout.amountCents, splits: payout.splits.length, generalEmailNotified, replacedPayoutId: door.replacedPayoutId } } });
  }
  return { approved: true };
}
