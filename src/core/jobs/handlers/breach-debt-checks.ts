import { getBalancesByOrganization } from '@/core/finance/ledger-balances';
import { isRootDb, type Db } from '@/lib/db';
import { raiseAlert, resolveAlertsNotIn } from '../ops-alerts';

/**
 * Conciliación diaria de las deudas que el Super-Admin pone a mano por un incumplimiento (Sprint 5.20c3, decisión 196; Regla 02 §3). Por entidad, lo que el libro
 * mayor dice que debe por ellas (`ORG_BREACH_RECEIVABLE`: cada deuda entera al nacer, menos lo descontado de sus liquidaciones, lo pagado desde el panel y lo que
 * el Super-Admin rebajó o dejó de reclamar) tiene que ser lo que queda de esas deudas (`EntityDebt.outstandingCents`, origen `BREACH`). Y lo que nació en el libro
 * (los cargos de los asientos `ENTITY_BREACH_DEBT`) suma lo mismo que lo inicial de esas deudas (`originalCents`). Una diferencia abre la alerta crítica
 * `RECONCILIATION_MISMATCH` de esa entidad; cuadrada, se cierra.
 */

const PREFIX = 'RECONCILIATION_MISMATCH:BREACH_DEBTS:';

/** Las tres lecturas del mismo instante: una deuda que nace entre una y otra daría una falsa alerta crítica. */
async function readSnapshot(db: Db) {
  const read = async (tx: Db) => {
    const balances = await getBalancesByOrganization(tx, ['ORG_BREACH_RECEIVABLE']);
    const births = await tx.escrowLedgerEntry.groupBy({
      by: ['organizationId'],
      where: { account: 'ORG_BREACH_RECEIVABLE', direction: 'DEBIT', journal: { kind: 'ENTITY_BREACH_DEBT' } },
      _sum: { amountCents: true }
    });
    const debts = await tx.entityDebt.groupBy({ by: ['organizationId'], where: { origin: 'BREACH' }, _sum: { originalCents: true, outstandingCents: true } });
    return { balances, births, debts };
  };
  return isRootDb(db) ? db.$transaction((tx) => read(tx as unknown as Db), { isolationLevel: 'RepeatableRead', maxWait: 10_000, timeout: 30_000 }) : read(db);
}

export async function checkBreachDebts(db: Db, now: Date): Promise<number> {
  const { balances, births, debts } = await readSnapshot(db);
  const bornOf = new Map<string, number>();
  for (const row of births) if (row.organizationId !== null) bornOf.set(row.organizationId, row._sum.amountCents ?? 0);
  const debtOf = new Map(debts.map((row) => [row.organizationId, { original: row._sum.originalCents ?? 0, outstanding: row._sum.outstandingCents ?? 0 }]));
  const wrong: string[] = [];
  for (const organizationId of new Set([...balances.keys(), ...bornOf.keys(), ...debtOf.keys()])) {
    const ledgerCents = (balances.get(organizationId) ?? []).find((row) => row.account === 'ORG_BREACH_RECEIVABLE')?.balanceCents ?? 0;
    const bornCents = bornOf.get(organizationId) ?? 0;
    const debt = debtOf.get(organizationId) ?? { original: 0, outstanding: 0 };
    if (ledgerCents === debt.outstanding && bornCents === debt.original) continue;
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
        detail: { kind: 'BREACH_DEBT_MISMATCH', ledgerCents, debtsOutstandingCents: debt.outstanding, bornCents, debtsOriginalCents: debt.original }
      },
      now
    );
  }
  await resolveAlertsNotIn(db, 'RECONCILIATION_MISMATCH', wrong, now, PREFIX);
  return wrong.length;
}
