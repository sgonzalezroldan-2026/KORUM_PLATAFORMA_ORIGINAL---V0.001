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

/**
 * Justificante de un pago de deuda desde el panel (decisión 188): cuánto se pagó, a qué deudas fue, lo que queda y, si sobraba algo porque otro pago o una
 * liquidación se cruzaron, que se devuelve entero. A quienes firman (la otra persona firmante se entera así) y al email general. Sin datos de la tarjeta.
 */
export async function queueDebtPaymentNotice(
  tx: Db,
  payment: { id: number; organizationId: string; paycometOrder: string; method: 'CARD' | 'BIZUM'; amountCents: number; appliedCents: number; excessCents: number; allocations: { debtId: number; cents: number }[] }
): Promise<void> {
  const remaining = await tx.entityDebt.aggregate({ where: { organizationId: payment.organizationId, settledAt: null }, _sum: { outstandingCents: true } });
  await notifyEntity(tx, payment.organizationId, 'debt.paymentReceived', `debt-payment:${payment.id}`, {
    paymentId: payment.id,
    order: payment.paycometOrder,
    method: payment.method,
    amountCents: payment.amountCents,
    appliedCents: payment.appliedCents,
    excessCents: payment.excessCents,
    outstandingCents: remaining._sum.outstandingCents ?? 0,
    debts: payment.allocations.map((allocation) => ({ debtId: allocation.debtId, cents: allocation.cents }))
  });
}

/** El banco de la entidad ha devuelto un pago de deuda (decisión 203): la deuda vuelve a como estaba, con su plazo, y se puede volver a pagar. */
export async function queueDebtPaymentChargebackNotice(
  tx: Db,
  payment: { id: number; organizationId: string; paycometOrder: string; amountCents: number; reversedCents: number; paidAt: Date; fullDeductionOff: boolean },
  now: Date
): Promise<void> {
  const remaining = await tx.entityDebt.aggregate({ where: { organizationId: payment.organizationId, settledAt: null }, _sum: { outstandingCents: true } });
  const overdue = await tx.entityDebt.count({ where: { organizationId: payment.organizationId, settledAt: null, publishBlockLiftedAt: null, dueAt: { lt: now } } });
  await notifyEntity(tx, payment.organizationId, 'debt.paymentChargedBack', `debt-payment:${payment.id}:chargeback`, {
    paymentId: payment.id,
    order: payment.paycometOrder,
    amountCents: payment.amountCents,
    reversedCents: payment.reversedCents,
    paidAt: payment.paidAt.toISOString(),
    outstandingCents: remaining._sum.outstandingCents ?? 0,
    ...(overdue > 0 ? { blocked: true } : {}),
    ...(payment.fullDeductionOff ? { fullDeductionOff: true } : {})
  });
}
