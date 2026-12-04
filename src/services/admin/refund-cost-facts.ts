import { CHARGED_REFUND_CAUSES } from '@/core/finance/entity-refund-charge';
import { getAccountBalance } from '@/core/finance/ledger-balances';
import { summarizeRefundCosts, type RefundCostSummary } from '@/core/finance/refund-costs';
import type { Prisma } from '@/generated/prisma/client';
import type { ContributionStatus, InitiativeStatus } from '@/generated/prisma/enums';
import type { Db } from '@/lib/db';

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
 *   no es un coste y no se resta) y el coste de devolver que recuperan los cargos (`REFUND_FEES_RECOVERED`), sin IVA.
 * - Una campaña fallida es una campaña con presupuesto que se devolvió o se está devolviendo (`REFUNDING`, `REFUNDED`) porque no se consiguió: no la que KORUM
 *   devolvió por una suspensión. Su coste, la comisión de sus cobros devueltos y lo que PAYCOMET cobró por devolverlos.
 */

const REFUNDED: ContributionStatus[] = ['REFUNDED', 'REFUND_PENDING'];
const FAILED_CAMPAIGN: InitiativeStatus[] = ['REFUNDING', 'REFUNDED'];
const AFTER_SETTLEMENT = 'payment:refund-after-settlement:';

/** Saldo de una cuenta de gasto (crece al debe) sobre los apuntes que cumplan `where`. */
async function expenseOf(db: Db, where: Prisma.EscrowLedgerEntryWhereInput): Promise<number> {
  const rows = await db.escrowLedgerEntry.groupBy({ by: ['direction'], where, _sum: { amountCents: true } });
  const sumOf = (direction: 'DEBIT' | 'CREDIT') => rows.find((row) => row.direction === direction)?._sum.amountCents ?? 0;
  return sumOf('DEBIT') - sumOf('CREDIT');
}

export async function loadRefundCosts(db: Db): Promise<RefundCostSummary> {
  const failedInitiative = { format: 'BUDGET' as const, status: { in: FAILED_CAMPAIGN }, contributions: { none: { refundCause: 'KORUM_SUSPENSION' as const } } };
  // Cobros devueltos antes de liquidar: los que no tienen el asiento de la devolución tras liquidar.
  const refundedBeforeSettlement = { status: { in: REFUNDED }, ledgerJournals: { none: { idempotencyKey: { startsWith: AFTER_SETTLEMENT } } } };
  const [refundedGatewayCents, refundLossesCents, refundFees, chargebackLosses, chargebackFees, bracket, failedCampaigns, failedGatewayCents, failedFeesCents, recoveredGateway, recoveredRefundFees] = await Promise.all([
    expenseOf(db, { account: 'GATEWAY_FEES_EXPENSE', journal: { contribution: refundedBeforeSettlement } }),
    expenseOf(db, { account: 'CHARGEBACK_LOSSES', journal: { idempotencyKey: { startsWith: AFTER_SETTLEMENT } } }),
    getAccountBalance(db, 'REFUND_FEES_EXPENSE'),
    getAccountBalance(db, 'CHARGEBACK_LOSSES'),
    getAccountBalance(db, 'CHARGEBACK_FEES_EXPENSE'),
    getAccountBalance(db, 'KORUM_REVENUE_BRACKET'),
    db.initiative.count({ where: failedInitiative }),
    expenseOf(db, { account: 'GATEWAY_FEES_EXPENSE', journal: { contribution: { ...refundedBeforeSettlement, initiative: failedInitiative } } }),
    expenseOf(db, { account: 'REFUND_FEES_EXPENSE', journal: { initiative: failedInitiative } }),
    expenseOf(db, { account: 'GATEWAY_FEES_EXPENSE', journal: { contribution: { ...refundedBeforeSettlement, type: 'TICKET', refundCause: { in: [...CHARGED_REFUND_CAUSES] }, initiative: { entityRefundCharge: { isNot: null } } } } }),
    getAccountBalance(db, 'REFUND_FEES_RECOVERED')
  ]);
  return summarizeRefundCosts({
    refundedGatewayCents,
    refundLossesCents,
    refundFeesCents: refundFees.balanceCents,
    recoveredFromEntitiesCents: recoveredGateway + recoveredRefundFees.balanceCents,
    chargebackLossesCents: chargebackLosses.balanceCents - refundLossesCents,
    chargebackFeesCents: chargebackFees.balanceCents,
    failedCampaigns,
    failedCampaignsCostCents: failedGatewayCents + failedFeesCents,
    achievedCommissionCents: bracket.balanceCents
  });
}
