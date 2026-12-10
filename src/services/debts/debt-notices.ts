import type { DebtNotice, DebtRules } from '@/core/finance/entity-debt-rules';
import { notifySigners } from '@/core/jobs/notify';
import { SIGNER_ROLES } from '@/core/security/double-check-evaluation';
import type { Prisma } from '@/generated/prisma/client';
import type { EntityBreachKind, EntityDebtOrigin } from '@/generated/prisma/enums';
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
export async function notifyEntity(tx: Db, organizationId: string, templateKey: string, key: string, payload: Prisma.InputJsonObject): Promise<number> {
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
 * (`blockLifted`), no dice que no se pueda publicar. Una deuda por incumplimiento (Sprint 5.20c3) dice al nacer su tipo y la explicación de KORUM (`breach`).
 */
export async function queueDebtNotice(tx: Db, debt: NoticeDebt, notice: DebtNotice, breach?: { kind: EntityBreachKind; explanation: string }): Promise<number> {
  // Lo reclamado tras un contracargo con la tasa de PAYCOMET (Sprint 5.20c3d, decisión 225): el aviso al nacer dice que la deuda la incluye, con su IVA y su factura.
  const claimFee =
    notice.kind === 'CREATED' && debt.origin === 'CHARGEBACK_CLAIM'
      ? ((await tx.entityDebt.findUnique({ where: { id: debt.id }, select: { chargebackCase: { select: { claimFeeCents: true } } } }))?.chargebackCase?.claimFeeCents ?? 0) > 0
      : false;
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
    ...(debt.publishBlockLiftedAt !== null && (notice.kind === 'OVERDUE' || notice.kind === 'FULL') ? { blockLifted: true } : {}),
    ...(breach && notice.kind === 'CREATED' ? { breachKind: breach.kind, explanation: breach.explanation } : {}),
    ...(claimFee ? { claimFee: true } : {})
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

/** Lo mismo al liquidar el Fondo de actividades (Sprint 5.20c2b): con su propia clave, que no choca con la de una liquidación de campaña del mismo número. */
export async function queueFundDebtCollectedNotice(tx: Db, input: { organizationId: string; fundPayoutId: number; collectedCents: number; netPaidCents: number }): Promise<void> {
  const remaining = await tx.entityDebt.aggregate({ where: { organizationId: input.organizationId, settledAt: null }, _sum: { outstandingCents: true } });
  await notifyEntity(tx, input.organizationId, 'debt.fundCollected', `fund-payout:${input.fundPayoutId}`, {
    fundPayoutId: input.fundPayoutId,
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
  payment: { id: number; organizationId: string; paycometOrder: string; amountCents: number; reversedCents: number; reviewOffsetCents: number; reviewPendingCents: number; paidAt: Date; fullDeductionOff: boolean },
  now: Date
): Promise<void> {
  const remaining = await tx.entityDebt.aggregate({ where: { organizationId: payment.organizationId, settledAt: null }, _sum: { outstandingCents: true } });
  const overdue = await tx.entityDebt.count({ where: { organizationId: payment.organizationId, settledAt: null, publishBlockLiftedAt: null, dueAt: { lt: now } } });
  await notifyEntity(tx, payment.organizationId, 'debt.paymentChargedBack', `debt-payment:${payment.id}:chargeback`, {
    paymentId: payment.id,
    order: payment.paycometOrder,
    amountCents: payment.amountCents,
    reversedCents: payment.reversedCents,
    ...(payment.reviewOffsetCents > 0 ? { reviewOffsetCents: payment.reviewOffsetCents, reviewPendingCents: payment.reviewPendingCents } : {}),
    paidAt: payment.paidAt.toISOString(),
    outstandingCents: remaining._sum.outstandingCents ?? 0,
    ...(overdue > 0 ? { blocked: true } : {}),
    ...(payment.fullDeductionOff ? { fullDeductionOff: true } : {})
  });
}

/**
 * KORUM ha dejado a la entidad unos umbrales de deuda **más exigentes** que los que se le aplicaban (decisión 209): los de antes y los de ahora, cuáles endurecen,
 * desde cuándo valen y el motivo del Super-Admin (sin datos personales: se comprueba al escribirlo). Si solo mejoran, no se llama. Los generales, más abajo.
 */
export async function queueDebtRulesChangedNotice(
  tx: Db,
  organizationId: string,
  change: { before: DebtRules; after: DebtRules; stricter: (keyof DebtRules)[]; own: boolean; explanation: string },
  at: Date
): Promise<number> {
  return notifyEntity(tx, organizationId, 'debt.rulesChanged', `debt-rules:${organizationId}:${at.getTime()}`, {
    before: { ...change.before },
    after: { ...change.after },
    stricter: [...change.stricter],
    own: change.own,
    explanation: change.explanation
  });
}

/**
 * KORUM ha endurecido los umbrales **generales** de las deudas (decisión 210): el mismo aviso que con los propios (`debt.rulesChanged` con `globalRules`) a quienes
 * firman y al email general de cada entidad que los sigue (sin umbrales propios, que van los cinco o ninguno, y sin archivar). Se escribe en dos lecturas y una
 * escritura, no una por entidad, dentro de la transacción de quien los guarda: con muchas entidades no la alarga. Devuelve a cuántas entidades se avisa y cuántos
 * mensajes se escribieron.
 */
export async function queueGlobalDebtRulesNotice(
  tx: Db,
  change: { before: DebtRules; after: DebtRules; stricter: (keyof DebtRules)[]; explanation: string },
  at: Date
): Promise<{ organizations: number; queued: number }> {
  const templateKey = 'debt.rulesChanged';
  const key = `debt-rules:global:${at.getTime()}`;
  const payload: Prisma.InputJsonObject = { before: { ...change.before }, after: { ...change.after }, stricter: [...change.stricter], own: false, globalRules: true, explanation: change.explanation };
  // Una detrás de otra: dentro de una transacción solo hay una conexión.
  const organizations = await tx.organization.findMany({ where: { archivedAt: null, debtTermDays: null }, select: { id: true, generalEmail: true, contentLocale: true }, orderBy: { id: 'asc' } });
  if (organizations.length === 0) return { organizations: 0, queued: 0 };
  const ids = organizations.map((organization) => organization.id);
  const signers = await tx.organizationMember.findMany({
    where: { organizationId: { in: ids }, role: { in: [...SIGNER_ROLES] }, user: { gdprAnonymizedAt: null, isSuperadmin: false } },
    select: { organizationId: true, userId: true, user: { select: { email: true, locale: true } } }
  });
  const data: Prisma.OutboxMessageCreateManyInput[] = [
    ...signers.map((signer) => ({ idempotencyKey: `${templateKey}:${key}:${signer.organizationId}:${signer.userId}`, templateKey, locale: signer.user.locale, toAddress: signer.user.email, userId: signer.userId, organizationId: signer.organizationId, payloadJson: payload })),
    ...organizations.flatMap((organization) =>
      organization.generalEmail
        ? [{ idempotencyKey: `${templateKey}:general:${key}:${organization.id}`, templateKey, locale: organization.contentLocale, toAddress: organization.generalEmail, organizationId: organization.id, payloadJson: { ...payload, general: true } }]
        : []
    )
  ];
  if (data.length === 0) return { organizations: organizations.length, queued: 0 };
  const { count } = await tx.outboxMessage.createMany({ data, skipDuplicates: true });
  return { organizations: organizations.length, queued: count };
}

/** La revisión de un contracargo cerrado y la deuda que nació de él (Sprint 5.20c3c, N35). */
export interface ReviewNoticeTarget {
  reviewId: number;
  caseId: number;
  debtId: number;
  organizationId: string;
  initiativeId: number;
}

/**
 * El resultado de volver a revisar un contracargo que se reclamó a la entidad (condiciones para entidades §7.4): se mantiene o a su favor, con la explicación
 * de KORUM (sin datos personales: se comprueba al escribirla); a su favor, lo que se perdona, lo que KORUM le devolverá por transferencia a su cuenta verificada
 * y lo que queda de sus deudas. Devuelve cuántos mensajes se escribieron.
 */
export async function queueCaseReviewedNotice(
  tx: Db,
  target: ReviewNoticeTarget,
  result: {
    outcome: 'UPHELD' | 'IN_FAVOR';
    explanation: string;
    forgivenCents: number;
    returnCents: number;
    outstandingCents: number;
    fullDeductionOff: boolean;
    /** Desde el Sprint 5.20c3d: el último día para la transferencia (decisión 227) y la comisión de PAYCOMET que se rectifica (decisión 225). */
    returnDueDate?: string;
    feeReversedCents?: number;
  }
): Promise<number> {
  const remaining = await tx.entityDebt.aggregate({ where: { organizationId: target.organizationId, settledAt: null }, _sum: { outstandingCents: true } });
  return notifyEntity(tx, target.organizationId, 'chargeback.caseReviewed', `chargeback-review:${target.reviewId}`, {
    caseId: target.caseId,
    debtId: target.debtId,
    initiativeId: target.initiativeId,
    outcome: result.outcome,
    explanation: result.explanation,
    forgivenCents: result.forgivenCents,
    returnCents: result.returnCents,
    debtOutstandingCents: result.outstandingCents,
    outstandingCents: remaining._sum.outstandingCents ?? 0,
    ...(result.fullDeductionOff ? { fullDeductionOff: true } : {}),
    ...(result.returnDueDate ? { returnDueDate: result.returnDueDate } : {}),
    ...(result.feeReversedCents ? { feeReversedCents: result.feeReversedCents } : {})
  });
}

/**
 * KORUM ha hecho la transferencia de lo que la entidad pagó de una deuda revisada a su favor: cuánto y con qué referencia se verá en su banco y, si su banco ya
 * le devolvió una parte de esos pagos (un contracargo de un pago de esa deuda), lo que había que devolver y esa parte, para que cuadre lo que ve.
 */
export async function queueReviewReturnSentNotice(
  tx: Db,
  target: ReviewNoticeTarget,
  transfer: { amountCents: number; returnCents: number; offsetCents: number; reference: string }
): Promise<number> {
  return notifyEntity(tx, target.organizationId, 'chargeback.reviewReturnSent', `chargeback-review:${target.reviewId}:returned`, {
    caseId: target.caseId,
    debtId: target.debtId,
    initiativeId: target.initiativeId,
    amountCents: transfer.amountCents,
    returnCents: transfer.returnCents,
    ...(transfer.offsetCents > 0 ? { offsetCents: transfer.offsetCents } : {}),
    reference: transfer.reference
  });
}
