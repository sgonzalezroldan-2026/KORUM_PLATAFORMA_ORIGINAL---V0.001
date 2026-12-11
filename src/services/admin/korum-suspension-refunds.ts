import type { Db } from '@/lib/db';

/**
 * Las iniciativas que KORUM canceló o devolvió al devolver el dinero de una suspensión (decisiones 238 y 241): ventas y eventos cancelados y campañas con
 * presupuesto devueltas, según su auditoría, que se escribe al decidirlo (con devoluciones o sin ellas: todo gastado, o una campaña sin nada aportado). La
 * leen el BI y el coste de las devoluciones de la portada, para que las dos cuenten lo mismo desde la decisión y no desde la primera devolución (N120).
 */
export async function loadKorumSuspensionRefundIds(db: Db): Promise<Set<number>> {
  const rows = await db.auditLog.findMany({
    where: { targetType: 'Initiative', action: { in: ['voucher.sale_cancelled', 'initiative.status_changed'] }, metadataJson: { path: ['reason'], equals: 'SUSPENSION_REFUND' } },
    select: { targetId: true }
  });
  return new Set(rows.map((row) => Number(row.targetId)));
}
