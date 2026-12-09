import { z } from 'zod';
import type { EntityBreachKind, EntityBreachReason } from '@/generated/prisma/enums';
import { explanationSchema } from './chargeback-review-rules';
import type { InvoiceLineAmounts } from './invoice-lines';
import type { JournalLine } from './ledger-accounts';
import { assertSafeCents } from './money';
import { calculateBracketFeeCents, type BracketConfig } from './tco.service';
import { KORUM_VAT_BPS, splitVatIncluded } from './vat';

/**
 * Deuda por incumplimiento que pone el Super-Admin (Sprint 5.20c3, decisiones 196, 213 y 214; condiciones para entidades §6.1 y §7.6). Reglas puras, sin base de datos.
 *
 * - **Motivo**, de una lista cerrada: una campaña al 0 % cuyo dinero no fue al destino que declaró (`EXEMPT_PURPOSE_MISUSE`) u otro incumplimiento de las
 *   condiciones (`OTHER_BREACH`). Siempre de una iniciativa de la entidad ya cerrada (no recaudando), con una explicación que recibe la entidad.
 * - **Tipo**, que sale del motivo (decisión 214, «cada motivo, su tipo»; la base de datos también lo exige): una campaña al 0 % lleva la **comisión que
 *   correspondía** (IVA dentro, como toda comisión de KORUM, y factura completa con la línea de la comisión por tramos); otro incumplimiento, una **penalización
 *   por incumplimiento** (indemnización, sin IVA: art. 78.Tres.1.º de la Ley 37/1992, con su justificante).
 * - **Tope en una campaña al 0 %** (decisión 213): la comisión normal de su tramo con las tarifas que la entidad tiene hoy (generales o propias), sobre todo lo
 *   recaudado menos lo que KORUM le reclama tras un contracargo de esa campaña (N80, precisado por el promotor el 2026-12-08: ese dinero la entidad ya lo
 *   devuelve), sin importe exento ni beca, menos lo que ya se le puso por esa misma campaña (lo perdonado no cuenta). En otro incumplimiento, los costes y daños
 *   justificados en la explicación, sin tope en el código.
 * - Después sigue el camino de las demás deudas: aviso, plazo, cobro de las liquidaciones, bloqueo, pago desde el panel y ajustes del Super-Admin.
 */

/** Importe mínimo de una deuda por incumplimiento: 1 €. */
export const BREACH_MIN_CENTS = 100;
/** Máximo de lo que se teclea: 100.000 €. Más es casi seguro una errata (euros por céntimos); un daño mayor se resuelve fuera de la plataforma. */
export const BREACH_MAX_CENTS = 10_000_000;
/** Tope de `knownDebts`: ninguna iniciativa llega a tantas deudas por incumplimiento; más es una petición inventada. */
const KNOWN_DEBTS_MAX = 1_000;

/** El tipo de cada motivo (decisión 214): el dinero de una campaña al 0 % en otro destino, la comisión que correspondía; otro incumplimiento, una penalización. */
export const breachKindFor = (reason: EntityBreachReason): EntityBreachKind => (reason === 'EXEMPT_PURPOSE_MISUSE' ? 'COMMISSION' : 'PENALTY');

/**
 * Lo que manda la consola al poner la deuda. La entidad y la iniciativa salen de la ficha; el tipo, del motivo (`breachKindFor`), así que no se manda; el importe
 * lo comprueba el servidor contra el tope. `knownDebts`: cuántas deudas por incumplimiento tenía la iniciativa cuando se abrió el formulario; si ya hay otra
 * (otro Super-Admin, o un reintento de un envío que sí llegó), no se pone dos veces: el servidor responde `STALE` y la ficha se recarga.
 */
export const breachDebtSchema = z
  .object({
    // Con el tope de un `Int` de la base: uno mayor sería un error del servidor en vez de `INVALID`.
    initiativeId: z.number().int().positive().max(2_147_483_647),
    reason: z.enum(['EXEMPT_PURPOSE_MISUSE', 'OTHER_BREACH']),
    amountCents: z.number().int().min(BREACH_MIN_CENTS).max(BREACH_MAX_CENTS),
    explanation: explanationSchema,
    knownDebts: z.number().int().min(0).max(KNOWN_DEBTS_MAX)
  })
  .strict();
export type BreachDebtInput = z.infer<typeof breachDebtSchema>;

/**
 * Tope de lo que se puede poner por una campaña al 0 % (decisión 213): su comisión con las tarifas de hoy sobre lo recaudado que la entidad conserva (todo lo
 * recaudado menos lo que KORUM le sigue reclamando tras un contracargo de esa campaña, N80), sin exento ni beca, menos lo que ya se le puso por esa misma campaña
 * y no se perdonó. Nunca negativo.
 */
export function exemptMisuseCapCents(input: { raisedCents: number; claimedCents: number; bracket: BracketConfig; alreadyImposedCents: number }): { commissionCents: number; capCents: number } {
  assertSafeCents(input.raisedCents, 'lo recaudado');
  assertSafeCents(input.claimedCents, 'lo reclamado tras un contracargo');
  assertSafeCents(input.alreadyImposedCents, 'lo ya puesto');
  const keptCents = Math.max(0, input.raisedCents - Math.max(0, input.claimedCents));
  const commissionCents = keptCents > 0 ? calculateBracketFeeCents(keptCents, 0, input.bracket).feeCents : 0;
  return { commissionCents, capCents: Math.max(0, commissionCents - Math.max(0, input.alreadyImposedCents)) };
}

/** Lo ya puesto por una campaña que cuenta para el tope: lo inicial de cada deuda por ese motivo, menos lo que el Super-Admin perdonó (dejar de reclamar sí cuenta). */
export function imposedForCapCents(debts: readonly { originalCents: number; forgivenCents: number }[]): number {
  return debts.reduce((sum, debt) => sum + Math.max(0, debt.originalCents - Math.max(0, debt.forgivenCents)), 0);
}

/** ¿El importe entra? En una campaña al 0 %, sin pasar del tope; en otro incumplimiento, siempre (lo justifica la explicación). */
export function breachAmountAllowed(reason: EntityBreachReason, amountCents: number, capCents: number | null): boolean {
  if (reason !== 'EXEMPT_PURPOSE_MISUSE') return true;
  return capCents !== null && amountCents <= capCents;
}

/**
 * El asiento con el que nace la deuda (`ENTITY_BREACH_DEBT`): la entidad debe el importe entero (`ORG_BREACH_RECEIVABLE`) y KORUM lo ingresa como comisión por
 * tramos con su cuota (21/121, IVA dentro) o como penalización, sin IVA.
 */
export function breachDebtLines(input: { kind: EntityBreachKind; organizationId: string; amountCents: number }): JournalLine[] {
  assertSafeCents(input.amountCents, 'deuda por incumplimiento');
  if (input.amountCents <= 0) throw new RangeError('Una deuda por incumplimiento tiene que ser mayor que cero.');
  const { organizationId, amountCents } = input;
  const owed: JournalLine = { account: 'ORG_BREACH_RECEIVABLE', direction: 'DEBIT', amountCents, organizationId };
  if (input.kind === 'PENALTY') return [owed, { account: 'KORUM_REVENUE_PENALTY', direction: 'CREDIT', amountCents, organizationId }];
  const { baseCents, vatCents } = splitVatIncluded(amountCents);
  const lines: JournalLine[] = [owed, { account: 'KORUM_REVENUE_BRACKET', direction: 'CREDIT', amountCents: baseCents, organizationId }];
  if (vatCents > 0) lines.push({ account: 'TAX_PAYABLE_VAT', direction: 'CREDIT', amountCents: vatCents, organizationId });
  return lines;
}

/** La línea de la factura completa de la comisión que correspondía: la misma base y la misma cuota que su asiento. */
export function breachCommissionInvoiceLine(amountCents: number): InvoiceLineAmounts {
  const { baseCents, vatCents } = splitVatIncluded(amountCents);
  return { kind: 'BRACKET_FEE', baseAmountCents: baseCents, taxRateBps: KORUM_VAT_BPS, taxAmountCents: vatCents, totalAmountCents: amountCents };
}

/** ¿Lleva factura (y, al perdonarla, rectificativa)? Solo la comisión que correspondía; la penalización lleva un justificante sin IVA. */
export const breachHasInvoice = (kind: EntityBreachKind | null | undefined): boolean => kind === 'COMMISSION';
