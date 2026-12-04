import type { LedgerJournalKind } from '@/generated/prisma/enums';
import type { JournalLine } from './ledger-accounts';
import { vatIncludedRevenueLines } from './vat';

/**
 * Apuntes de cada operación de dinero (skill korum-escrow-payments §2). Funciones puras: quien llama las registra con `postJournal`
 * dentro de su transacción. Devolver dinero no recalcula nada: refleja línea a línea el asiento del cobro original, así que incluye
 * exactamente lo que se cobró (donación, aportación voluntaria, gastos de gestión, fee e IVA).
 *
 * Desde el Sprint 5.20a (decisión 21) los ingresos de KORUM con el IVA dentro se asientan partidos en base y cuota (`vatIncludedRevenueLines`): los Gastos de
 * gestión digital, la gestión de Mi Hucha, la comisión por tramos, el mantenimiento y la línea de la pasarela que se retiene al liquidar (decisiones 50 y 161).
 * Lo que paga cada persona, lo que entra en la hucha y lo que recibe la entidad no cambian: solo se parte lo que era ingreso de KORUM.
 */

interface Scope {
  organizationId: string;
  initiativeId: number;
}

export const PAYIN_KINDS = ['PAYIN_DONATION', 'PAYIN_TICKET', 'PAYIN_SPONSOR'] as const satisfies readonly LedgerJournalKind[];

/**
 * Cobro de una donación o de una entrada. `serviceFeeCents` es lo que se cobra encima para KORUM: en una entrada, los gastos de gestión digital;
 * en una donación, solo existe en la aportación mensual de Mi Hucha (su gestión por cargo, Sprint 3.8). La campaña recibe siempre el 100 %.
 * Esa gestión lleva el IVA dentro: su base va a la cuenta de ingreso y su cuota a `TAX_PAYABLE_VAT`. La aportación voluntaria no lleva IVA (decisión 22).
 */
export function donationOrTicketPayinLines(
  scope: Scope,
  input: { type: 'DONATION' | 'TICKET'; amountCents: number; guaranteeCents: number; serviceFeeCents: number; totalChargedCents: number }
): JournalLine[] {
  const lines: JournalLine[] = [
    { account: 'PSP_CLEARING', direction: 'DEBIT', amountCents: input.totalChargedCents, organizationId: scope.organizationId },
    { account: 'INITIATIVE_ESCROW', direction: 'CREDIT', amountCents: input.amountCents, ...scope }
  ];
  if (input.guaranteeCents > 0) lines.push({ account: 'KORUM_REVENUE_GUARANTEE', direction: 'CREDIT', amountCents: input.guaranteeCents, organizationId: scope.organizationId });
  const feeAccount = input.type === 'TICKET' ? 'KORUM_REVENUE_TICKET_FEE' : 'KORUM_REVENUE_TOPUP_FEE';
  lines.push(...vatIncludedRevenueLines(feeAccount, input.serviceFeeCents, scope.organizationId));
  return lines;
}

/**
 * Cobro de un patrocinio de comercio (Regla 02 §5): el 100 % del nivel va íntegro a la hucha de la iniciativa —o a la bolsa *Matching 2x* si
 * el comercio la eligió—, la gestión de KORUM y su IVA quedan como ingreso e IVA repercutido de KORUM y, en modo publicidad, el IVA de la entidad
 * queda a nombre de la entidad.
 */
export function sponsorshipPayinLines(
  scope: Scope,
  input: { sponsorId: number; amountCents: number; entityVatCents: number; feeCents: number; vatCents: number; totalChargedCents: number; toMatchingPool: boolean; toCreditPool?: boolean }
): JournalLine[] {
  // Una renovación anual (Sprint 4.2d) entra en la bolsa del comercio y desde ella se coloca según la regla de la entidad.
  const level: JournalLine = input.toCreditPool
    ? { account: 'SPONSOR_CREDIT_POOL', direction: 'CREDIT', amountCents: input.amountCents, organizationId: scope.organizationId, sponsorId: input.sponsorId }
    : input.toMatchingPool
      ? { account: 'MATCHING_POOL', direction: 'CREDIT', amountCents: input.amountCents, ...scope, sponsorId: input.sponsorId }
      : { account: 'INITIATIVE_ESCROW', direction: 'CREDIT', amountCents: input.amountCents, ...scope };
  const lines: JournalLine[] = [{ account: 'PSP_CLEARING', direction: 'DEBIT', amountCents: input.totalChargedCents, organizationId: scope.organizationId }, level];
  // El IVA de la entidad (modo publicidad, Sprint 5.16a) es de la entidad: espera su admisión y después pasa a su Fondo de actividades.
  if (input.entityVatCents > 0) lines.push({ account: 'SPONSOR_ENTITY_VAT', direction: 'CREDIT', amountCents: input.entityVatCents, organizationId: scope.organizationId, sponsorId: input.sponsorId });
  if (input.feeCents > 0) lines.push({ account: 'KORUM_REVENUE_SPONSOR_FEE', direction: 'CREDIT', amountCents: input.feeCents, organizationId: scope.organizationId });
  if (input.vatCents > 0) lines.push({ account: 'TAX_PAYABLE_VAT', direction: 'CREDIT', amountCents: input.vatCents, organizationId: scope.organizationId });
  return lines;
}

export function gatewayFeeLines(organizationId: string, feeCents: number): JournalLine[] {
  return [
    { account: 'GATEWAY_FEES_EXPENSE', direction: 'DEBIT', amountCents: feeCents, organizationId },
    { account: 'PSP_CLEARING', direction: 'CREDIT', amountCents: feeCents, organizationId }
  ];
}

/**
 * Auto-Impulso: KORUM completa la meta con dinero propio (skill korum-escrow-payments §2). El gasto sale de KORUM y la hucha de la iniciativa lo
 * recibe entero; no hay cobro, así que no toca `PSP_CLEARING` ni lleva pasarela.
 */
export function selfBoostLines(scope: Scope, amountCents: number): JournalLine[] {
  return [
    { account: 'AUTO_BOOST_EXPENSE', direction: 'DEBIT', amountCents, organizationId: scope.organizationId },
    { account: 'INITIATIVE_ESCROW', direction: 'CREDIT', amountCents, ...scope }
  ];
}

export function matchingReleaseLines(scope: Scope, sponsorId: number, amountCents: number): JournalLine[] {
  return [
    { account: 'MATCHING_POOL', direction: 'DEBIT', amountCents, ...scope, sponsorId },
    { account: 'INITIATIVE_ESCROW', direction: 'CREDIT', amountCents, ...scope }
  ];
}

/** Las líneas al haber del cobro original, puestas al debe: es lo que se deshace. */
function mirrorPayinCredits(payinLines: readonly JournalLine[]): JournalLine[] {
  return payinLines.filter((line) => line.direction === 'CREDIT').map((line) => ({ ...line, direction: 'DEBIT' as const }));
}

/** Aprobación del reembolso: el dinero sale de la hucha y de los ingresos de KORUM y queda pendiente de devolver. */
export function refundApprovalLines(payinLines: readonly JournalLine[], organizationId: string, totalChargedCents: number): JournalLine[] {
  return [...mirrorPayinCredits(payinLines), { account: 'REFUNDS_PAYABLE', direction: 'CREDIT', amountCents: totalChargedCents, organizationId }];
}

export function refundExecutionLines(organizationId: string, totalChargedCents: number): JournalLine[] {
  return [
    { account: 'REFUNDS_PAYABLE', direction: 'DEBIT', amountCents: totalChargedCents, organizationId },
    { account: 'PSP_CLEARING', direction: 'CREDIT', amountCents: totalChargedCents, organizationId }
  ];
}

/**
 * Contracargo: el banco retira el dinero de Paycomet. Lo que se deshace depende de dónde esté:
 * - `IN_ESCROW`: aún en la hucha, sale de ella y de los ingresos de ese cobro.
 * - `REFUND_PENDING`: ya estaba aprobado devolverlo; el banco lo hace por nosotros.
 * - `KORUM_LOSS`: ya liquidado o ya devuelto; lo asume KORUM (Regla 02 §7).
 */
export type ChargebackMode = 'IN_ESCROW' | 'REFUND_PENDING' | 'KORUM_LOSS';

export function chargebackLines(mode: ChargebackMode, payinLines: readonly JournalLine[], organizationId: string, totalChargedCents: number): JournalLine[] {
  const debit: JournalLine[] =
    mode === 'IN_ESCROW'
      ? mirrorPayinCredits(payinLines)
      : [{ account: mode === 'REFUND_PENDING' ? 'REFUNDS_PAYABLE' : 'CHARGEBACK_LOSSES', direction: 'DEBIT', amountCents: totalChargedCents, organizationId }];
  return [...debit, { account: 'PSP_CLEARING', direction: 'CREDIT', amountCents: totalChargedCents, organizationId }];
}

/**
 * Aprobación de la liquidación con doble firma: la hucha se reparte entre la entidad, la comisión de KORUM y la pasarela recuperada. Los tres importes que
 * retiene KORUM (tramo, mantenimiento y pasarela) irán en su factura a la entidad con el IVA dentro (decisión 50): cada uno se asienta con su base y su cuota.
 * La pasarela recuperada es, desde entonces, su base. En lo publicado antes del Sprint 5.20a2 la línea lleva el IVA dentro y su cuota la asume KORUM (decisión 161),
 * porque PAYCOMET sigue costando lo mismo; en lo publicado desde entonces (`gatewayVatOnTop`, decisión 173) la línea lleva el IVA de PAYCOMET encima y su base cubre el
 * coste (más los céntimos del redondeo al euro, como siempre): KORUM ni gana ni pierde con PAYCOMET. Si KORUM cubre la pasarela (decisión 174), la línea llega aquí a 0 y la recibe la entidad.
 */
export function payoutApprovalLines(
  scope: Scope,
  input: {
    raisedCents: number;
    netPaidCents: number;
    bracketFeeCents: number;
    maintFeeCents: number;
    gatewayInGoalCents: number;
    entityChargeDeductedCents: number;
    /** Lo que se descuenta de las deudas de la entidad con KORUM (Sprint 5.20c, decisión 191), por la cuenta que salda: cargos de otras ventas y contracargos reclamados. */
    debtCollected: { chargesCents: number; claimsCents: number };
  }
): JournalLine[] {
  const { organizationId } = scope;
  const lines: JournalLine[] = [{ account: 'INITIATIVE_ESCROW', direction: 'DEBIT', amountCents: input.raisedCents, ...scope }];
  // Una venta que el cargo a la entidad se lleva entera (decisión 184) no entrega nada: el libro no admite un apunte a cero.
  if (input.netPaidCents > 0) lines.push({ account: 'ORG_PAYABLE', direction: 'CREDIT', amountCents: input.netPaidCents, organizationId });
  // Lo que la entidad debe por las devoluciones que provocó se cobra de lo que queda de esa venta (Sprint 5.20b2, decisión 179).
  if (input.entityChargeDeductedCents > 0) lines.push({ account: 'ORG_CHARGES_RECEIVABLE', direction: 'CREDIT', amountCents: input.entityChargeDeductedCents, organizationId });
  // Y lo que debe de antes, cada parte a la cuenta donde está su deuda (decisión 191). Sin IVA: el de un cargo ya se asentó al nacer.
  if (input.debtCollected.chargesCents > 0) lines.push({ account: 'ORG_CHARGES_RECEIVABLE', direction: 'CREDIT', amountCents: input.debtCollected.chargesCents, organizationId });
  if (input.debtCollected.claimsCents > 0) lines.push({ account: 'ORG_CLAIMS_RECEIVABLE', direction: 'CREDIT', amountCents: input.debtCollected.claimsCents, organizationId });
  lines.push(
    ...vatIncludedRevenueLines('KORUM_REVENUE_BRACKET', input.bracketFeeCents, organizationId),
    ...vatIncludedRevenueLines('KORUM_REVENUE_MAINTENANCE', input.maintFeeCents, organizationId),
    ...vatIncludedRevenueLines('GATEWAY_FEES_RECOVERED', input.gatewayInGoalCents, organizationId)
  );
  return lines;
}

export function splitTransferLines(organizationId: string, amountCents: number): JournalLine[] {
  return [
    { account: 'ORG_PAYABLE', direction: 'DEBIT', amountCents, organizationId },
    { account: 'PSP_CLEARING', direction: 'CREDIT', amountCents, organizationId }
  ];
}
