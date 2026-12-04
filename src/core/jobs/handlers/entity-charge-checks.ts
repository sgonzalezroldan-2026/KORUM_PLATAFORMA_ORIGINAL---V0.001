import { getBalancesByOrganization } from '@/core/finance/ledger-balances';
import { isRootDb, type Db } from '@/lib/db';
import { raiseAlert, resolveAlertsNotIn } from '../ops-alerts';

/**
 * Conciliación diaria del cargo a las entidades por las devoluciones que provocan (Sprint 5.20b2, decisión 179; Regla 02 §3). Por entidad, lo que el libro mayor
 * dice que debe (`ORG_CHARGES_RECEIVABLE`: el cargo entero al nacer, menos lo descontado de la liquidación de esa venta, de las liquidaciones posteriores y lo
 * que el Super-Admin rebajó o dejó de reclamar) tiene que ser lo que queda de sus deudas por cargos (`EntityDebt.outstandingCents`, Sprint 5.20c). Y cada cargo
 * que dejó deuda tiene su deuda: lo que quedó al nacer (`EntityRefundCharge.debtCents`) suma lo mismo que lo inicial de esas deudas (`originalCents`). Una
 * diferencia abre la alerta crítica `RECONCILIATION_MISMATCH` de esa entidad; cuadrada, se cierra.
 */

const PREFIX = 'RECONCILIATION_MISMATCH:ENTITY_CHARGES:';

/** Las dos lecturas del mismo instante: un cargo que nace entre una y otra daría una falsa alerta crítica. */
async function readSnapshot(db: Db) {
  const read = async (tx: Db) => {
    const balances = await getBalancesByOrganization(tx, ['ORG_CHARGES_RECEIVABLE']);
    const charges = await tx.entityRefundCharge.groupBy({ by: ['organizationId'], _sum: { debtCents: true } });
    const debts = await tx.entityDebt.groupBy({ by: ['organizationId'], where: { origin: 'REFUND_CHARGE' }, _sum: { originalCents: true, outstandingCents: true } });
    return { balances, charges, debts };
  };
  return isRootDb(db) ? db.$transaction((tx) => read(tx as unknown as Db), { isolationLevel: 'RepeatableRead', maxWait: 10_000, timeout: 30_000 }) : read(db);
}

export async function checkEntityCharges(db: Db, now: Date): Promise<number> {
  const { balances, charges, debts } = await readSnapshot(db);
  const chargeDebtOf = new Map(charges.map((row) => [row.organizationId, row._sum.debtCents ?? 0]));
  const debtOf = new Map(debts.map((row) => [row.organizationId, { original: row._sum.originalCents ?? 0, outstanding: row._sum.outstandingCents ?? 0 }]));
  const wrong: string[] = [];
  for (const organizationId of new Set([...balances.keys(), ...chargeDebtOf.keys(), ...debtOf.keys()])) {
    const ledgerCents = (balances.get(organizationId) ?? []).find((row) => row.account === 'ORG_CHARGES_RECEIVABLE')?.balanceCents ?? 0;
    const chargesCents = chargeDebtOf.get(organizationId) ?? 0;
    const debt = debtOf.get(organizationId) ?? { original: 0, outstanding: 0 };
    if (ledgerCents === debt.outstanding && chargesCents === debt.original) continue;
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
        detail: { kind: 'ENTITY_CHARGE_MISMATCH', ledgerCents, debtsOutstandingCents: debt.outstanding, chargesCents, debtsOriginalCents: debt.original }
      },
      now
    );
  }
  await resolveAlertsNotIn(db, 'RECONCILIATION_MISMATCH', wrong, now, PREFIX);
  return wrong.length;
}
