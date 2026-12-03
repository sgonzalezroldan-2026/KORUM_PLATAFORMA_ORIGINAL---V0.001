import { randomUUID } from 'node:crypto';
import { withE2eDb } from './auth-support';

/**
 * Un evento con 🚨 retorno negativo para las pruebas de la consola (Sprint 5.20a2). Desde la decisión 174 la campaña de la semilla en la que KORUM cubre la
 * pasarela (#8) ya no enciende la alarma: es una decisión del Super-Admin, no un precio mal puesto. Aquí se copia la taquilla #2 de la semilla con unos Gastos
 * de gestión digital a 0 (lo que hoy no deja publicar el bloqueo del margen negativo, pero que una taquilla anterior al Sprint 5.18b sí pudo tener): cada
 * entrada cuesta la pasarela y no deja nada. La copia **pasa a la entidad de la propia prueba** (`ownerSlug`), sin ventas ni asientos, para no tocar lo que leen
 * las demás pruebas. Devuelve su identificador y su título (único).
 */
export async function cloneLossMakingEvent(ownerSlug: string): Promise<{ id: number; title: string }> {
  const title = `E2E Taquilla sin margen ${randomUUID().slice(0, 8)}`;
  return withE2eDb(async (db) => {
    const columns = (
      await db.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'Initiative'
           AND column_name NOT IN ('id', 'walletEscrowId', 'gateCode', 'paycometEscrowOrderId', 'digitalFeeFixedCents', 'digitalFeeBps')`
      )
    ).rows.map((row) => `"${row.column_name}"`);
    // Los Gastos de gestión digital de una taquilla publicada ya no cambian (`initiative_digital_fee_locked`): se escriben al crear la copia.
    const created = await db.query<{ id: number }>(
      `INSERT INTO "Initiative" ("walletEscrowId", "digitalFeeFixedCents", "digitalFeeBps", ${columns.join(', ')})
         SELECT $1, 0, 0, ${columns.join(', ')} FROM "Initiative" WHERE "id" = 2 RETURNING "id"`,
      [`WLT-ESC-${randomUUID().slice(0, 8).toUpperCase()}`]
    );
    const id = created.rows[0]!.id;
    await db.query(
      `UPDATE "Initiative" SET "title" = $2, "organizationId" = (SELECT "id" FROM "Organization" WHERE "slug" = $3), "status" = 'FUNDRAISING', "raisedCents" = 0, "ticketsSold" = 0 WHERE "id" = $1`,
      [id, title, ownerSlug]
    );
    return { id, title };
  });
}
