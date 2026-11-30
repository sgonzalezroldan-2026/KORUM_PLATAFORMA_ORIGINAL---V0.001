import { postJournal } from '@/core/finance/ledger.service';
import { splitTransferLines } from '@/core/finance/payment-journals';
import { assertVerifiedSuperadmin, revalidateActor, type VerifiedSuperadminActor } from '@/core/security/verified-actor';
import { inTransaction, type Db } from '@/lib/db';
import { PayoutNotAllowedError } from './payout-errors';

/**
 * El rastro de cada reparto de una liquidación de campaña (separado de `split-transfer.service.ts` en el Sprint 5.19, Regla 04 §3): marcarlo como hecho con su
 * asiento, y resolver a mano el que quedó con resultado desconocido.
 */

export async function recordSplitDone(
  db: Db,
  split: { id: number; payoutId: number; amountCents: number; contributionId: number },
  scope: { organizationId: string; initiativeId: number },
  splitAuthCode: string,
  now: Date
): Promise<boolean> {
  return inTransaction(db, async (tx) => {
    const { count } = await tx.escrowPayoutSplit.updateMany({ where: { id: split.id, status: 'SENDING' }, data: { status: 'DONE', splitAuthCode, executedAt: now, errorMessage: null } });
    if (count === 0) return false;
    // Todo envío va a la entidad (Sprint 5.19). Los asientos `SPLIT_PAYOUT_PROVIDER` del libro son de liquidaciones anteriores, hechas con el simulador.
    await postJournal(tx, {
      organizationId: scope.organizationId,
      initiativeId: scope.initiativeId,
      payoutId: split.payoutId,
      contributionId: split.contributionId,
      idempotencyKey: `payment:split:${split.id}`,
      kind: 'SPLIT_PAYOUT_ORGANIZATION',
      description: `Reparto a la entidad del cobro ${split.contributionId}`,
      paycometReference: splitAuthCode,
      occurredAt: now,
      createdById: 'system',
      lines: splitTransferLines(scope.organizationId, split.amountCents)
    });
    return true;
  });
}

/**
 * Resuelve un reparto de resultado desconocido, cuando una persona ya ha comprobado en Paycomet qué pasó: con `splitAuthCode` se hizo; con
 * `null`, no se hizo y vuelve a estar pendiente. Solo actúa si sigue en `SENDING`: dos resoluciones cruzadas no pueden pagar dos veces.
 * Solo un Super-Admin verificado (`VerifiedSuperadminActor`) puede resolverlo, como `resolveUnknownRefund`.
 */
export async function resolveUnknownSplit(db: Db, actor: VerifiedSuperadminActor, splitId: number, resolution: { splitAuthCode: string | null }, now: Date = new Date()): Promise<void> {
  assertVerifiedSuperadmin(actor, 'payout.resolve_unknown_split', now);
  const code = resolution.splitAuthCode;
  if (code !== null && code.trim() === '') throw new RangeError('El código de autorización del reparto no puede estar vacío');
  const split = await db.escrowPayoutSplit.findUniqueOrThrow({ where: { id: splitId }, include: { payout: { select: { organizationId: true, initiativeId: true, destinationType: true } } } });
  // Un reparto de una liquidación antigua hacia un proveedor no se resuelve aquí: se asentaría como enviado a la entidad. La migración del Sprint 5.19 no
  // deja que exista ninguna aprobada sin terminar; si alguien fabrica una, se rechaza igual que su envío.
  if (split.payout.destinationType !== 'ORGANIZATION') throw new PayoutNotAllowedError(split.payoutId, 'es de una liquidación hacia un proveedor, que ya no se envía', 'PROVIDER_UNAVAILABLE');
  await inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'payout.resolve_unknown_split', now);
    const applied = code !== null ? await recordSplitDone(tx, split, split.payout, code, now) : (await tx.escrowPayoutSplit.updateMany({ where: { id: splitId, status: 'SENDING' }, data: { status: 'PENDING', errorMessage: null } })).count === 1;
    if (!applied) throw new PayoutNotAllowedError(split.payoutId, `el reparto ${splitId} ya no tiene un resultado desconocido`);
    await tx.auditLog.create({
      data: {
        actorType: 'USER',
        actorUserId: actor.userId,
        organizationId: split.payout.organizationId,
        action: 'payout.split_resolved',
        targetType: 'EscrowPayoutSplit',
        targetId: String(splitId),
        metadataJson: { done: code !== null, amountCents: split.amountCents }
      }
    });
  });
}
