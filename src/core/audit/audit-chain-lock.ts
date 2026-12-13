import { inTransaction, type Db } from '@/lib/db';

/**
 * El candado de la cadena de la auditoría (Sprint 5.11a): lo toman el sellado y las purgas que vacían algo de una fila (la red a los 12 meses, la persona con su
 * plazo). Así una purga nunca cambia una fila entre que el sellado la lee y la sella: el sello describiría lo que había antes y la comprobación lo vería como
 * una fila cambiada. Es un bloqueo consultivo de la transacción: se suelta solo al terminar.
 */
export const AUDIT_CHAIN_LOCK = 'korum:audit-chain';

export async function withAuditChainLock<R>(db: Db, fn: (tx: Db) => Promise<R>): Promise<R> {
  return inTransaction(
    db,
    async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${AUDIT_CHAIN_LOCK}))::text`;
      return fn(tx);
    },
    { timeout: 120_000 }
  );
}
