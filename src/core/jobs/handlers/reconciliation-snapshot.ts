import type { AccountBalance } from '@/core/finance/ledger-balances';
import type { LedgerAccount } from '@/generated/prisma/enums';

/**
 * Lo que comparten las conciliaciones diarias del libro mayor por entidad (Regla 02 §3): buscar el saldo de una cuenta. Las lecturas del mismo instante, con
 * `readConsistently` (`@/lib/db`): un asiento que se confirma entre una y otra daría una falsa alerta crítica.
 */

/** El saldo de una cuenta de una entidad en lo que devuelve `getBalancesByOrganization` (0 si no tiene apuntes). */
export function ledgerBalanceOf(balances: ReadonlyMap<string, readonly AccountBalance[]>, organizationId: string, account: LedgerAccount): number {
  return (balances.get(organizationId) ?? []).find((row) => row.account === account)?.balanceCents ?? 0;
}
