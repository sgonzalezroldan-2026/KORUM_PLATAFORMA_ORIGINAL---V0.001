import { spanishFiscalYear } from '@/core/checkout/checkout-rules';
import { CERTIFICATE_NOTICE_SELECT, CERTIFIED_DONATION_WHERE, certificateNoticeMessages } from '@/core/tax/certificate-notice';
import type { Db } from '@/lib/db';

/**
 * Consolidación de los donativos de una campaña conseguida (Sprint 5.22a, decisión 28; reglas en `src/core/tax/donation-consolidation.ts`). Escribe en la
 * base, así que vive aquí y no en `src/core/` (Regla 01 §4, N131 (7), Sprint 5.22b).
 */

/**
 * Marca la campaña como conseguida en `at` y pasa sus donativos de familias a ese ejercicio. Dentro de la transacción del cambio de estado, con la fila de la
 * campaña ya bloqueada por quien llama. Devuelve el ejercicio.
 *
 * Si `at` cae en un ejercicio ya cerrado cuando se procesa (`now`: una campaña reabierta que vuelve a cerrar en su fecha después del 2 de enero), sus
 * donantes no estaban en el aviso del certificado de aquel ejercicio, así que se les envía ahora, con la misma clave que el de la tarea del 2 de enero:
 * quien ya lo recibió no lo recibe otra vez (N130 (3)). Sin `notice` (los datos de demostración) no se avisa a nadie.
 */
export async function consolidateCampaignDonations(tx: Db, initiativeId: number, at: Date, notice?: { now: Date; hmacSecret: () => string }): Promise<number> {
  const fiscalYear = spanishFiscalYear(at);
  await tx.initiative.update({ where: { id: initiativeId }, data: { consolidatedAt: at } });
  // También las contracargadas: si una disputa se gana después (N36), cuentan en el ejercicio de su campaña. Las devueltas conservan el suyo.
  await tx.contribution.updateMany({ where: { initiativeId, type: 'DONATION', status: { in: ['COMPLETED', 'CHARGEBACK'] } }, data: { fiscalYear } });
  if (notice && fiscalYear < spanishFiscalYear(notice.now)) {
    const rows = await tx.contribution.findMany({ where: { ...CERTIFIED_DONATION_WHERE, initiativeId, fiscalYear }, orderBy: { id: 'asc' }, select: CERTIFICATE_NOTICE_SELECT });
    const messages = certificateNoticeMessages(rows, notice.hmacSecret(), fiscalYear);
    if (messages.length > 0) await tx.outboxMessage.createMany({ data: messages, skipDuplicates: true });
  }
  return fiscalYear;
}
