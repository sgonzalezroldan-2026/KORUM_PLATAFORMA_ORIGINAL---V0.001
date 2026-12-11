import { z } from 'zod';
import { endOfDayInMadrid, madridIsoDate } from '@/core/studio/studio-draft';
import type { EntityBreachKind, EntityDebtOrigin, LedgerAccount } from '@/generated/prisma/enums';
import { chargebackReference } from './chargeback-review-rules';
import { breachHasInvoice } from './entity-breach-debt-rules';
import type { InvoiceLineAmounts } from './invoice-lines';
import type { JournalLine } from './ledger-accounts';
import { assertSafeCents } from './money';
import { KORUM_VAT_BPS, splitVatIncluded } from './vat';

/**
 * Reglas puras de las deudas de la entidad con KORUM (Sprint 5.20c, decisiones 190 a 194). Sin base de datos.
 *
 * - **Plazo:** la entidad tiene `termDays` días (30) desde el primer aviso para pagar, hasta las 23:59 de España del último día. Mientras tanto todo sigue igual
 *   y cada liquidación suya descuenta una parte pequeña. Vencida, no publica nada nuevo (lo que ya recauda sigue) y se descuenta más. Pasados
 *   `fullCollectionDays` días (60) desde el aviso, cada liquidación la cobra entera y la consola avisa al Super-Admin para que llame. Los dos días se fijan al
 *   nacer la deuda (`originalDueAt` y, desde el Sprint 5.20c2, `originalFullCollectionAt`, decisión 199): cambiar el motor de reglas vale solo para las deudas
 *   nuevas. Si el Super-Admin amplía el plazo, el día del cobro entero se mueve los mismos días.
 * - **Cuánto se descuenta de una liquidación (decisión 191):** la deuda entera si cabe en el importe pequeño (`smallCents`, 100 €) o en el porcentaje de su etapa
 *   sobre lo que recibiría la entidad (25 % en plazo, 50 % vencida, 100 % desde el cobro entero); si no cabe, lo mayor de los dos. Nunca más de lo que recibiría.
 *   Varias deudas se suman; la más antigua decide la etapa y se cobran de la más antigua a la más nueva. Si la entidad pidió «descontad toda la deuda» (decisión
 *   202), se descuenta todo lo que quepa, sin los porcentajes de la etapa.
 */

const DAY_MS = 86_400_000;

/** Referencia de una deuda para la entidad y la consola: `DE-n`. */
export const debtReference = (debtId: number): string => `DE-${debtId}`;

/** La referencia del cargo a la entidad por las devoluciones que provocó (Sprint 5.20b2). */
export const entityChargeReference = (chargeId: number): string => `CD-${chargeId}`;

interface DebtSourceRow {
  id: number;
  origin: EntityDebtOrigin;
  entityRefundChargeId: number | null;
  chargebackCaseId: number | null;
}

/** De dónde sale una deuda, para el panel y la consola: el cargo (`CD-n`) o el caso de contracargo (`CB-n`); en una deuda por incumplimiento, la propia deuda. */
export function debtSourceReference(row: DebtSourceRow): string {
  if (row.origin === 'REFUND_CHARGE') return entityChargeReference(row.entityRefundChargeId ?? 0);
  return row.origin === 'CHARGEBACK_CLAIM' ? chargebackReference(row.chargebackCaseId ?? 0) : debtReference(row.id);
}

/** Si la deuda lleva factura: un cargo siempre; una deuda por incumplimiento, si es la comisión que correspondía; lo reclamado tras un contracargo, si incluye la tasa. */
export function debtCarriesInvoice(debt: { origin: EntityDebtOrigin; breachKind: EntityBreachKind | null; claimFeeCents: number | null }): boolean {
  if (debt.origin === 'REFUND_CHARGE') return true;
  if (debt.origin === 'BREACH') return breachHasInvoice(debt.breachKind);
  return debt.origin === 'CHARGEBACK_CLAIM' && (debt.claimFeeCents ?? 0) > 0;
}

/** Lo que el panel y la consola enseñan: además, la factura de la tasa tiene que estar emitida o pendiente (`pendingFeeInvoices`, aún por emitir). */
export function debtIsInvoiced(
  row: { id: number; origin: EntityDebtOrigin; breachKind: EntityBreachKind | null; chargebackCase: { claimFeeCents: number | null } | null; invoices: readonly unknown[] },
  pendingFeeInvoices: ReadonlySet<number>
): boolean {
  if (!debtCarriesInvoice({ origin: row.origin, breachKind: row.breachKind, claimFeeCents: row.chargebackCase?.claimFeeCents ?? null })) return false;
  return row.origin !== 'CHARGEBACK_CLAIM' || row.invoices.length > 0 || pendingFeeInvoices.has(row.id);
}

export interface DebtRules {
  termDays: number;
  fullCollectionDays: number;
  smallCents: number;
  inTermBps: number;
  overdueBps: number;
}

/** Los valores de partida del motor de reglas (decisión 191). */
export const DEFAULT_DEBT_RULES: DebtRules = Object.freeze({ termDays: 30, fullCollectionDays: 60, smallCents: 10_000, inTermBps: 2_500, overdueBps: 5_000 });

/**
 * Límites de los umbrales, generales o de una entidad (los mismos que la base, `GlobalConfig_debt_rules_check` y `Organization_debt_rules_check`): el porcentaje
 * vencida nunca es menor que el de en plazo, y nunca menos de 15 días para pagar ni de 30 hasta el cobro entero (suelo de las condiciones para entidades §7.6,
 * decisión 209).
 */
export const DEBT_RULE_LIMITS = Object.freeze({ termDaysMin: 15, termDaysMax: 365, fullCollectionDaysMin: 30, fullCollectionDaysMax: 730, smallCentsMax: 100_000_000 });

export const debtRulesSchema = z
  .object({
    termDays: z.number().int().min(DEBT_RULE_LIMITS.termDaysMin).max(DEBT_RULE_LIMITS.termDaysMax),
    fullCollectionDays: z.number().int().min(DEBT_RULE_LIMITS.fullCollectionDaysMin).max(DEBT_RULE_LIMITS.fullCollectionDaysMax),
    smallCents: z.number().int().min(0).max(DEBT_RULE_LIMITS.smallCentsMax),
    inTermBps: z.number().int().min(0).max(10_000),
    overdueBps: z.number().int().min(0).max(10_000)
  })
  .strict()
  .refine((rules) => rules.fullCollectionDays > rules.termDays, { path: ['fullCollectionDays'], message: 'AFTER_TERM' })
  .refine((rules) => rules.overdueBps >= rules.inTermBps, { path: ['overdueBps'], message: 'BELOW_IN_TERM' });

/** Las columnas de los umbrales propios de una entidad (decisiones 205 y 209): los cinco o ninguno. */
export interface OwnDebtRuleColumns {
  debtTermDays: number | null;
  debtFullCollectionDays: number | null;
  debtSmallCents: number | null;
  debtInTermBps: number | null;
  debtOverdueBps: number | null;
}

/** Los umbrales propios de una entidad, o `null` si sigue los generales (la base no deja tener solo algunos). */
export function ownDebtRules(row: OwnDebtRuleColumns): DebtRules | null {
  const { debtTermDays, debtFullCollectionDays, debtSmallCents, debtInTermBps, debtOverdueBps } = row;
  if (debtTermDays === null || debtFullCollectionDays === null || debtSmallCents === null || debtInTermBps === null || debtOverdueBps === null) return null;
  return { termDays: debtTermDays, fullCollectionDays: debtFullCollectionDays, smallCents: debtSmallCents, inTermBps: debtInTermBps, overdueBps: debtOverdueBps };
}

/** Los cinco umbrales, siempre en este orden: el de los formularios y el de los campos que se marcan cuando lo escrito no vale. */
export const DEBT_RULE_KEYS: readonly (keyof DebtRules)[] = ['termDays', 'fullCollectionDays', 'smallCents', 'inTermBps', 'overdueBps'];

/** Los umbrales de unas columnas siempre rellenas: las del motor de reglas. */
export function debtRulesFromColumns(row: { debtTermDays: number; debtFullCollectionDays: number; debtSmallCents: number; debtInTermBps: number; debtOverdueBps: number }): DebtRules {
  return { termDays: row.debtTermDays, fullCollectionDays: row.debtFullCollectionDays, smallCents: row.debtSmallCents, inTermBps: row.debtInTermBps, overdueBps: row.debtOverdueBps };
}

/** ¿Son los mismos umbrales? Sin umbrales propios (`null`) solo es igual a sin umbrales propios. */
export const sameDebtRules = (a: DebtRules | null, b: DebtRules | null): boolean => (a === null || b === null ? a === b : DEBT_RULE_KEYS.every((key) => a[key] === b[key]));

/** Los campos que se marcan en un formulario de umbrales que no vale: cada umbral mal escrito y la explicación (vacío si falla otra cosa). */
export function invalidDebtRuleFields(issues: readonly { path: readonly PropertyKey[] }[]): string[] {
  return [...new Set(issues.flatMap((issue) => (issue.path[0] === 'rules' && typeof issue.path[1] === 'string' ? [issue.path[1]] : issue.path[0] === 'explanation' ? ['explanation'] : [])))];
}

/**
 * ¿Endurecen unos umbrales nuevos a la entidad frente a los que tenía (decisión 209)? Menos días para pagar o hasta el cobro entero, o más descontado de cada
 * liquidación (un importe que se cobra entero mayor, o un porcentaje mayor). Solo entonces se le avisa por email. Devuelve qué umbrales se endurecen.
 */
export function debtRulesStricter(before: DebtRules, after: DebtRules): (keyof DebtRules)[] {
  const stricter: (keyof DebtRules)[] = [];
  if (after.termDays < before.termDays) stricter.push('termDays');
  if (after.fullCollectionDays < before.fullCollectionDays) stricter.push('fullCollectionDays');
  if (after.smallCents > before.smallCents) stricter.push('smallCents');
  if (after.inTermBps > before.inTermBps) stricter.push('inTermBps');
  if (after.overdueBps > before.overdueBps) stricter.push('overdueBps');
  return stricter;
}

export type DebtStage = 'IN_TERM' | 'OVERDUE' | 'FULL';

/** Lo que hace falta de una deuda viva para saber cuánto se cobra de ella. */
export interface OutstandingDebt {
  id: number;
  origin: EntityDebtOrigin;
  outstandingCents: number;
  noticeAt: Date;
  /** El plazo con el que nació la deuda; `dueAt` es el de hoy, que el Super-Admin puede haber ampliado. */
  originalDueAt: Date;
  /** El día del cobro entero con el que nació (decisión 199): no cambia aunque cambie el motor de reglas. */
  originalFullCollectionAt: Date;
  dueAt: Date;
}

/** Lo que hace falta de una deuda para saber su etapa. */
export type DebtTerms = Pick<OutstandingDebt, 'noticeAt' | 'originalDueAt' | 'originalFullCollectionAt' | 'dueAt'>;

/** Día `AAAA-MM-DD` que cae `days` días de calendario después de otro (sin horas: un cambio de hora no lo mueve). */
export function addCalendarDays(isoDate: string, days: number): string {
  const [year, month, day] = isoDate.split('-').map(Number);
  const moved = new Date(Date.UTC(year ?? 1970, (month ?? 1) - 1, (day ?? 1) + days));
  return moved.toISOString().slice(0, 10);
}

/** Días de calendario de España entre dos instantes (`to` − `from`), sin importar la hora. */
export function calendarDaysBetween(from: Date, to: Date): number {
  const start = Date.parse(`${madridIsoDate(from)}T00:00:00Z`);
  const end = Date.parse(`${madridIsoDate(to)}T00:00:00Z`);
  return Math.round((end - start) / DAY_MS);
}

function endOfMadridDay(isoDate: string): Date {
  const end = endOfDayInMadrid(isoDate);
  if (!end) throw new RangeError(`Fecha no válida: ${isoDate}`);
  return end;
}

/** Hasta cuándo se paga una deuda avisada en `noticeAt`: el final (23:59 de España) del día `termDays` desde el aviso. */
export function debtDueAt(noticeAt: Date, rules: Pick<DebtRules, 'termDays'>): Date {
  return endOfMadridDay(addCalendarDays(madridIsoDate(noticeAt), rules.termDays));
}

/**
 * El día del cobro entero con el que nace una deuda avisada en `noticeAt` (decisión 199): el final (23:59 de España) del día `fullCollectionDays` desde el aviso,
 * con el valor del motor de reglas de ese momento. Se guarda en la deuda (`originalFullCollectionAt`) y no cambia.
 */
export function debtFullCollectionBaseAt(noticeAt: Date, rules: Pick<DebtRules, 'fullCollectionDays'>): Date {
  return endOfMadridDay(addCalendarDays(madridIsoDate(noticeAt), rules.fullCollectionDays));
}

/**
 * Desde cuándo cada liquidación la cobra entera: el día con el que nació (`originalFullCollectionAt`), más los días que el Super-Admin haya ampliado el plazo.
 * Nunca antes del plazo de hoy.
 */
export function fullCollectionAt(debt: DebtTerms): Date {
  const extendedDays = Math.max(0, calendarDaysBetween(debt.originalDueAt, debt.dueAt));
  const full = endOfMadridDay(addCalendarDays(madridIsoDate(debt.originalFullCollectionAt), extendedDays));
  return full.getTime() > debt.dueAt.getTime() ? full : debt.dueAt;
}

/**
 * El día que se enseña como «desde el … se cobra entera»: el siguiente al de `fullCollectionAt`, que es el último minuto en que aún está vencida (las 0:00 de
 * España del día siguiente; los cambios de hora son de madrugada, así que un minuto después de las 23:59 siempre es el día siguiente).
 */
export const fullCollectionShownFrom = (fullAt: Date): Date => new Date(fullAt.getTime() + 60_000);

/** Plazo nuevo que elige el Super-Admin (`AAAA-MM-DD`): el final de ese día en España. `null` si la fecha no existe. */
export const extendedDueAt = (isoDate: string): Date | null => endOfDayInMadrid(isoDate);

export function debtStage(debt: DebtTerms, now: Date): DebtStage {
  if (now.getTime() <= debt.dueAt.getTime()) return 'IN_TERM';
  return now.getTime() <= fullCollectionAt(debt).getTime() ? 'OVERDUE' : 'FULL';
}

/** ¿Bloquea publicar? Solo una deuda vencida, sin pagar y a la que el Super-Admin no ha levantado el bloqueo (decisiones 192 y 194). */
export function debtBlocksPublishing(debt: { dueAt: Date; settledAt: Date | null; publishBlockLiftedAt: Date | null }, now: Date): boolean {
  return debt.settledAt === null && debt.publishBlockLiftedAt === null && now.getTime() > debt.dueAt.getTime();
}

/** La más antigua primero (por su aviso y, a igualdad, por su número): así se cobran. */
export const oldestFirst = <T extends { id: number; noticeAt: Date }>(debts: readonly T[]): T[] =>
  [...debts].sort((left, right) => left.noticeAt.getTime() - right.noticeAt.getTime() || left.id - right.id);

/** La deuda viva más antigua de una lista (la que decide la etapa del cobro, decisión 191), o `null` si no queda ninguna. */
export function governingDebt<T extends { id: number; noticeAt: Date; outstandingCents: number }>(debts: readonly T[]): T | null {
  return oldestFirst(debts.filter((debt) => debt.outstandingCents > 0))[0] ?? null;
}

/**
 * Cómo se enseña la etapa de una deuda cuando la entidad debe varias (decisión 191): la suya, salvo que diga más de lo que se cobra de verdad. Una deuda que por
 * su cuenta ya se cobraría entera, mientras la más antigua no, se enseña como vencida; una vencida, mientras la más antigua ya se cobra entera, como entera.
 */
export function displayedDebtStage(own: DebtStage, governing: DebtStage): DebtStage {
  if (governing === 'FULL') return own === 'IN_TERM' ? 'IN_TERM' : 'FULL';
  return own === 'FULL' ? 'OVERDUE' : own;
}

export interface DebtCollection {
  collectedCents: number;
  /** La etapa que manda (la de la deuda viva más antigua, decisión 191); `null` si la entidad no debe nada. */
  stage: DebtStage | null;
  /** Se descontó todo lo que cabía porque la entidad lo pidió (decisión 202), no por los porcentajes de su etapa. */
  fullDeduction: boolean;
  /** Lo que se descuenta de cada deuda, de la más antigua a la más nueva. Solo las que reciben algo. */
  allocations: DebtAllocation[];
}

/** Lo que va a una deuda, al descontarla de una liquidación o al pagarla desde el panel. */
export type DebtAllocation = { debtId: number; origin: EntityDebtOrigin; cents: number };

/**
 * Reparte un importe entre deudas ya filtradas y ordenadas (`oldestFirst`), de la primera a la última, sin pasar de lo que se debe de cada una: lo comparten
 * el descuento de una liquidación y el pago desde el panel. `restCents` es lo que no cupo.
 */
export function allocateOldestFirst(amountCents: number, live: readonly { id: number; origin: EntityDebtOrigin; outstandingCents: number }[]): { allocations: DebtAllocation[]; restCents: number } {
  const allocations: DebtAllocation[] = [];
  let rest = amountCents;
  for (const debt of live) {
    if (rest <= 0) break;
    const cents = Math.min(rest, debt.outstandingCents);
    allocations.push({ debtId: debt.id, origin: debt.origin, cents });
    rest -= cents;
  }
  return { allocations, restCents: rest };
}

export type DebtReceivableAccount = Extract<LedgerAccount, 'ORG_CHARGES_RECEIVABLE' | 'ORG_CLAIMS_RECEIVABLE' | 'ORG_BREACH_RECEIVABLE'>;

/**
 * Dónde lleva el libro mayor lo que se debe de cada origen: el cargo por las devoluciones (Sprint 5.20b2), lo reclamado tras un contracargo (Sprint 5.19b) o
 * lo que pone el Super-Admin por un incumplimiento de las condiciones (Sprint 5.20c3, decisión 196).
 */
export const DEBT_RECEIVABLE_ACCOUNT: Readonly<Record<EntityDebtOrigin, DebtReceivableAccount>> = Object.freeze({
  REFUND_CHARGE: 'ORG_CHARGES_RECEIVABLE',
  CHARGEBACK_CLAIM: 'ORG_CLAIMS_RECEIVABLE',
  BREACH: 'ORG_BREACH_RECEIVABLE'
});

/** Las cuentas de las deudas, en el orden en que las abona el asiento de una liquidación. */
export const DEBT_RECEIVABLE_ACCOUNTS: readonly DebtReceivableAccount[] = Object.freeze(['ORG_CHARGES_RECEIVABLE', 'ORG_CLAIMS_RECEIVABLE', 'ORG_BREACH_RECEIVABLE']);

/** Lo descontado de las deudas, por la cuenta que salda. */
export type DebtCollectedByAccount = Readonly<Record<DebtReceivableAccount, number>>;

export const NO_DEBT_COLLECTED: DebtCollectedByAccount = Object.freeze({ ORG_CHARGES_RECEIVABLE: 0, ORG_CLAIMS_RECEIVABLE: 0, ORG_BREACH_RECEIVABLE: 0 });

/** Lo descontado de las deudas, por la cuenta que salda: así lo abona el asiento de la liquidación. */
export function collectedByAccount(allocations: readonly { origin: EntityDebtOrigin; cents: number }[]): DebtCollectedByAccount {
  const sums: Record<DebtReceivableAccount, number> = { ...NO_DEBT_COLLECTED };
  for (const allocation of allocations) sums[DEBT_RECEIVABLE_ACCOUNT[allocation.origin]] += allocation.cents;
  return sums;
}

/** Los abonos a las cuentas de las deudas que lleva el asiento de una liquidación (de campaña o del Fondo) que las descuenta. */
export function debtCollectionCreditLines(collected: DebtCollectedByAccount, organizationId: string): JournalLine[] {
  return DEBT_RECEIVABLE_ACCOUNTS.filter((account) => collected[account] > 0).map((account) => ({ account, direction: 'CREDIT' as const, amountCents: collected[account], organizationId }));
}

export const NO_DEBT_COLLECTION: DebtCollection = Object.freeze({ collectedCents: 0, stage: null, fullDeduction: false, allocations: [] });

/** Parte de un importe en puntos básicos, hacia abajo (a favor de la entidad), sin desbordar. */
function bpsFloor(amountCents: number, bps: number): number {
  return Number((BigInt(amountCents) * BigInt(bps)) / 10_000n);
}

/**
 * Cuánto descuenta de las deudas una liquidación que dejaría `availableCents` a la entidad (tras la comisión de KORUM y el cargo de la venta). Con
 * `fullDeduction` (la entidad pidió «descontad toda la deuda», decisión 202), todo lo que quepa.
 */
export function debtCollection(availableCents: number, debts: readonly OutstandingDebt[], now: Date, rules: DebtRules, fullDeduction = false): DebtCollection {
  assertSafeCents(availableCents, 'lo que recibiría la entidad');
  const live = oldestFirst(debts.filter((debt) => debt.outstandingCents > 0));
  // La más antigua decide la etapa (decisión 191), también si el Super-Admin le amplió el plazo.
  const oldest = live[0];
  if (!oldest) return NO_DEBT_COLLECTION;
  const stage = debtStage(oldest, now);
  if (availableCents <= 0) return { collectedCents: 0, stage, fullDeduction, allocations: [] };
  const totalCents = live.reduce((sum, debt) => sum + assertSafeCents(debt.outstandingCents, 'deuda'), 0);
  const stageCents = fullDeduction || stage === 'FULL' ? availableCents : bpsFloor(availableCents, stage === 'IN_TERM' ? rules.inTermBps : rules.overdueBps);
  const collectedCents = Math.min(totalCents, availableCents, Math.max(rules.smallCents, stageCents));
  return { collectedCents, stage, fullDeduction, allocations: allocateOldestFirst(collectedCents, live).allocations };
}

/**
 * Aviso que toca hoy a una deuda viva (decisión 190): al nacer, a los 15 días del aviso, 7 días y 1 día antes del plazo, al vencer y en el cobro entero. La
 * tarea diaria manda solo el último que ya ha llegado; cada uno sale una vez (la clave lleva el día del plazo, así que ampliarlo vuelve a armar los
 * recordatorios). `daysLeft` son los días de calendario que quedan hasta el último día del plazo.
 */
export type DebtNotice =
  | { kind: 'CREATED'; key: string }
  | { kind: 'REMINDER'; key: string; daysLeft: number }
  | { kind: 'OVERDUE'; key: string }
  | { kind: 'FULL'; key: string };

export const DEBT_REMINDER_AFTER_NOTICE_DAYS = 15;
export const DEBT_REMINDER_BEFORE_DUE_DAYS = [7, 1] as const;

export function dueDebtNotice(debt: { id: number } & DebtTerms, now: Date): DebtNotice {
  const dueDay = madridIsoDate(debt.dueAt);
  const stage = debtStage(debt, now);
  if (stage === 'FULL') return { kind: 'FULL', key: `debt:${debt.id}:full:${dueDay}` };
  if (stage === 'OVERDUE') return { kind: 'OVERDUE', key: `debt:${debt.id}:overdue:${dueDay}` };
  const daysLeft = calendarDaysBetween(now, debt.dueAt);
  const sinceNotice = calendarDaysBetween(debt.noticeAt, now);
  if (sinceNotice > 0) {
    for (const before of [...DEBT_REMINDER_BEFORE_DUE_DAYS].sort((left, right) => left - right)) {
      if (daysLeft <= before) return { kind: 'REMINDER', key: `debt:${debt.id}:before-${before}:${dueDay}`, daysLeft };
    }
    if (sinceNotice >= DEBT_REMINDER_AFTER_NOTICE_DAYS) return { kind: 'REMINDER', key: `debt:${debt.id}:after-${DEBT_REMINDER_AFTER_NOTICE_DAYS}`, daysLeft };
  }
  return { kind: 'CREATED', key: `debt:${debt.id}:created` };
}

export type DebtAdjustReason = 'AGREEMENT' | 'CALCULATION_ERROR' | 'CASE_REVIEW' | 'UNPAID_WRITE_OFF' | 'OTHER';
export const DEBT_ADJUST_REASONS: readonly DebtAdjustReason[] = ['AGREEMENT', 'CALCULATION_ERROR', 'CASE_REVIEW', 'UNPAID_WRITE_OFF', 'OTHER'];

/**
 * Lo que se perdona de una deuda que llevaba factura (el cargo por las devoluciones que provocó), repartido entre sus líneas para su rectificativa: de la última
 * a la primera (primero el coste de devolver, después la pasarela y por último la gestión), sin pasar de lo que a cada línea le queda sin rectificar. Una línea
 * que se rectifica entera devuelve su base y su cuota exactas; una parte, partida con el IVA dentro (21/121), como el resto de rectificativas por diferencias.
 */
export interface RectifiableLine {
  /**
   * Las líneas del cargo por las devoluciones (Sprint 5.20b2), la de la comisión que correspondía de una deuda por incumplimiento (Sprint 5.20c3) y la de la tasa
   * de PAYCOMET de un contracargo reclamado (Sprint 5.20c3d, decisión 225).
   */
  kind: 'REFUNDED_DIGITAL_FEE' | 'REFUNDED_GATEWAY_FEE' | 'REFUND_COST' | 'BRACKET_FEE' | 'CHARGEBACK_FEE';
  baseAmountCents: number;
  taxAmountCents: number;
  totalAmountCents: number;
}

export function forgivenLines(remaining: readonly RectifiableLine[], forgivenCents: number): RectifiableLine[] {
  assertSafeCents(forgivenCents, 'importe perdonado');
  const available = remaining.reduce((sum, line) => sum + Math.max(0, line.totalAmountCents), 0);
  if (forgivenCents <= 0 || forgivenCents > available) throw new RangeError(`No se pueden perdonar ${forgivenCents} céntimos de una factura a la que le quedan ${available}.`);
  const result: RectifiableLine[] = [];
  let rest = forgivenCents;
  for (const line of [...remaining].reverse()) {
    if (rest <= 0) break;
    const take = Math.min(rest, Math.max(0, line.totalAmountCents));
    if (take <= 0) continue;
    if (take === line.totalAmountCents) {
      result.push({ ...line });
    } else {
      // Partida con 21/121, pero sin pasar de la base ni de la cuota que le quedan a la línea: varias rebajas pequeñas redondean cada una por su lado y, sin este
      // tope, se llevarían más cuota de la que tenía la línea y el resto ya no cuadraría base + cuota.
      const minVat = Math.max(0, take - line.baseAmountCents);
      const maxVat = Math.min(line.taxAmountCents, take);
      const vatCents = Math.min(maxVat, Math.max(minVat, splitVatIncluded(take).vatCents));
      result.push({ kind: line.kind, baseAmountCents: take - vatCents, taxAmountCents: vatCents, totalAmountCents: take });
    }
    rest -= take;
  }
  return result.reverse();
}

/** Lo que queda sin rectificar de cada línea de una factura: la línea original más lo que ya le restaron sus rectificativas (en negativo), sin bajar de cero. */
export function remainingInvoiceLines(original: readonly RectifiableLine[], rectified: readonly RectifiableLine[]): RectifiableLine[] {
  return original.map((line) => {
    const done = rectified.filter((other) => other.kind === line.kind);
    const sum = (pick: (value: RectifiableLine) => number) => done.reduce((total, other) => total + pick(other), 0);
    return {
      kind: line.kind,
      baseAmountCents: Math.max(0, line.baseAmountCents + sum((other) => other.baseAmountCents)),
      taxAmountCents: Math.max(0, line.taxAmountCents + sum((other) => other.taxAmountCents)),
      totalAmountCents: Math.max(0, line.totalAmountCents + sum((other) => other.totalAmountCents))
    };
  });
}

/** Las líneas de la rectificativa por lo perdonado: en negativo, con el tipo de IVA de KORUM. */
export const forgivenInvoiceLines = (forgiven: readonly RectifiableLine[]): InvoiceLineAmounts[] =>
  forgiven.map((line) => ({ kind: line.kind, baseAmountCents: -line.baseAmountCents, taxRateBps: KORUM_VAT_BPS, taxAmountCents: -line.taxAmountCents, totalAmountCents: -line.totalAmountCents }));

/**
 * De qué cuenta de ingreso sale la base de cada línea que se puede perdonar: las del cargo por las devoluciones (las mismas que su asiento, `entityChargeLines`)
 * y la comisión que correspondía de una deuda por incumplimiento (`breachDebtLines`).
 */
const REVENUE_OF_LINE: Readonly<
  Record<RectifiableLine['kind'], Extract<LedgerAccount, 'KORUM_REVENUE_TICKET_FEE' | 'GATEWAY_FEES_RECOVERED' | 'REFUND_FEES_RECOVERED' | 'KORUM_REVENUE_BRACKET' | 'CHARGEBACK_FEES_RECOVERED'>>
> = Object.freeze({
  REFUNDED_DIGITAL_FEE: 'KORUM_REVENUE_TICKET_FEE',
  REFUNDED_GATEWAY_FEE: 'GATEWAY_FEES_RECOVERED',
  REFUND_COST: 'REFUND_FEES_RECOVERED',
  BRACKET_FEE: 'KORUM_REVENUE_BRACKET',
  CHARGEBACK_FEE: 'CHARGEBACK_FEES_RECOVERED'
});

/** Las líneas perdonadas al debe: la base de cada una a su cuenta de ingreso y su cuota a `TAX_PAYABLE_VAT`. */
function forgivenDebits(forgiven: readonly RectifiableLine[], organizationId: string): JournalLine[] {
  const debits: JournalLine[] = [];
  for (const line of forgiven) {
    if (line.baseAmountCents + line.taxAmountCents !== line.totalAmountCents) throw new RangeError('Una línea perdonada no cuadra su base y su cuota.');
    if (line.baseAmountCents > 0) debits.push({ account: REVENUE_OF_LINE[line.kind], direction: 'DEBIT', amountCents: line.baseAmountCents, organizationId });
    if (line.taxAmountCents > 0) debits.push({ account: 'TAX_PAYABLE_VAT', direction: 'DEBIT', amountCents: line.taxAmountCents, organizationId });
  }
  return debits;
}

/**
 * Cuánto de una rebaja de lo reclamado tras un contracargo se lleva la tasa de PAYCOMET con su factura (decisión 225): primero la tasa, hasta lo que le quede sin
 * rectificar; el resto es lo reclamado del pago, sin IVA. Así una rebaja nunca deja la factura por encima de lo que aún se debe de ella.
 */
export const claimFeeShareOf = (amountCents: number, feeRemainingCents: number): number => Math.max(0, Math.min(amountCents, feeRemainingCents));

/**
 * El asiento de un ajuste del Super-Admin (decisión 193). Siempre baja lo que se debe (abono en la cuenta de la deuda); el cargo va:
 *
 * - **Perdonar el cargo por las devoluciones** (con su factura): deja de ser ingreso de KORUM, con su cuota, línea a línea como su rectificativa.
 * - **Dejar de reclamar el cargo** porque no se paga: pérdida de KORUM (`ORG_DEBT_WRITE_OFFS`); el ingreso y la factura no se tocan.
 * - **Lo reclamado tras un contracargo**, se perdone o se deje de reclamar: es lo que pierde KORUM por ese contracargo (`CHARGEBACK_LOSSES`), como si lo hubiera
 *   asumido al cerrar el caso. Desde el Sprint 5.20c3d (decisión 225) puede llevar la tasa de PAYCOMET con su IVA y su factura: perdonarla primero deshace su
 *   ingreso con su cuota (`forgiven`, con su rectificativa) y solo el resto es pérdida; dejar de reclamarla, todo pérdida, sin tocar la factura.
 * - **Una deuda por incumplimiento** (Sprint 5.20c3): perdonar la comisión que correspondía deshace su ingreso con su cuota (y su rectificativa); perdonar una
 *   penalización deshace su ingreso, sin IVA ni factura; dejar de reclamar cualquiera de las dos es pérdida de KORUM, como un cargo.
 */
export function debtAdjustmentLines(input: {
  origin: EntityDebtOrigin;
  /** Solo en una deuda por incumplimiento. */
  breachKind?: EntityBreachKind | null;
  writtenOff: boolean;
  organizationId: string;
  amountCents: number;
  forgiven: readonly RectifiableLine[];
}): JournalLine[] {
  assertSafeCents(input.amountCents, 'ajuste de la deuda');
  if (input.amountCents <= 0) throw new RangeError('Un ajuste de la deuda tiene que bajar algo.');
  const organizationId = input.organizationId;
  const credit: JournalLine = { account: DEBT_RECEIVABLE_ACCOUNT[input.origin], direction: 'CREDIT', amountCents: input.amountCents, organizationId };
  if (input.origin === 'CHARGEBACK_CLAIM') {
    const forgiven = input.writtenOff ? [] : input.forgiven;
    if (forgiven.some((line) => line.kind !== 'CHARGEBACK_FEE')) throw new RangeError('De lo reclamado tras un contracargo solo se rectifica la tasa de PAYCOMET.');
    const feeCents = forgiven.reduce((sum, line) => sum + line.totalAmountCents, 0);
    if (feeCents > input.amountCents) throw new RangeError(`La tasa perdonada (${feeCents}) pasa de lo rebajado (${input.amountCents}).`);
    const loss: JournalLine[] = feeCents < input.amountCents ? [{ account: 'CHARGEBACK_LOSSES', direction: 'DEBIT', amountCents: input.amountCents - feeCents, organizationId }] : [];
    return [...forgivenDebits(forgiven, organizationId), ...loss, credit];
  }
  if (input.writtenOff) return [{ account: 'ORG_DEBT_WRITE_OFFS', direction: 'DEBIT', amountCents: input.amountCents, organizationId }, credit];
  if (input.origin === 'BREACH' && input.breachKind === 'PENALTY') {
    if (input.forgiven.length > 0) throw new RangeError('Una penalización no lleva factura que rectificar.');
    return [{ account: 'KORUM_REVENUE_PENALTY', direction: 'DEBIT', amountCents: input.amountCents, organizationId }, credit];
  }
  const total = input.forgiven.reduce((sum, line) => sum + line.totalAmountCents, 0);
  if (total !== input.amountCents) throw new RangeError(`Las líneas perdonadas (${total}) no suman lo perdonado (${input.amountCents}).`);
  return [...forgivenDebits(input.forgiven, organizationId), credit];
}
