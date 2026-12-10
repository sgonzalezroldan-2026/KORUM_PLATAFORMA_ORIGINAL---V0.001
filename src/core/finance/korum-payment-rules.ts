import { z } from 'zod';
import type { EntityPaymentPurpose } from '@/generated/prisma/enums';
import { explanationIsUnsafe, explanationLength, explanationSchema, normalizeExplanation } from './chargeback-review-rules';
import type { JournalLine } from './ledger-accounts';
import { assertSafeCents } from './money';
import { vatOnTopOf } from './vat';

/**
 * Pagar a KORUM desde el panel algo que no es una deuda (Sprint 5.20c4, decisiones 198 y 232 a 234). Funciones puras: importes, a qué va lo cobrado y asientos.
 * Mismo pedido `KE` y mismo camino que un pago de deuda (Sprint 5.20c2): devolución de lo que sobra y contracargo.
 *
 * - **Aportación voluntaria (decisión 232):** sin IVA ni factura, como la de las familias (decisión 22): voluntaria, de importe libre (de 5 € a 10.000 €) y sin
 *   ninguna ventaja a cambio. Ingreso de KORUM fuera de las seis fuentes (`KORUM_REVENUE_ENTITY_SUPPORT`). Nunca «donación»: KORUM es una empresa.
 * - **Servicio pedido (decisiones 233 y 234):** el Super-Admin escribe el concepto y el importe sin IVA (de 1 € a 100.000 €) y el 21 % va encima (`vatOnTopOf`). Se
 *   paga entero. Base a `KORUM_REVENUE_SERVICES`, cuota a `TAX_PAYABLE_VAT`, con su factura completa al cobrarse. No es una deuda.
 * - **Lo que no se puede aplicar se devuelve entero:** un servicio ya pagado o retirado mientras se pagaba, o una entidad ya cerrada al confirmarse el cobro.
 * - **La comisión de PAYCOMET** de estos cobros la asume KORUM, como la de los pagos de deuda (decisión 195).
 */

/** Aportación voluntaria: de 5 € (como una donación) a 10.000 € por pago, como tope contra una errata (decisión 232). */
export const KORUM_SUPPORT_MIN_CENTS = 500;
export const KORUM_SUPPORT_MAX_CENTS = 1_000_000;
/** Servicio pedido, sin IVA: de 1 € a 100.000 €. La base de datos lo comprueba igual. */
export const SERVICE_BASE_MIN_CENTS = 100;
export const SERVICE_BASE_MAX_CENTS = 10_000_000;
/** Concepto de un servicio: de 3 a 200 caracteres, en una línea, sin datos personales (va en la factura y en los emails). */
export const SERVICE_CONCEPT_MIN = 3;
export const SERVICE_CONCEPT_MAX = 200;

/** Referencia de un servicio pedido, la que ven la entidad y la consola. */
export const serviceReference = (id: number): string => `SV-${id}`;

export interface ServiceAmounts {
  baseCents: number;
  vatCents: number;
  totalCents: number;
}

/** El IVA del 21 % encima de la base, redondeado al céntimo (decisión 233). Lo mismo que exige la base de datos. */
export function serviceAmounts(baseCents: number): ServiceAmounts {
  assertSafeCents(baseCents, 'base del servicio');
  if (baseCents < SERVICE_BASE_MIN_CENTS || baseCents > SERVICE_BASE_MAX_CENTS) throw new RangeError('La base del servicio va de 1 € a 100.000 €.');
  const vatCents = vatOnTopOf(baseCents);
  return { baseCents, vatCents, totalCents: baseCents + vatCents };
}

export type SupportAmountError = 'BELOW_MINIMUM' | 'ABOVE_MAXIMUM';

/** ¿Se puede aportar `amountCents`? De 5 € a 10.000 €, en céntimos enteros. */
export function supportAmountError(amountCents: number): SupportAmountError | null {
  if (!Number.isSafeInteger(amountCents) || amountCents < KORUM_SUPPORT_MIN_CENTS) return 'BELOW_MINIMUM';
  if (amountCents > KORUM_SUPPORT_MAX_CENTS) return 'ABOVE_MAXIMUM';
  return null;
}

/** A qué va un cobro: lo que se aplica (a KORUM) y lo que sobra (se devuelve entero). En un servicio, lo aplicado lleva su base y su cuota. */
export interface KorumPaymentAllocation {
  appliedCents: number;
  excessCents: number;
  baseCents: number;
  vatCents: number;
}

/**
 * Un cobro de una aportación o de un servicio. Se aplica entero si aún se puede (`payable`): la aportación, con la entidad abierta; el servicio, si sigue pendiente,
 * con la entidad abierta y por su total exacto. Si no, todo se devuelve.
 */
export function allocateKorumPayment(purpose: Exclude<EntityPaymentPurpose, 'DEBT'>, amountCents: number, payable: boolean, service?: ServiceAmounts): KorumPaymentAllocation {
  assertSafeCents(amountCents, 'pago a KORUM');
  if (!payable) return { appliedCents: 0, excessCents: amountCents, baseCents: 0, vatCents: 0 };
  if (purpose === 'VOLUNTARY') return { appliedCents: amountCents, excessCents: 0, baseCents: amountCents, vatCents: 0 };
  if (!service || service.totalCents !== amountCents) return { appliedCents: 0, excessCents: amountCents, baseCents: 0, vatCents: 0 };
  return { appliedCents: amountCents, excessCents: 0, baseCents: service.baseCents, vatCents: service.vatCents };
}

const REVENUE_ACCOUNT = { VOLUNTARY: 'KORUM_REVENUE_ENTITY_SUPPORT', SERVICE: 'KORUM_REVENUE_SERVICES' } as const;

/** Lo que se ingresa: la aportación entera, o la base del servicio y su cuota detrás. */
function revenueLines(purpose: Exclude<EntityPaymentPurpose, 'DEBT'>, organizationId: string, allocation: Pick<KorumPaymentAllocation, 'baseCents' | 'vatCents'>, direction: 'DEBIT' | 'CREDIT'): JournalLine[] {
  const lines: JournalLine[] = [];
  if (allocation.baseCents > 0) lines.push({ account: REVENUE_ACCOUNT[purpose], direction, amountCents: allocation.baseCents, organizationId });
  if (allocation.vatCents > 0) lines.push({ account: 'TAX_PAYABLE_VAT', direction, amountCents: allocation.vatCents, organizationId });
  return lines;
}

/** El cobro: entra en PAYCOMET, se ingresa lo aplicado y lo que sobra queda por devolver. Sin campaña: es de la entidad. */
export function korumPaymentLines(purpose: Exclude<EntityPaymentPurpose, 'DEBT'>, organizationId: string, amountCents: number, allocation: KorumPaymentAllocation): JournalLine[] {
  if (allocation.appliedCents + allocation.excessCents !== amountCents || allocation.baseCents + allocation.vatCents !== allocation.appliedCents) {
    throw new RangeError('El reparto del pago a KORUM no cuadra con lo cobrado.');
  }
  const lines: JournalLine[] = [{ account: 'PSP_CLEARING', direction: 'DEBIT', amountCents, organizationId }, ...revenueLines(purpose, organizationId, allocation, 'CREDIT')];
  if (allocation.excessCents > 0) lines.push({ account: 'REFUNDS_PAYABLE', direction: 'CREDIT', amountCents: allocation.excessCents, organizationId });
  return lines;
}

/**
 * El contracargo de una aportación o del pago de un servicio: el banco retira de PAYCOMET lo cobrado (`chargedBackCents`). KORUM deshace su ingreso (base y cuota;
 * en un servicio, con su rectificativa); lo que sobraba y no se había devuelto ya no se devuelve; lo que sobraba y ya se había devuelto lo pierde KORUM
 * (`lostRefundCents`: salió dos veces), salvo que el banco retire solo lo que quedaba tras esa devolución.
 */
export function korumPaymentChargebackLines(
  purpose: Exclude<EntityPaymentPurpose, 'DEBT'>,
  organizationId: string,
  input: { chargedBackCents: number; applied: Pick<KorumPaymentAllocation, 'baseCents' | 'vatCents'>; excessPendingCents: number; lostRefundCents: number }
): JournalLine[] {
  const appliedCents = input.applied.baseCents + input.applied.vatCents;
  if (appliedCents + input.excessPendingCents + input.lostRefundCents !== input.chargedBackCents) throw new RangeError('El contracargo del pago a KORUM no cuadra con lo cobrado.');
  const lines = revenueLines(purpose, organizationId, input.applied, 'DEBIT');
  if (input.excessPendingCents > 0) lines.push({ account: 'REFUNDS_PAYABLE', direction: 'DEBIT', amountCents: input.excessPendingCents, organizationId });
  if (input.lostRefundCents > 0) lines.push({ account: 'CHARGEBACK_LOSSES', direction: 'DEBIT', amountCents: input.lostRefundCents, organizationId });
  lines.push({ account: 'PSP_CLEARING', direction: 'CREDIT', amountCents: input.chargedBackCents, organizationId });
  return lines;
}

/** El concepto de un servicio: en una línea, de 3 a 200 caracteres y sin datos personales ni enlaces (va en la factura y en los emails). */
export const serviceConceptSchema = z
  .string()
  .transform((value) => normalizeExplanation(value).replace(/\s+/g, ' ').trim())
  .refine((value) => explanationLength(value) >= SERVICE_CONCEPT_MIN && explanationLength(value) <= SERVICE_CONCEPT_MAX, { message: 'LENGTH' })
  .refine((value) => !explanationIsUnsafe(value), { message: 'PERSONAL_DATA' });

/** Lo que manda la consola al pedir un servicio: el concepto y la base sin IVA, en céntimos. */
export const serviceRequestSchema = z.object({ concept: serviceConceptSchema, baseCents: z.number().int().min(SERVICE_BASE_MIN_CENTS).max(SERVICE_BASE_MAX_CENTS) }).strict();

/** La explicación al retirarlo, que recibe la entidad: como la de los contracargos, pero hasta 1.000 caracteres (lo que guarda la base de datos). */
export const SERVICE_WITHDRAW_EXPLANATION_MAX = 1000;
export const serviceWithdrawSchema = z
  .object({ explanation: explanationSchema.refine((value) => explanationLength(value) <= SERVICE_WITHDRAW_EXPLANATION_MAX, { message: 'LENGTH' }) })
  .strict();
