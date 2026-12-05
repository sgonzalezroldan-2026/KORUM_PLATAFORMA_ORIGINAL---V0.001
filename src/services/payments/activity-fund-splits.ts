import { postJournal } from '@/core/finance/ledger.service';
import { splitTransferLines } from '@/core/finance/payment-journals';
import { assertVerifiedSuperadmin, revalidateActor, type VerifiedSuperadminActor } from '@/core/security/verified-actor';
import { ActivityFundError } from '@/core/sponsors/activity-fund-rules';
import { inTransaction, type Db } from '@/lib/db';

/**
 * El rastro de cada reparto de una liquidación del Fondo de actividades (separado de `activity-fund-payout.service.ts` en el Sprint 5.19, Regla 04 §3):
 * marcarlo como hecho con su asiento, y resolver a mano el que quedó con resultado desconocido.
 */

/** Marca hecho un reparto enviado, con el asiento de lo que se envió: lo que sale con ese comercio menos lo que se quedó para la deuda (Sprint 5.20c2b). */
export async function recordFundSplitDone(db: Db, split: { id: number; payoutId: number; amountCents: number; debtCents: number; contributionId: number }, organizationId: string, splitAuthCode: string, now: Date): Promise<boolean> {
  return inTransaction(db, async (tx) => {
    const { count } = await tx.activityFundSplit.updateMany({ where: { id: split.id, status: 'SENDING' }, data: { status: 'DONE', splitAuthCode, executedAt: now, errorMessage: null } });
    if (count === 0) return false;
    await postJournal(tx, {
      organizationId,
      contributionId: split.contributionId,
      idempotencyKey: `fund:split:${split.id}`,
      kind: 'SPLIT_PAYOUT_ORGANIZATION',
      description: `Reparto a la entidad del Fondo de actividades desde el cobro ${split.contributionId}`,
      paycometReference: splitAuthCode,
      occurredAt: now,
      createdById: 'system',
      lines: splitTransferLines(organizationId, split.amountCents - split.debtCents)
    });
    return true;
  });
}

/**
 * Resuelve un reparto del Fondo de resultado desconocido, cuando el Super-Admin ya ha comprobado en Paycomet qué pasó: con `splitAuthCode` se hizo; con
 * `null`, no se hizo y vuelve a estar pendiente. Solo si sigue en `SENDING`: dos resoluciones cruzadas no pueden pagar dos veces.
 */
export async function resolveUnknownFundSplit(db: Db, actor: VerifiedSuperadminActor, splitId: number, resolution: { splitAuthCode: string | null }, now: Date = new Date()): Promise<void> {
  assertVerifiedSuperadmin(actor, 'activity_fund.resolve_unknown_split', now);
  const code = resolution.splitAuthCode;
  if (code !== null && code.trim() === '') throw new RangeError('El código de autorización del reparto no puede estar vacío');
  const split = await db.activityFundSplit.findUniqueOrThrow({ where: { id: splitId }, include: { payout: { select: { organizationId: true } } } });
  await inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'activity_fund.resolve_unknown_split', now);
    const applied =
      code !== null
        ? await recordFundSplitDone(tx, split, split.payout.organizationId, code, now)
        : (await tx.activityFundSplit.updateMany({ where: { id: splitId, status: 'SENDING' }, data: { status: 'PENDING', errorMessage: null } })).count === 1;
    if (!applied) throw new ActivityFundError('WRONG_STATUS');
    await tx.auditLog.create({
      data: { actorType: 'USER', actorUserId: actor.userId, organizationId: split.payout.organizationId, action: 'activity_fund.split_resolved', targetType: 'ActivityFundSplit', targetId: String(splitId), metadataJson: { done: code !== null, amountCents: split.amountCents - split.debtCents } }
    });
  });
}
