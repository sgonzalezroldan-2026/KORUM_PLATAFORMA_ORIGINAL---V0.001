import type { Prisma } from '@/generated/prisma/client';
import type { KorumPrismaClient } from '@/lib/prisma';
import { inTransaction } from '@/lib/db';

/**
 * Liquidaciones ya aprobadas, enviándose o enviadas para las pruebas (Sprint 5.11c, P18 (10) (a)). La base no deja crear una liquidación que no espere firmas:
 * se crea como en la aplicación, esperando firmas, y recorre después sus estados uno a uno (como `settleSeedPayout` en la semilla), pasando por las mismas
 * guardas que una real. Para aprobarla necesita su confirmación del destino del dinero (`purposeConfirmedAt`) o la marca de una salida sin firmas.
 */

type PayoutData = Prisma.EscrowPayoutUncheckedCreateInput;

/** Una liquidación de campaña en el estado que pida la prueba. La marca de la entrega automática se pone al aprobarla, como en la aplicación. */
export async function createPayout(db: KorumPrismaClient, data: PayoutData): Promise<Prisma.EscrowPayoutGetPayload<object>> {
  const { status = 'PENDING_DOUBLE_CHECK', approvedAt, executedAt, destinationSplitId, paycometTransferId, autoDeliveredAt, ...pending } = data;
  const created = await db.escrowPayout.create({ data: { ...pending, status: 'PENDING_DOUBLE_CHECK' } });
  if (status === 'PENDING_DOUBLE_CHECK') return created;
  if (status === 'CANCELLED') throw new Error('Una liquidación anulada se prueba anulando su campaña, no al crearla.');
  // Solo las fechas que da la prueba: una prueba que no las da comprueba lo que se lee sin ellas (como antes del Sprint 5.11c).
  const approvedOn = approvedAt ?? autoDeliveredAt ?? null;
  let payout = await db.escrowPayout.update({
    where: { id: created.id },
    data: { status: 'APPROVED', approvedAt: approvedOn, destinationSplitId: destinationSplitId ?? null, ...(autoDeliveredAt ? { autoDeliveredAt } : {}) }
  });
  if (status === 'APPROVED') return payout;
  payout = await db.escrowPayout.update({ where: { id: created.id }, data: { status: 'PROCESSING' } });
  if (status === 'PROCESSING') return payout;
  if (status === 'FAILED') return db.escrowPayout.update({ where: { id: created.id }, data: { status: 'FAILED' } });
  return db.escrowPayout.update({ where: { id: created.id }, data: { status: 'EXECUTED', executedAt: executedAt ?? null, paycometTransferId: paycometTransferId ?? null } });
}

/**
 * Una liquidación **antigua** hacia un proveedor (anterior al Sprint 5.19, decisión 36), tal como quedó en la base. Hoy ninguna nace así ni se puede aprobar
 * hacia un proveedor: se escribe con las guardas apagadas solo en esta transacción (`session_replication_role = replica`), para probar que el código la lee
 * y no la deja firmar, aprobar ni enviar.
 */
export async function createLegacyPayout(db: KorumPrismaClient, data: PayoutData): Promise<Prisma.EscrowPayoutGetPayload<object>> {
  return inTransaction(db, async (tx) => {
    await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
    return tx.escrowPayout.create({ data });
  });
}
