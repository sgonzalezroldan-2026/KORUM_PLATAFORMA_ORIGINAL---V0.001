import { getBalancesByOrganization } from '@/core/finance/ledger-balances';
import { isRootDb, type Db } from '@/lib/db';
import { raiseAlert, resolveAlertsNotIn } from '../ops-alerts';

/**
 * Conciliación diaria del cargo a las entidades por las devoluciones que provocan (Sprint 5.20b2, decisión 179; Regla 02 §3). Por entidad, lo que el libro mayor
 * dice que debe (`ORG_CHARGES_RECEIVABLE`: el cargo entero al nacer, menos lo descontado de sus liquidaciones) tiene que ser la suma de la deuda de sus cargos
 * (`EntityRefundCharge.debtCents`), hasta el Sprint 5.20c, que la cobrará y la restará con su asiento. Una diferencia abre la alerta crítica
 * `RECONCILIATION_MISMATCH` de esa entidad; cuadrada, se cierra.
 */

const PREFIX = 'RECONCILIATION_MISMATCH:ENTITY_CHARGES:';

/** Las dos lecturas del mismo instante: un cargo que nace entre una y otra daría una falsa alerta crítica. */
async function readSnapshot(db: Db) {
  const read = async (tx: Db) => {
    const balances = await getBalancesByOrganization(tx, ['ORG_CHARGES_RECEIVABLE']);
    const charges = await tx.entityRefundCharge.groupBy({ by: ['organizationId'], _sum: { debtCents: true } });
    return { balances, charges };
  };
  return isRootDb(db) ? db.$transaction((tx) => read(tx as unknown as Db), { isolationLevel: 'RepeatableRead', maxWait: 10_000, timeout: 30_000 }) : read(db);
}

export async function checkEntityCharges(db: Db, now: Date): Promise<number> {
  const { balances, charges } = await readSnapshot(db);
  const debtOf = new Map(charges.map((row) => [row.organizationId, row._sum.debtCents ?? 0]));
  const wrong: string[] = [];
  for (const organizationId of new Set([...balances.keys(), ...debtOf.keys()])) {
    const ledgerCents = (balances.get(organizationId) ?? []).find((row) => row.account === 'ORG_CHARGES_RECEIVABLE')?.balanceCents ?? 0;
    const chargesCents = debtOf.get(organizationId) ?? 0;
    if (ledgerCents === chargesCents) continue;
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
        detail: { kind: 'ENTITY_CHARGE_MISMATCH', ledgerCents, chargesCents }
      },
      now
    );
  }
  await resolveAlertsNotIn(db, 'RECONCILIATION_MISMATCH', wrong, now, PREFIX);
  return wrong.length;
}
