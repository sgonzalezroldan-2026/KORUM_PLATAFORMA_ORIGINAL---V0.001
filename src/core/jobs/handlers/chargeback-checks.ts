import { getBalancesByOrganization } from '@/core/finance/ledger-balances';
import { isRootDb, type Db } from '@/lib/db';
import { raiseAlert, resolveAlertsNotIn } from '../ops-alerts';

/**
 * Conciliación diaria de los contracargos en revisión (Sprint 5.19b, auditoría financiera del sprint; Regla 02 §3). Por entidad, el libro mayor y los casos deben
 * decir lo mismo:
 * - lo que hay en `CHARGEBACKS_IN_REVIEW` = la suma de lo que está en revisión en sus casos abiertos;
 * - lo que hay en `ORG_CLAIMS_RECEIVABLE` = la suma de lo reclamado en sus casos cerrados así (hasta el Sprint 5.20c, que lo cobrará y lo restará con su asiento).
 * Una diferencia (un caso cerrado sin su asiento, un asiento sin su caso) abre la alerta crítica `RECONCILIATION_MISMATCH` de esa entidad; cuadrada, se cierra.
 */

const PREFIX = 'RECONCILIATION_MISMATCH:CHARGEBACKS:';

type Totals = { inReview: number; claimed: number };

/** Las lecturas del mismo instante (un contracargo o un cierre que se confirma entre una y otra daría una falsa alerta crítica), una tras otra dentro de la transacción. */
async function readSnapshot(db: Db) {
  const read = async (tx: Db) => {
    const balances = await getBalancesByOrganization(tx, ['CHARGEBACKS_IN_REVIEW', 'ORG_CLAIMS_RECEIVABLE']);
    const cases = await tx.chargebackCase.groupBy({ by: ['organizationId', 'status'], _sum: { amountCents: true, claimedCents: true } });
    return { balances, cases };
  };
  return isRootDb(db) ? db.$transaction((tx) => read(tx as unknown as Db), { isolationLevel: 'RepeatableRead', maxWait: 10_000, timeout: 30_000 }) : read(db);
}

export async function checkChargebackCases(db: Db, now: Date): Promise<number> {
  const { balances, cases } = await readSnapshot(db);
  const byCases = new Map<string, Totals>();
  for (const row of cases) {
    const totals = byCases.get(row.organizationId) ?? { inReview: 0, claimed: 0 };
    // Abiertos: lo que está en revisión. Cerrados: lo reclamado (solo lo llevan los reclamados).
    if (row.status === 'OPEN') totals.inReview += row._sum.amountCents ?? 0;
    else totals.claimed += row._sum.claimedCents ?? 0;
    byCases.set(row.organizationId, totals);
  }
  const wrong: string[] = [];
  for (const organizationId of new Set([...balances.keys(), ...byCases.keys()])) {
    const accounts = balances.get(organizationId) ?? [];
    const ledgerOf = (account: string) => accounts.find((row) => row.account === account)?.balanceCents ?? 0;
    const inLedger = { inReview: ledgerOf('CHARGEBACKS_IN_REVIEW'), claimed: ledgerOf('ORG_CLAIMS_RECEIVABLE') };
    const inCases = byCases.get(organizationId) ?? { inReview: 0, claimed: 0 };
    if (inLedger.inReview === inCases.inReview && inLedger.claimed === inCases.claimed) continue;
    wrong.push(`${PREFIX}${organizationId}`);
    await raiseAlert(
      db,
      {
        type: 'RECONCILIATION_MISMATCH',
        severity: 'CRITICAL',
        dedupeKey: `${PREFIX}${organizationId}`,
        organizationId,
        targetType: 'Organization',
        targetId: organizationId,
        detail: { kind: 'CHARGEBACK_MISMATCH', ledgerInReviewCents: inLedger.inReview, casesInReviewCents: inCases.inReview, ledgerClaimedCents: inLedger.claimed, casesClaimedCents: inCases.claimed }
      },
      now
    );
  }
  await resolveAlertsNotIn(db, 'RECONCILIATION_MISMATCH', wrong, now, PREFIX);
  return wrong.length;
}
