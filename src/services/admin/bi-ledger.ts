import { overGoalGatewayCents } from '@/core/finance/over-goal';
import type { LedgerAccount } from '@/generated/prisma/enums';
import type { Db } from '@/lib/db';
import { entityLevelSponsorshipFilter } from './bi-entity-sponsorship';

/**
 * Lo cobrado y lo gastado de cada iniciativa según el libro mayor (Sprint 5.1): la parte del BI que solo mira apuntes. Solo lectura.
 */

/** Cuentas del libro que alimentan los ingresos reales (6 fuentes y costes). */
export const REAL_REVENUE_ACCOUNTS: readonly LedgerAccount[] = [
  'KORUM_REVENUE_BRACKET',
  'KORUM_REVENUE_GUARANTEE',
  'KORUM_REVENUE_SPONSOR_FEE',
  'KORUM_REVENUE_TICKET_FEE',
  'KORUM_REVENUE_MAINTENANCE',
  'KORUM_REVENUE_TOPUP_FEE',
  'GATEWAY_FEES_EXPENSE',
  'GATEWAY_FEES_RECOVERED',
  'CHARGEBACK_LOSSES',
  // Tasas de PAYCOMET por cada contracargo (Sprint 5.19b, decisión 72): cuentan con los contracargos; su medida aparte, en «Coste de devolver» (Sprint 5.20a3).
  'CHARGEBACK_FEES_EXPENSE',
  // La comisión de PAYCOMET que se reclama a la entidad con un contracargo perdido (Sprint 5.20c3d, decisión 225), sin IVA: rebaja ese coste, como el cargo por
  // las devoluciones rebaja el de devolver. Si se rebaja o se revisa a su favor, el asiento la saca de nuevo y vuelve a ser coste.
  'CHARGEBACK_FEES_RECOVERED',
  // Lo que PAYCOMET cobra por cada devolución (Sprint 5.20a3, decisión 175): coste ya gastado de la iniciativa, como los contracargos.
  'REFUND_FEES_EXPENSE',
  // Lo que paga la entidad por las devoluciones que provoca (Sprint 5.20b2, decisión 179): rebaja ese coste. La gestión devuelta que vuelve a cobrar y la pasarela
  // que recupera van a sus cuentas de siempre (`KORUM_REVENUE_TICKET_FEE`, `GATEWAY_FEES_RECOVERED`).
  'REFUND_FEES_RECOVERED',
  // Lo que se deja de reclamar de un cargo por devoluciones porque la entidad no lo paga (Sprint 5.20c, decisión 193): pérdida de KORUM que resta del neto.
  'ORG_DEBT_WRITE_OFFS',
  // Penalización por incumplimiento que el Super-Admin pone a una entidad (Sprint 5.20c3, decisión 196): una indemnización sin IVA, fuera de las 6 fuentes, que
  // suma al neto. La comisión que correspondía por incumplimiento va a `KORUM_REVENUE_BRACKET` con su IVA, como cualquier comisión.
  'KORUM_REVENUE_PENALTY',
  // Lo que la entidad paga a KORUM desde su panel sin que sea una deuda (Sprint 5.20c4, decisiones 232 y 233): la aportación voluntaria, sin IVA, y la base de un
  // servicio pedido. Fuera de las 6 fuentes y de toda iniciativa: solo cuenta en lo real de cada entidad.
  'KORUM_REVENUE_ENTITY_SUPPORT',
  'KORUM_REVENUE_SERVICES'
];

export interface LedgerPerInitiative {
  guarantee: number;
  ticketFee: number;
  sponsorFee: number;
  topupFee: number;
  bracketFee: number;
  maintFee: number;
  /** Pasarela pagada a Paycomet (gasto) y la recuperada al liquidar (ingreso). */
  gatewayExpense: number;
  gatewayRecovered: number;
  chargebacks: number;
  refundFees: number;
  /** Lo que KORUM deja de reclamar del cargo por las devoluciones de esta venta porque la entidad no lo paga (Sprint 5.20c, decisión 193): una pérdida ya ocurrida. */
  debtWriteOffs: number;
  /** Penalizaciones por incumplimiento puestas por esta campaña (Sprint 5.20c3, decisión 196), netas de lo rebajado: ingreso sin IVA, fuera de las 6 fuentes. */
  penalties: number;
  /** Base de la comisión que correspondía puesta como deuda por incumplimiento (decisión 213), neta de lo rebajado: ya está en `bracketFee`. */
  breachCommission: number;
  /** Lo que se deja de reclamar de las deudas por incumplimiento de esta campaña: ya está en `debtWriteOffs`. */
  breachWriteOffs: number;
  /** Pasarela de los cobros de entradas y de las aportaciones mensuales de Mi Hucha (para su margen). */
  gatewayTicket: number;
  gatewayHucha: number;
  /** Pasarela de los cobros de comercios, que paga su gestión (Sprint 5.20a2: no entra en «KORUM cubre la pasarela»). */
  gatewaySponsor: number;
  /**
   * Pasarela de lo recaudado de más de los pagos hechos mientras KORUM cubría la pasarela (decisión 174): el pago la guardó a 0 y no se recupera al liquidar,
   * aunque KORUM la dejara de cubrir después. Se calcula con la misma regla que la que se guarda (`overGoalGatewayCents`) sobre el coste asentado del cobro.
   */
  coveredOverGoalGateway: number;
  /**
   * Ingreso del cargo de la venta que el Super-Admin rebajó (asientos `ENTITY_DEBT_ADJUSTMENT`, decisión 200) y, desde el Sprint 5.21 (N102), lo reclamado tras un
   * contracargo y su tasa de PAYCOMET que perdona, al rebajarlo o al revisar el caso a favor de la entidad: resta del neto y no enciende el 🚨.
   */
  debtForgiven: number;
  /**
   * La parte de `debtForgiven` que ya está en lo gastado (`sunkCostsOf`: lo perdonado tras un contracargo y el coste de devolver rebajado de un cargo): el
   * 🚨 la necesita como decisión, pero «Ajustar precios», que ya quita lo gastado, no debe contarla dos veces (revisión extra de la pasada final del 5.21).
   */
  debtForgivenSunk: number;
}

export const emptyLedger = (): LedgerPerInitiative => ({
  guarantee: 0, ticketFee: 0, sponsorFee: 0, topupFee: 0, bracketFee: 0, maintFee: 0, gatewayExpense: 0, gatewayRecovered: 0, chargebacks: 0, refundFees: 0, debtWriteOffs: 0, penalties: 0, breachCommission: 0, breachWriteOffs: 0, gatewayTicket: 0, gatewayHucha: 0, gatewaySponsor: 0, coveredOverGoalGateway: 0, debtForgiven: 0, debtForgivenSunk: 0
});

/** Cuentas de ingreso de un cargo a la entidad (Sprint 5.20b2) que una rebaja de su deuda deshace. */
const FORGIVABLE_ACCOUNTS: ReadonlySet<LedgerAccount> = new Set<LedgerAccount>(['KORUM_REVENUE_TICKET_FEE', 'GATEWAY_FEES_RECOVERED', 'REFUND_FEES_RECOVERED']);
/** Lo que una rebaja de lo reclamado tras un contracargo, o su revisión a favor de la entidad, lleva a pérdida (N102): lo perdonado y la tasa de PAYCOMET que deshace. */
const FORGIVABLE_CLAIM_ACCOUNTS: ReadonlySet<LedgerAccount> = new Set<LedgerAccount>(['CHARGEBACK_LOSSES', 'CHARGEBACK_FEES_RECOVERED']);
/** Las cuentas que suman a lo ya gastado de una iniciativa (`sunkCostsOf`). */
const SUNK_ACCOUNTS: ReadonlySet<LedgerAccount> = new Set<LedgerAccount>(['CHARGEBACK_LOSSES', 'CHARGEBACK_FEES_EXPENSE', 'CHARGEBACK_FEES_RECOVERED', 'REFUND_FEES_EXPENSE', 'REFUND_FEES_RECOVERED', 'ORG_DEBT_WRITE_OFFS']);

/**
 * Desde el Sprint 5.20a cada cuenta de ingreso guarda su base, así que todo lo que sale de aquí es sin IVA (la cuota está en `TAX_PAYABLE_VAT`, que no se lee).
 * Por iniciativa según el libro: ingreso de cada fuente (neto de devoluciones), costes asumidos (pasarela neta, contracargos, coste por devolver y deudas que no se
 * cobran) y la pasarela de entradas y Mi Hucha. La iniciativa sale del asiento, salvo en un patrocinio sin campaña (decisión 244): solo en lo real de la entidad.
 */
export async function loadLedgerPerInitiative(db: Db): Promise<Map<number, LedgerPerInitiative>> {
  const entries = await db.escrowLedgerEntry.findMany({
    where: { journal: { initiativeId: { not: null } }, account: { in: [...REAL_REVENUE_ACCOUNTS] } },
    select: { journalId: true, account: true, direction: true, amountCents: true, journal: { select: { initiativeId: true, kind: true, contribution: { select: { type: true, walletSubscriptionId: true, status: true, overGoalCents: true, overGoalGatewayCents: true, totalChargedCents: true, sponsor: { select: { initiativeId: true } } } } } } }
  });
  // Los asientos en los que KORUM deja de reclamar una deuda por incumplimiento: su pérdida no es un precio y el 🚨 no la cuenta (`breachWriteOffs`). Se leen
  // después de los apuntes: el movimiento nace en la transacción de su asiento, así que todo asiento ya leído tiene aquí su movimiento.
  const breachWriteOffJournals = new Set(
    (await db.entityDebtMovement.findMany({ where: { kind: 'WRITTEN_OFF', debt: { origin: 'BREACH' } }, select: { journalId: true } })).map((movement) => movement.journalId)
  );
  // Los asientos en los que el Super-Admin perdona lo reclamado tras un contracargo (rebaja o revisión a favor): una decisión suya, como la rebaja de un cargo
  // (decisión 200), y no un precio mal puesto (N102). Lo que deja de reclamar porque no se paga sigue siendo un coste ya gastado.
  const forgivenClaimJournals = new Set(
    (await db.entityDebtMovement.findMany({ where: { kind: 'FORGIVEN', debt: { origin: 'CHARGEBACK_CLAIM' } }, select: { journalId: true } })).map((movement) => movement.journalId)
  );
  const entityLevel = await entityLevelSponsorshipFilter(db);
  const byInitiative = new Map<number, LedgerPerInitiative>();
  for (const entry of entries) {
    const initiativeId = entry.journal.initiativeId;
    if (initiativeId === null || entityLevel(entry.journalId, entry.journal.contribution)) continue;
    const row = byInitiative.get(initiativeId) ?? emptyLedger();
    const signed = entry.direction === 'CREDIT' ? entry.amountCents : -entry.amountCents;
    // Una rebaja del cargo saca el ingreso de sus cuentas de siempre (gestión, pasarela y coste de devolver recuperados): se cuenta además como decisión. Lo que se
    // deja de reclamar va a `ORG_DEBT_WRITE_OFFS` y lo de un contracargo a `CHARGEBACK_LOSSES`: costes ya gastados, no rebajas.
    const forgiven =
      (entry.journal.kind === 'ENTITY_DEBT_ADJUSTMENT' && FORGIVABLE_ACCOUNTS.has(entry.account)) ||
      ((entry.journal.kind === 'CHARGEBACK_REVIEW' || forgivenClaimJournals.has(entry.journalId)) && FORGIVABLE_CLAIM_ACCOUNTS.has(entry.account));
    if (forgiven) {
      row.debtForgiven -= signed;
      if (SUNK_ACCOUNTS.has(entry.account)) row.debtForgivenSunk -= signed;
    }
    // La comisión que correspondía de una campaña al 0 % (decisión 213) entra en la cuenta del tramo y su rebaja la saca de ella: ninguna otra deuda lo toca.
    if (entry.account === 'KORUM_REVENUE_BRACKET' && (entry.journal.kind === 'ENTITY_BREACH_DEBT' || entry.journal.kind === 'ENTITY_DEBT_ADJUSTMENT')) row.breachCommission += signed;
    switch (entry.account) {
      case 'KORUM_REVENUE_GUARANTEE':
        row.guarantee += signed;
        break;
      case 'KORUM_REVENUE_TICKET_FEE':
        row.ticketFee += signed;
        break;
      case 'KORUM_REVENUE_SPONSOR_FEE':
        row.sponsorFee += signed;
        break;
      case 'KORUM_REVENUE_TOPUP_FEE':
        row.topupFee += signed;
        break;
      case 'KORUM_REVENUE_BRACKET':
        row.bracketFee += signed;
        break;
      case 'KORUM_REVENUE_MAINTENANCE':
        row.maintFee += signed;
        break;
      case 'GATEWAY_FEES_RECOVERED':
        row.gatewayRecovered += signed;
        break;
      case 'CHARGEBACK_LOSSES':
      case 'CHARGEBACK_FEES_EXPENSE':
      case 'CHARGEBACK_FEES_RECOVERED':
        row.chargebacks -= signed;
        break;
      case 'REFUND_FEES_EXPENSE':
      case 'REFUND_FEES_RECOVERED':
        row.refundFees -= signed;
        break;
      case 'ORG_DEBT_WRITE_OFFS':
        row.debtWriteOffs -= signed;
        if (breachWriteOffJournals.has(entry.journalId)) row.breachWriteOffs -= signed;
        break;
      case 'KORUM_REVENUE_PENALTY':
        row.penalties += signed;
        break;
      case 'GATEWAY_FEES_EXPENSE': {
        // Un gasto de pasarela está al debe: sube con cada cobro y baja si se corrige (un contra-asiento también cuenta).
        const cost = -signed;
        row.gatewayExpense += cost;
        const contribution = entry.journal.contribution;
        if (!contribution) break;
        if (contribution.type === 'TICKET') row.gatewayTicket += cost;
        else if (contribution.type === 'DONATION' && contribution.walletSubscriptionId !== null) row.gatewayHucha += cost;
        else if (contribution.type === 'SPONSORSHIP') row.gatewaySponsor += cost;
        // Una donación por encima de la meta que guardó su pasarela a 0 por estar cubierta (decisión 174): esa parte la cubrió KORUM a propósito. Una que la guardó
        // a 0 por la regla (un importe mínimo) da 0 también aquí; una devuelta o contracargada no cuenta (su coste es el de devolver).
        if (contribution.type === 'DONATION' && contribution.walletSubscriptionId === null && contribution.status === 'COMPLETED' && cost > 0 && contribution.overGoalCents > 0 && contribution.overGoalGatewayCents === 0) {
          row.coveredOverGoalGateway += overGoalGatewayCents({ gatewayFeeCents: cost, overGoalCents: contribution.overGoalCents, totalChargedCents: contribution.totalChargedCents });
        }
        break;
      }
      default:
        break;
    }
    byInitiative.set(initiativeId, row);
  }
  return byInitiative;
}

/**
 * Lo ya asentado en la campaña fuera de sus 6 fuentes y de la pasarela: contracargos, coste por devolver y deudas que no se cobran. Las
 * penalizaciones por incumplimiento (Sprint 5.20c3, decisión 196) van aparte (`penaltiesCents`): son ingreso de KORUM sin IVA, de ninguna fuente.
 */
export const sunkCostsOf = (money: LedgerPerInitiative): number => money.chargebacks + money.refundFees + money.debtWriteOffs;
