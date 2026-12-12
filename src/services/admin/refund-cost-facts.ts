import { CHARGED_REFUND_CAUSES } from '@/core/finance/entity-refund-charge';
import { getAccountBalance } from '@/core/finance/ledger-balances';
import { forgivenWholeRefundGateway, summarizeRefundCosts, type RefundCostSummary } from '@/core/finance/refund-costs';
import type { Prisma } from '@/generated/prisma/client';
import type { ContributionStatus, InitiativeStatus } from '@/generated/prisma/enums';
import type { Db } from '@/lib/db';
import { ENTITY_LEVEL_SPONSORSHIP_JOURNAL } from './bi-entity-sponsorship';
import { loadKorumSuspensionRefundIds } from './korum-suspension-refunds';

/**
 * Lo que cuestan a KORUM las devoluciones y los contracargos, leído del libro mayor (Sprint 5.20a3, decisión 72). De toda la plataforma y de toda su historia, como
 * las cifras reales del negocio. Solo lectura: quien llama ya pasó `authorizeSuperadmin`.
 *
 * - La comisión de PAYCOMET de un cobro devuelto entero (o con la devolución entera aprobada) antes de liquidar es el apunte `GATEWAY_FEES_EXPENSE` de ese cobro:
 *   KORUM la pagó y, sin liquidación, no la recupera. Con sus contra-asientos, si los hubiera.
 * - Un cobro ya liquidado que PAYCOMET devuelve desde su panel (`payment:refund-after-settlement`) no cuenta su comisión (se recuperó al liquidar): cuenta lo
 *   que KORUM puso de su bolsillo, que el libro asienta en `CHARGEBACK_LOSSES` pero es una devolución.
 * - Lo que pagan las entidades por las devoluciones que provocan (Sprint 5.20b2, decisión 179) rebaja el coste de las devoluciones: la pasarela de los cobros
 *   devueltos enteros que ya recuperó el cargo de su venta (la misma que cuenta el primer punto: la de una devolución parcial, que el cargo también cobra, aquí
 *   no es un coste y no se resta) y el coste de devolver que recuperan los cargos (`REFUND_FEES_RECOVERED`), sin IVA. Lo que el Super-Admin rebaja de un cargo
 *   (Sprint 5.20c, decisión 193) deshace con su asiento esa recuperación y ya no se resta (de su pasarela, solo la parte de los cobros devueltos enteros, en
 *   proporción: `forgivenWholeRefundGateway`); lo que da por perdido porque no se paga es otro coste, que el BI cuenta
 *   aparte («Deudas de entidades que no se cobran»).
 * - Una campaña fallida es una campaña con presupuesto que se devolvió o se está devolviendo (`REFUNDING`, `REFUNDED`) porque no se consiguió: no la que KORUM
 *   devolvió por una suspensión (por la causa de sus cobros o, desde la decisión y antes de la primera devolución, por su auditoría, como el BI: N120). Su coste,
 *   la comisión de sus cobros devueltos y lo que PAYCOMET cobró por devolverlos.
 * - Las tasas de los contracargos son lo que cobra PAYCOMET (`CHARGEBACK_FEES_EXPENSE`) menos lo que se reclama a la entidad con un contracargo perdido
 *   (`CHARGEBACK_FEES_RECOVERED`, Sprint 5.20c3d, decisión 225), sin IVA y neto de lo que se rebaja o se revisa a su favor.
 * - La comisión de las campañas conseguidas es la de los tramos sin la que correspondía por un incumplimiento (decisión 196, N79): esa no es un precio, así
 *   que se restan sus apuntes (`ENTITY_BREACH_DEBT`) y lo que de ella se rebajó (`ENTITY_DEBT_ADJUSTMENT`), como ya hace el BI (`bi-facts.ts`).
 */

/** Los asientos que llevan a `KORUM_REVENUE_BRACKET` la comisión que correspondía por un incumplimiento, o la rebajan (decisión 196). */
const BREACH_COMMISSION_KINDS = ['ENTITY_BREACH_DEBT', 'ENTITY_DEBT_ADJUSTMENT'] as const;

const REFUNDED: ContributionStatus[] = ['REFUNDED', 'REFUND_PENDING'];
const FAILED_CAMPAIGN: InitiativeStatus[] = ['REFUNDING', 'REFUNDED'];
const AFTER_SETTLEMENT = 'payment:refund-after-settlement:';

/** Saldo de una cuenta de gasto (crece al debe) sobre los apuntes que cumplan `where`. */
async function expenseOf(db: Db, where: Prisma.EscrowLedgerEntryWhereInput): Promise<number> {
  const rows = await db.escrowLedgerEntry.groupBy({ by: ['direction'], where, _sum: { amountCents: true } });
  const sumOf = (direction: 'DEBIT' | 'CREDIT') => rows.find((row) => row.direction === direction)?._sum.amountCents ?? 0;
  return sumOf('DEBIT') - sumOf('CREDIT');
}

/** Saldo al debe de los apuntes que cumplan `where`, por la iniciativa de su asiento. */
async function debitsByInitiative(db: Db, where: Prisma.EscrowLedgerEntryWhereInput): Promise<Map<number, number>> {
  const rows = await db.escrowLedgerEntry.findMany({ where, select: { direction: true, amountCents: true, journal: { select: { initiativeId: true } } } });
  const byInitiative = new Map<number, number>();
  for (const row of rows) {
    const initiativeId = row.journal.initiativeId;
    if (initiativeId === null) continue;
    byInitiative.set(initiativeId, (byInitiative.get(initiativeId) ?? 0) + (row.direction === 'DEBIT' ? row.amountCents : -row.amountCents));
  }
  return byInitiative;
}

/** De la pasarela recuperada que las rebajas de las deudas deshicieron, la de los cobros devueltos enteros de cada venta (la que el primer punto resta). */
async function forgivenRecoveredGateway(db: Db, recoveredWhere: Prisma.EscrowLedgerEntryWhereInput): Promise<number> {
  const forgiven = await debitsByInitiative(db, { account: 'GATEWAY_FEES_RECOVERED', journal: { kind: 'ENTITY_DEBT_ADJUSTMENT' } });
  if (forgiven.size === 0) return 0;
  const initiativeIds = [...forgiven.keys()];
  const [whole, charges] = await Promise.all([
    debitsByInitiative(db, { ...recoveredWhere, journal: { ...(recoveredWhere.journal as Prisma.LedgerJournalWhereInput), initiativeId: { in: initiativeIds } } }),
    db.entityRefundCharge.findMany({ where: { initiativeId: { in: initiativeIds } }, select: { initiativeId: true, gatewayCents: true } })
  ]);
  return forgivenWholeRefundGateway(charges.map((charge) => ({ forgivenCents: forgiven.get(charge.initiativeId) ?? 0, wholeRefundGatewayCents: whole.get(charge.initiativeId) ?? 0, chargeGatewayCents: charge.gatewayCents })));
}

export async function loadRefundCosts(db: Db): Promise<RefundCostSummary> {
  const korumRefunded = [...(await loadKorumSuspensionRefundIds(db))];
  const failedInitiative = { id: { notIn: korumRefunded }, format: 'BUDGET' as const, status: { in: FAILED_CAMPAIGN }, contributions: { none: { refundCause: 'KORUM_SUSPENSION' as const } } };
  // Cobros devueltos antes de liquidar: los que no tienen el asiento de la devolución tras liquidar.
  const refundedBeforeSettlement = { status: { in: REFUNDED }, ledgerJournals: { none: { idempotencyKey: { startsWith: AFTER_SETTLEMENT } } } };
  // La pasarela de los cobros devueltos enteros que ya recuperó el cargo de su venta.
  const recoveredWholeGateway: Prisma.EscrowLedgerEntryWhereInput = {
    account: 'GATEWAY_FEES_EXPENSE',
    journal: { contribution: { ...refundedBeforeSettlement, type: 'TICKET', refundCause: { in: [...CHARGED_REFUND_CAUSES] }, initiative: { entityRefundCharge: { isNot: null } } } }
  };
  const [refundedGatewayCents, refundLossesCents, refundFees, chargebackLosses, chargebackFees, chargebackFeesRecovered, bracket, breachBracketExpense, failedCampaigns, failedGatewayCents, failedFeesCents, recoveredGateway, recoveredRefundFees, forgivenGateway] = await Promise.all([
    expenseOf(db, { account: 'GATEWAY_FEES_EXPENSE', journal: { contribution: refundedBeforeSettlement } }),
    expenseOf(db, { account: 'CHARGEBACK_LOSSES', journal: { idempotencyKey: { startsWith: AFTER_SETTLEMENT } } }),
    getAccountBalance(db, 'REFUND_FEES_EXPENSE'),
    getAccountBalance(db, 'CHARGEBACK_LOSSES'),
    getAccountBalance(db, 'CHARGEBACK_FEES_EXPENSE'),
    getAccountBalance(db, 'CHARGEBACK_FEES_RECOVERED'),
    getAccountBalance(db, 'KORUM_REVENUE_BRACKET'),
    // La comisión que correspondía por un incumplimiento, neta de sus rebajas: al haber en su asiento y al debe en la rebaja (en negativo, como gasto).
    expenseOf(db, { account: 'KORUM_REVENUE_BRACKET', journal: { kind: { in: [...BREACH_COMMISSION_KINDS] } } }),
    db.initiative.count({ where: failedInitiative }),
    // El patrocinio sin campaña de un colegio con ánimo de lucro (decisión 244) no es de la campaña en que se apoya su cobro: no cuenta como coste de que fracase.
    expenseOf(db, { account: 'GATEWAY_FEES_EXPENSE', journal: { contribution: { ...refundedBeforeSettlement, initiative: failedInitiative }, NOT: ENTITY_LEVEL_SPONSORSHIP_JOURNAL } }),
    expenseOf(db, { account: 'REFUND_FEES_EXPENSE', journal: { initiative: failedInitiative, NOT: ENTITY_LEVEL_SPONSORSHIP_JOURNAL } }),
    expenseOf(db, recoveredWholeGateway),
    getAccountBalance(db, 'REFUND_FEES_RECOVERED'),
    // La pasarela recuperada que una rebaja de la deuda deshizo, en la parte de los cobros devueltos enteros.
    forgivenRecoveredGateway(db, recoveredWholeGateway)
  ]);
  return summarizeRefundCosts({
    refundedGatewayCents,
    refundLossesCents,
    refundFeesCents: refundFees.balanceCents,
    recoveredFromEntitiesCents: recoveredGateway - forgivenGateway + recoveredRefundFees.balanceCents,
    chargebackLossesCents: chargebackLosses.balanceCents - refundLossesCents,
    chargebackFeesCents: chargebackFees.balanceCents - chargebackFeesRecovered.balanceCents,
    failedCampaigns,
    failedCampaignsCostCents: failedGatewayCents + failedFeesCents,
    achievedCommissionCents: bracket.balanceCents + breachBracketExpense
  });
}
