import { chargebackReference } from '@/core/finance/chargeback-review-rules';
import type { DossierContributionView } from '@/core/dossier/dossier-model';
import type { Db } from '@/lib/db';

/**
 * Lo que el expediente de una aportación añade para discutir un contracargo con el banco (Sprint 5.19b, decisión 72): cada lectura de su QR en la puerta o en el
 * puesto de canje (cuándo, cuántas entradas o vales, si se aceptó y si se leyó sin red) y el caso de contracargo, si lo hay. Sin datos de quien pagó ni de quien
 * leyó el QR. Separado de `dossier.service.ts` por tamaño (Regla 04 §3).
 */

const CHECK_IN_LIMIT = 50;

/** `hasPass`: el cobro es una entrada o una compra de vales (si no, no hay QR que leer y no se consulta). */
export async function loadContributionEvidence(db: Db, contributionId: number, hasPass: boolean): Promise<Pick<DossierContributionView, 'checkIns' | 'chargebackCase'>> {
  // Una consulta tras otra: el expediente se lee dentro de una transacción.
  const checkIns = !hasPass ? [] : await db.ticketCheckIn.findMany({ where: { ticketPass: { contributionId } }, orderBy: { id: 'desc' }, take: CHECK_IN_LIMIT, select: { createdAt: true, quantity: true, accepted: true, offline: true } });
  const chargebackCase = await db.chargebackCase.findUnique({ where: { contributionId }, select: { id: true, status: true, outcome: true, amountCents: true, claimableCents: true, openedAt: true, resolvedAt: true } });
  return {
    checkIns: checkIns.reverse().map((row) => ({ at: row.createdAt, quantity: row.quantity, accepted: row.accepted, offline: row.offline })),
    chargebackCase: chargebackCase ? (({ id, ...rest }) => ({ reference: chargebackReference(id), ...rest }))(chargebackCase) : null
  };
}
