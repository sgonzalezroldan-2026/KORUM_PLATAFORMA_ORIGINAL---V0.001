import { randomBytes } from 'node:crypto';
import type { EntityDebtOrigin } from '@/generated/prisma/enums';
import { allocateOldestFirst, DEBT_RECEIVABLE_ACCOUNT, oldestFirst, type DebtAllocation, type DebtReceivableAccount } from './entity-debt-rules';
import type { JournalLine } from './ledger-accounts';
import { assertSafeCents } from './money';

/**
 * La entidad paga lo que debe a KORUM desde su panel (Sprint 5.20c2, decisiones 188, 195, 201 y 203). Funciones puras: cuánto se puede pagar, a qué deudas va y
 * los asientos. Quien llama lee la base con las deudas bloqueadas y aquí solo se decide.
 *
 * - **Qué se paga (decisión 188):** una deuda o todas, entera o una parte, con tarjeta o Bizum a través de PAYCOMET. La comisión de PAYCOMET la asume KORUM:
 *   la entidad paga exactamente lo que debe, sin IVA ni factura nueva (un cargo ya lleva su IVA en su factura; lo reclamado tras un contracargo no lleva IVA).
 * - **Mínimo (decisión 201):** 5 € por pago, salvo que quede menos; entonces se paga lo que queda, entero.
 * - **Nunca más de lo que se debe:** al cobrarse se aplica lo que se debe en ese momento (de la más antigua a la más nueva, si se paga todo) y lo que sobre
 *   porque otro pago, una liquidación o una rebaja se cruzaron se devuelve entero al mismo medio de pago.
 * - **Contracargo (decisión 203):** si el banco de la entidad devuelve el pago, la deuda vuelve a como estaba, con su plazo; lo que sobraba y aún no se había
 *   devuelto ya no se devuelve (el banco lo retiró entero) y, si ya se había devuelto, lo pierde KORUM.
 */

/** Mínimo de un pago de deuda: 5 € (decisión 201). */
export const DEBT_PAYMENT_MIN_CENTS = 500;
/** Un pago empezado y sin respuesta de PAYCOMET bloquea otro de la misma entidad durante este tiempo: dos personas no pagan lo mismo a la vez sin saberlo. */
export const DEBT_PAYMENT_PENDING_MINUTES = 30;

/** Pedido de un pago de deuda: `KE` («entidad»), aleatorio y sin datos de nadie. `KD` es una donación. */
export const DEBT_PAYMENT_ORDER_PATTERN = /^KE[0-9A-F]{16}$/;
export const newDebtPaymentOrder = (): string => `KE${randomBytes(8).toString('hex').toUpperCase()}`;
export const isDebtPaymentOrder = (order: string): boolean => DEBT_PAYMENT_ORDER_PATTERN.test(order);

export type DebtPaymentAmountError = 'NOTHING_OWED' | 'BELOW_MINIMUM' | 'ABOVE_OUTSTANDING';

/** ¿Se puede pagar `amountCents` de lo que se debe hoy (`outstandingCents`, de una deuda o de todas)? */
export function debtPaymentAmountError(amountCents: number, outstandingCents: number): DebtPaymentAmountError | null {
  if (outstandingCents <= 0) return 'NOTHING_OWED';
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) return 'BELOW_MINIMUM';
  if (amountCents > outstandingCents) return 'ABOVE_OUTSTANDING';
  if (amountCents < DEBT_PAYMENT_MIN_CENTS && amountCents !== outstandingCents) return 'BELOW_MINIMUM';
  return null;
}

/** Lo mínimo que se puede pagar de lo que se debe: 5 €, o lo que quede si es menos. */
export const debtPaymentMinimum = (outstandingCents: number): number => Math.min(outstandingCents, DEBT_PAYMENT_MIN_CENTS);

export interface PayableDebt {
  id: number;
  origin: EntityDebtOrigin;
  outstandingCents: number;
  noticeAt: Date;
}

export interface DebtPaymentAllocation {
  allocations: DebtAllocation[];
  appliedCents: number;
  excessCents: number;
}

/**
 * A qué deudas va un pago cobrado: a la elegida (`debtId`) o, si se pagó todo (`null`), de la más antigua a la más nueva; nunca más de lo que se debe en ese
 * momento. Lo que sobra se devuelve. Una deuda elegida que ya no se debe deja todo el pago para devolver: no se pasa a otra deuda que nadie eligió pagar.
 * **Un pago de «todas» (N81, decisión 235)** baja solo las deudas que se enseñaron al pagar (`shownDebtIds`): una deuda nacida mientras se confirmaba el pago no
 * la eligió nadie y lo que sobre se devuelve. Un pago anterior a esa decisión no las guardó (lista vacía) y sigue bajando todas, como entonces.
 */
export function allocateDebtPayment(amountCents: number, debts: readonly PayableDebt[], debtId: number | null, shownDebtIds: readonly number[] = []): DebtPaymentAllocation {
  assertSafeCents(amountCents, 'pago de deuda');
  const shown = new Set(shownDebtIds);
  const chosen = (debt: PayableDebt) => (debtId === null ? shown.size === 0 || shown.has(debt.id) : debt.id === debtId);
  const live = oldestFirst(debts.filter((debt) => debt.outstandingCents > 0 && chosen(debt)));
  const { allocations, restCents } = allocateOldestFirst(amountCents, live);
  return { allocations, appliedCents: amountCents - restCents, excessCents: restCents };
}

/** Lo que queda por pagar tras un pago, para decirlo antes de pagar («Con este pago saldáis…» o «Os quedarán X €»). */
export const remainingAfterPayment = (outstandingCents: number, amountCents: number): number => Math.max(0, outstandingCents - amountCents);

/** Suma por cuenta de lo que salda un pago: cada origen tiene la suya. */
function byReceivable(allocations: DebtPaymentAllocation['allocations']): Map<DebtReceivableAccount, number> {
  const sums = new Map<DebtReceivableAccount, number>();
  for (const allocation of allocations) sums.set(DEBT_RECEIVABLE_ACCOUNT[allocation.origin], (sums.get(DEBT_RECEIVABLE_ACCOUNT[allocation.origin]) ?? 0) + allocation.cents);
  return sums;
}

/** El cobro de un pago de deuda: entra en PAYCOMET, salda lo que se debe y lo que sobra queda por devolver. Sin campaña: es de la entidad. */
export function debtPaymentLines(organizationId: string, amountCents: number, allocation: DebtPaymentAllocation): JournalLine[] {
  const lines: JournalLine[] = [{ account: 'PSP_CLEARING', direction: 'DEBIT', amountCents, organizationId }];
  for (const [account, cents] of byReceivable(allocation.allocations)) lines.push({ account, direction: 'CREDIT', amountCents: cents, organizationId });
  if (allocation.excessCents > 0) lines.push({ account: 'REFUNDS_PAYABLE', direction: 'CREDIT', amountCents: allocation.excessCents, organizationId });
  return lines;
}

/** La devolución de lo que sobró: sale de PAYCOMET hacia el medio de pago de la entidad. */
export function debtPaymentRefundLines(organizationId: string, excessCents: number): JournalLine[] {
  return [
    { account: 'REFUNDS_PAYABLE', direction: 'DEBIT', amountCents: excessCents, organizationId },
    { account: 'PSP_CLEARING', direction: 'CREDIT', amountCents: excessCents, organizationId }
  ];
}

/**
 * Lo que sobraba de un pago de deuda y PAYCOMET devolvió **después** de su contracargo (la devolución se había pedido antes de que llegara): el contracargo ya
 * lo dio por retirado por el banco, así que ese dinero salió dos veces y lo pierde KORUM, como cuando la devolución llega antes que el contracargo.
 */
export function debtPaymentRefundAfterChargebackLines(organizationId: string, excessCents: number): JournalLine[] {
  return [
    { account: 'CHARGEBACK_LOSSES', direction: 'DEBIT', amountCents: excessCents, organizationId },
    { account: 'PSP_CLEARING', direction: 'CREDIT', amountCents: excessCents, organizationId }
  ];
}

/**
 * El contracargo de un pago de deuda (decisión 203): el banco retira de PAYCOMET todo lo cobrado. Lo que bajó de las deudas vuelve a deberse; lo que sobraba y
 * no se había devuelto ya no se devuelve; lo que sobraba y ya se había devuelto lo pierde KORUM (salió dos veces). Con la entidad ya cerrada (`entityClosed`,
 * Sprint 5.20c3b, decisión 217) lo que bajó de las deudas no vuelve a deberse, porque una entidad cerrada no recibe deudas desde la plataforma: también lo
 * pierde KORUM. Lo que bajó de una deuda ya revisada a favor de la entidad y que KORUM aún no le ha transferido (`reviewOffsetCents`, Sprint 5.20c3c, N35) no
 * vuelve a deberse: baja lo que KORUM le tiene que transferir, porque ese dinero ya le vuelve por su banco. `reversed` lleva solo lo que vuelve a deberse.
 */
export function debtPaymentChargebackLines(
  organizationId: string,
  input: { amountCents: number; reversed: DebtPaymentAllocation['allocations']; excessPendingCents: number; excessRefundedCents: number; entityClosed: boolean; reviewOffsetCents?: number }
): JournalLine[] {
  const lines: JournalLine[] = [];
  const reviewOffsetCents = input.reviewOffsetCents ?? 0;
  if (!Number.isSafeInteger(reviewOffsetCents) || reviewOffsetCents < 0) throw new RangeError('Lo que baja de la transferencia de una revisión no es un importe válido.');
  if (reviewOffsetCents > 0) lines.push({ account: 'ORG_REVIEW_RETURNS_PAYABLE', direction: 'DEBIT', amountCents: reviewOffsetCents, organizationId });
  // Con la entidad ya cerrada (decisión 217) la deuda no vuelve: lo que pagó lo pierde KORUM, en la misma línea que lo que sobraba y ya se había devuelto.
  const reversedCents = input.reversed.reduce((total, part) => total + part.cents, 0);
  const lossCents = (input.entityClosed ? reversedCents : 0) + input.excessRefundedCents;
  if (!input.entityClosed) for (const [account, cents] of byReceivable(input.reversed)) lines.push({ account, direction: 'DEBIT', amountCents: cents, organizationId });
  if (input.excessPendingCents > 0) lines.push({ account: 'REFUNDS_PAYABLE', direction: 'DEBIT', amountCents: input.excessPendingCents, organizationId });
  if (lossCents > 0) lines.push({ account: 'CHARGEBACK_LOSSES', direction: 'DEBIT', amountCents: lossCents, organizationId });
  lines.push({ account: 'PSP_CLEARING', direction: 'CREDIT', amountCents: input.amountCents, organizationId });
  return lines;
}

/** Con lo que sobraba ya devuelto, ¿cuánto retira el banco y cuánto de esa devolución pierde KORUM? Mismo criterio en los dos caminos (pregunta 25 a PAYCOMET). */
export function chargebackSplit(payment: { amountCents: number; excessCents: number; excessRefundedAt: Date | null }, notifiedCents: number): { chargedBackCents: number; excessRefundedCents: number; lostRefundCents: number; excessPendingCents: number } {
  const excessRefundedCents = payment.excessRefundedAt !== null ? payment.excessCents : 0;
  // El banco puede retirar el pago entero (esa devolución la pierde KORUM) o solo lo que quedaba tras ella (no se pierde nada). Otro importe se revisa a mano.
  const netOfRefund = excessRefundedCents > 0 && notifiedCents === payment.amountCents - excessRefundedCents;
  return {
    chargedBackCents: netOfRefund ? payment.amountCents - excessRefundedCents : payment.amountCents,
    excessRefundedCents,
    lostRefundCents: netOfRefund ? 0 : excessRefundedCents,
    excessPendingCents: payment.excessCents - excessRefundedCents
  };
}

export type DebtVatNoteKey = 'vatInvoice' | 'vatClaimInvoice' | 'vatClaim' | 'vatPenalty' | 'vatPendingBreachInvoice' | 'vatPendingClaimInvoice' | 'vatPendingInvoice';

/**
 * La nota del IVA de una deuda, en Liquidaciones y antes de pagarla: con su factura, se cita (`number`); sin factura, lo reclamado tras un contracargo no lleva IVA
 * y una penalización tampoco; con la factura aún por emitir, se dice que llegará.
 */
export interface DebtVatNote {
  key: DebtVatNoteKey;
  number?: string;
}

export function debtVatNote(debt: { origin: EntityDebtOrigin; invoiced: boolean; invoiceNumber: string | null }): DebtVatNote {
  if (debt.invoiceNumber) return { key: debt.origin === 'CHARGEBACK_CLAIM' ? 'vatClaimInvoice' : 'vatInvoice', number: debt.invoiceNumber };
  if (!debt.invoiced) return { key: debt.origin === 'CHARGEBACK_CLAIM' ? 'vatClaim' : 'vatPenalty' };
  return { key: debt.origin === 'BREACH' ? 'vatPendingBreachInvoice' : debt.origin === 'CHARGEBACK_CLAIM' ? 'vatPendingClaimInvoice' : 'vatPendingInvoice' };
}
