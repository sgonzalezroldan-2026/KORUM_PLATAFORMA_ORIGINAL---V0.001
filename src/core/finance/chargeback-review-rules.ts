import { z } from 'zod';
import { noteHasPersonalData } from '@/core/admin/org-360-rules';
import { hasLinkOrAddress } from '@/core/security/link-text';
import { safeDisplayText } from '@/core/security/safe-text';
import type { LedgerAccount } from '@/generated/prisma/enums';
import { ACCOUNT_RULES, type JournalLine } from './ledger-accounts';
import type { PayinFee } from './vat';

/**
 * Contracargo de algo ya liquidado: revisión y decisión (Sprint 5.19b, decisión 53; condiciones para entidades §7.4). Funciones puras: el motor de pagos las
 * usa al asentar el contracargo y la consola al cerrar el caso.
 *
 * - **Al llegar:** lo que el asiento del contracargo cargaba como pérdida de KORUM (`CHARGEBACK_LOSSES`: dinero ya liquidado a la entidad, o un cobro ya devuelto)
 *   pasa a `CHARGEBACKS_IN_REVIEW`. A la entidad no se le descuenta nada mientras tanto.
 * - **Lo que se puede reclamar** es solo lo que llegó a la entidad (decisión del promotor, 2026-12-01): lo que entró en la campaña (o el nivel y el IVA de la
 *   entidad de un comercio). La aportación voluntaria, los Gastos de gestión digital, la gestión de Mi Hucha y la de comercios con su IVA eran de KORUM. De
 *   un cobro ya devuelto, nada: la entidad nunca lo recibió.
 * - **Al cerrar:** ganado ante el banco (vuelve a `PSP_CLEARING`), lo asume KORUM (`CHARGEBACK_LOSSES`) o se reclama a la entidad (`ORG_CLAIMS_RECEIVABLE`, que
 *   se cobra con el Sprint 5.20c; el resto, pérdida de KORUM).
 */

export const CHARGEBACK_OUTCOMES = ['WON', 'ASSUMED_BY_KORUM', 'CLAIMED_FROM_ENTITY'] as const;
export type ChargebackOutcomeKey = (typeof CHARGEBACK_OUTCOMES)[number];

/** Motivos para reclamar a la entidad: engaño o incumplimiento (condiciones para entidades §7.4), lista cerrada. */
export const CHARGEBACK_CLAIM_REASONS = ['EVENT_NOT_HELD', 'PURPOSE_NOT_MET', 'MISLEADING_CAMPAIGN', 'OTHER_BREACH'] as const;
export type ChargebackClaimReasonKey = (typeof CHARGEBACK_CLAIM_REASONS)[number];

export type ChargebackCaseKindKey = 'SETTLED' | 'ALREADY_REFUNDED';

/** Lo que recibe la entidad con el resultado: ni tan corto que no diga nada ni más de lo que cabe en un email. La base de datos aplica los mismos límites. */
export const CHARGEBACK_EXPLANATION_MIN = 20;
export const CHARGEBACK_EXPLANATION_MAX = 2000;

/** Referencia del caso que ven el Super-Admin y la entidad (y que la entidad cita al contestar desde su buzón). */
export const chargebackReference = (caseId: number): string => `CB-${caseId}`;

/**
 * Lo que cobró KORUM para sí en un cobro: si el banco lo retira, nunca se reclama a la entidad. Sale del plan de cuentas (todo ingreso de KORUM y el IVA que
 * repercute), así que una cuenta de ingreso nueva (el IVA separado del 5.20, por ejemplo) queda fuera de lo reclamable sin tocar esta lista.
 */
export const KORUM_SHARE_ACCOUNTS: readonly LedgerAccount[] = (Object.keys(ACCOUNT_RULES) as LedgerAccount[]).filter((account) => ACCOUNT_RULES[account].nature === 'REVENUE' || account === 'TAX_PAYABLE_VAT');

/**
 * Pasa a revisión lo que el asiento del contracargo cargaba como pérdida. Junta esos cargos en uno (con la entidad del contracargo) y deja el resto igual.
 * `inReviewCents` es 0 si no había pérdida: el contracargo se deshizo entero desde la hucha y no abre caso.
 */
export function toReviewLines(lines: readonly JournalLine[], organizationId: string): { lines: JournalLine[]; inReviewCents: number } {
  const isLoss = (line: JournalLine) => line.account === 'CHARGEBACK_LOSSES' && line.direction === 'DEBIT';
  const inReviewCents = lines.filter(isLoss).reduce((total, line) => total + line.amountCents, 0);
  if (inReviewCents === 0) return { lines: [...lines], inReviewCents: 0 };
  const rest = lines.filter((line) => !isLoss(line));
  return { lines: [...rest, { account: 'CHARGEBACKS_IN_REVIEW', direction: 'DEBIT', amountCents: inReviewCents, organizationId }], inReviewCents };
}

/**
 * La parte de lo que está en revisión que llegó a la entidad.
 * - `ALREADY_REFUNDED`: nada.
 * - Dinero que salía de la hucha (`fromEscrow`: un comercio cuyo dinero se movió y en parte ya se liquidó): todo lo que está en revisión era dinero de la
 *   entidad, porque lo de KORUM se deshace aparte desde sus ingresos.
 * - Liquidado: lo que está en revisión menos lo que había cobrado KORUM para sí.
 */
export function claimableCentsOf(input: { kind: ChargebackCaseKindKey; inReviewCents: number; fromEscrow: boolean; korumShareCents: number }): number {
  if (input.kind === 'ALREADY_REFUNDED' || input.inReviewCents <= 0) return 0;
  if (input.fromEscrow) return input.inReviewCents;
  return Math.max(0, input.inReviewCents - input.korumShareCents);
}

/**
 * Cierres posibles de un caso. Reclamar, solo si es de algo liquidado y algo llegó a la entidad. Ganar la disputa devuelve a PAYCOMET el cobro entero, así que
 * solo se registra si lo que está en revisión es el cobro entero (`wholeCharge`): si no, al llegar el contracargo el resto se deshizo de campañas abiertas, de
 * la bolsa del comercio o de los ingresos de KORUM, y devolverlo ahí espera a saber cómo avisa PAYCOMET de una disputa ganada (Sprint 6.1b). La base de datos
 * aplica la misma regla. Reclamar, además, solo cuando ese dinero ya salió hacia la entidad (`delivered`: su liquidación se envió; una aprobada, enviándose o
 * fallida aún no le ha llegado, y reclamarlo sería cobrarle lo que quizá nunca reciba). Nunca a una entidad ya cerrada (`entityClosed`, Sprint 5.20c3b, decisión
 * 217): su caso se cierra como ganado o lo asume KORUM y, si hubo engaño, KORUM lo reclama fuera de la plataforma con la copia bloqueada.
 */
export function allowedOutcomes(kind: ChargebackCaseKindKey, claimableCents: number, wholeCharge: boolean, delivered: boolean, entityClosed: boolean): ChargebackOutcomeKey[] {
  return CHARGEBACK_OUTCOMES.filter((outcome) => (outcome === 'WON' ? wholeCharge : outcome === 'CLAIMED_FROM_ENTITY' ? kind === 'SETTLED' && claimableCents > 0 && delivered && !entityClosed : true));
}

/** Asiento del cierre. `amountCents` es lo que estaba en revisión y `claimedCents`, lo reclamado (solo al reclamar). */
export function resolutionLines(input: { outcome: ChargebackOutcomeKey; amountCents: number; claimedCents: number; organizationId: string; fee?: PayinFee | null }): JournalLine[] {
  const { outcome, amountCents, claimedCents, organizationId } = input;
  const release: JournalLine = { account: 'CHARGEBACKS_IN_REVIEW', direction: 'CREDIT', amountCents, organizationId };
  if (outcome === 'WON') return [{ account: 'PSP_CLEARING', direction: 'DEBIT', amountCents, organizationId }, release];
  if (outcome !== 'ASSUMED_BY_KORUM' && (!Number.isSafeInteger(claimedCents) || claimedCents <= 0 || claimedCents > amountCents)) throw new Error(`Reclamación de ${claimedCents} sobre un caso de ${amountCents}.`);
  const claimed = outcome === 'ASSUMED_BY_KORUM' ? 0 : claimedCents;
  const lines: JournalLine[] = claimed > 0 ? [{ account: 'ORG_CLAIMS_RECEIVABLE', direction: 'DEBIT', amountCents: claimed, organizationId }] : [];
  let lostCents = amountCents - claimed;
  // Perdido el contracargo, la venta de una compra queda sin cobrar: su gestión deja de ser ingreso con su cuota de IVA, que se recupera con la rectificativa de su
  // factura simplificada (Sprint 5.20b, N41, decisión 181). La gestión nunca se reclama a la entidad, así que cabe siempre en lo que asume KORUM.
  const fee = input.fee;
  if (fee && fee.baseCents > 0 && fee.vatCents >= 0 && fee.baseCents + fee.vatCents <= lostCents) {
    lines.push({ account: fee.account, direction: 'DEBIT', amountCents: fee.baseCents, organizationId });
    if (fee.vatCents > 0) lines.push({ account: 'TAX_PAYABLE_VAT', direction: 'DEBIT', amountCents: fee.vatCents, organizationId });
    lostCents -= fee.baseCents + fee.vatCents;
  }
  if (lostCents > 0) lines.push({ account: 'CHARGEBACK_LOSSES', direction: 'DEBIT', amountCents: lostCents, organizationId });
  return [...lines, release];
}

/** Tasa de PAYCOMET por un contracargo: coste de KORUM que sale de su saldo en PAYCOMET. */
export function chargebackFeeLines(organizationId: string, feeCents: number): JournalLine[] {
  return [
    { account: 'CHARGEBACK_FEES_EXPENSE', direction: 'DEBIT', amountCents: feeCents, organizationId },
    { account: 'PSP_CLEARING', direction: 'CREDIT', amountCents: feeCents, organizationId }
  ];
}

/** Máximo de la tasa en la consola: 1.000 €. Más es casi seguro una errata (euros por céntimos). */
export const CHARGEBACK_FEE_MAX_CENTS = 100_000;
export const chargebackFeeSchema = z.number().int().min(0).max(CHARGEBACK_FEE_MAX_CENTS);

/** ¿La explicación lleva un dato personal (email, teléfono, IBAN, DNI) o un enlace? La entidad la recibe por email: no puede llevar ninguno. */
export const explanationIsUnsafe = (text: string): boolean => noteHasPersonalData(text) || hasLinkOrAddress(text);

/** La explicación tal como se guarda (sin caracteres de control ni espacios de más) y su longitud en caracteres, contados como los cuenta la base de datos (un emoji es uno). */
export const normalizeExplanation = (value: string): string => safeDisplayText(value, CHARGEBACK_EXPLANATION_MAX * 2 + 2);
export const explanationLength = (value: string): number => [...value].length;

/** La explicación (o nota) que escribe el Super-Admin: limpia, de 20 a 2.000 caracteres y sin datos personales ni enlaces. También la nota de una devolución retenida (5.19c). */
export const explanationSchema = z
  .string()
  .transform(normalizeExplanation)
  .refine((value) => explanationLength(value) >= CHARGEBACK_EXPLANATION_MIN && explanationLength(value) <= CHARGEBACK_EXPLANATION_MAX, { message: 'LENGTH' })
  .refine((value) => !explanationIsUnsafe(value), { message: 'PERSONAL_DATA' });

/** Lo que manda la consola al cerrar un caso. El motivo de la lista solo existe al reclamar; el importe no lo elige nadie (es lo que llegó a la campaña). */
export const chargebackDecisionSchema = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('WON'), explanation: explanationSchema }).strict(),
  z.object({ outcome: z.literal('ASSUMED_BY_KORUM'), explanation: explanationSchema }).strict(),
  z.object({ outcome: z.literal('CLAIMED_FROM_ENTITY'), reason: z.enum(CHARGEBACK_CLAIM_REASONS), explanation: explanationSchema }).strict()
]);
export type ChargebackDecision = z.infer<typeof chargebackDecisionSchema>;
