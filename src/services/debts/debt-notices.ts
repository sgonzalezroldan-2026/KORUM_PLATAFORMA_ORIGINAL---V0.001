import type { DebtNotice } from '@/core/finance/entity-debt-rules';
import { notifySigners } from '@/core/jobs/notify';
import type { Prisma } from '@/generated/prisma/client';
import type { EntityDebtOrigin } from '@/generated/prisma/enums';
import type { Db } from '@/lib/db';

/**
 * Avisos de las deudas de la entidad (Sprint 5.20c, decisión 190). Van a **quienes firman** y, si la entidad lo tiene, a su **email general** (sin botón de
 * entrar: lo puede leer alguien sin cuenta). Cada aviso sale una sola vez (su clave), en la transacción de quien lo pide: si esta se deshace, el aviso también.
 */

export const DEBT_NOTICE_TEMPLATE: Readonly<Record<DebtNotice['kind'], string>> = Object.freeze({
  CREATED: 'debt.created',
  REMINDER: 'debt.reminder',
  OVERDUE: 'debt.overdue',
  FULL: 'debt.fullCollection'
});

/** A quienes firman y al email general, con la misma clave. Devuelve cuántos mensajes se escribieron (0 si ya habían salido). */
async function notifyEntity(tx: Db, organizationId: string, templateKey: string, key: string, payload: Prisma.InputJsonObject): Promise<number> {
  let written = await notifySigners(tx, organizationId, templateKey, key, payload);
  const organization = await tx.organization.findUnique({ where: { id: organizationId }, select: { generalEmail: true, contentLocale: true } });
  if (organization?.generalEmail) {
    const { count } = await tx.outboxMessage.createMany({
      data: [{ idempotencyKey: `${templateKey}:general:${key}`, templateKey, locale: organization.contentLocale, toAddress: organization.generalEmail, organizationId, payloadJson: { ...payload, general: true } }],
      skipDuplicates: true
    });
    written += count;
  }
  return written;
}

export interface NoticeDebt {
  id: number;
  organizationId: string;
  initiativeId: number;
  origin: EntityDebtOrigin;
  outstandingCents: number;
  noticeAt: Date;
  dueAt: Date;
  publishBlockLiftedAt: Date | null;
}

/**
 * Al nacer, a los 15 días del aviso, 7 días y 1 día antes del plazo, al vencer y en el cobro entero: lo que debe, de dónde sale y hasta cuándo. Si la entidad
 * debe otra más antigua (`older`), el aviso no promete cuánto se descuenta: lo decide esa (decisión 191). Si el Super-Admin levantó el bloqueo de esta deuda
 * (`blockLifted`), no dice que no se pueda publicar.
 */
export async function queueDebtNotice(tx: Db, debt: NoticeDebt, notice: DebtNotice): Promise<number> {
  const older = await tx.entityDebt.count({
    where: { organizationId: debt.organizationId, settledAt: null, id: { not: debt.id }, OR: [{ noticeAt: { lt: debt.noticeAt } }, { noticeAt: debt.noticeAt, id: { lt: debt.id } }] }
  });
  return notifyEntity(tx, debt.organizationId, DEBT_NOTICE_TEMPLATE[notice.kind], notice.key, {
    debtId: debt.id,
    initiativeId: debt.initiativeId,
    origin: debt.origin,
    amountCents: debt.outstandingCents,
    dueAt: debt.dueAt.toISOString(),
    ...(notice.kind === 'REMINDER' ? { daysLeft: notice.daysLeft } : {}),
    ...(older > 0 ? { older: true } : {}),
    ...(debt.publishBlockLiftedAt !== null && (notice.kind === 'OVERDUE' || notice.kind === 'FULL') ? { blockLifted: true } : {})
  });
}

/**
 * Una liquidación aprobada ha descontado algo de las deudas de la entidad (decisión 191): cuánto, de qué campaña, lo que recibe la entidad y lo que le queda por
 * pagar. Sale al aprobarla, en su transacción, también cuando nadie firmó (entrega automática o cerrada por la deuda).
 */
export async function queueDebtCollectedNotice(tx: Db, input: { organizationId: string; initiativeId: number; payoutId: number; collectedCents: number; netPaidCents: number }): Promise<void> {
  const remaining = await tx.entityDebt.aggregate({ where: { organizationId: input.organizationId, settledAt: null }, _sum: { outstandingCents: true } });
  await notifyEntity(tx, input.organizationId, 'debt.collected', `payout:${input.payoutId}`, {
    initiativeId: input.initiativeId,
    payoutId: input.payoutId,
    collectedCents: input.collectedCents,
    netPaidCents: input.netPaidCents,
    outstandingCents: remaining._sum.outstandingCents ?? 0
  });
}

/** Lo que el Super-Admin ha cambiado en una deuda (decisiones 193 y 194). */
export type DebtAdjustmentNotice =
  | { kind: 'REDUCED'; amountCents: number; outstandingCents: number; writtenOff: boolean }
  | { kind: 'EXTENDED'; dueAt: Date }
  | { kind: 'BLOCK_LIFTED' };

/** A quienes firman y al email general, con la explicación del Super-Admin (sin datos personales: se comprueba al escribirla). */
export async function queueDebtAdjustedNotice(tx: Db, debt: { id: number; organizationId: string; initiativeId: number }, change: DebtAdjustmentNotice, explanation: string, at: Date): Promise<void> {
  await notifyEntity(tx, debt.organizationId, 'debt.adjusted', `debt:${debt.id}:${change.kind.toLowerCase()}:${at.getTime()}`, {
    debtId: debt.id,
    initiativeId: debt.initiativeId,
    change: change.kind,
    explanation,
    ...(change.kind === 'REDUCED' ? { amountCents: change.amountCents, outstandingCents: change.outstandingCents, writtenOff: change.writtenOff } : {}),
    ...(change.kind === 'EXTENDED' ? { dueAt: change.dueAt.toISOString() } : {})
  });
}
