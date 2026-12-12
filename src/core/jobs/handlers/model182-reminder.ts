import { CONSOLIDATED_DONATION_WHERE, MERCHANT_DONATION_WHERE } from '@/core/tax/donation-consolidation';
import { madridYear } from '@/core/privacy/retention-policy';
import { CERTIFICATE_NOTICE_SELECT, CERTIFIED_DONATION_WHERE, certificateNoticeMessages } from '@/core/tax/certificate-notice';
import type { Db } from '@/lib/db';
import type { JobHandler } from '../job-types';
import { notifySigners } from '../notify';

/**
 * `MODEL182_REMINDER` (2 de enero): recuerda a quienes firman, en cada entidad con la Ley 49/2002 verificada que cobró donaciones el
 * ejercicio anterior, que ya pueden exportar el Modelo 182. Las entradas no cuentan (Regla 02 §8); solo los donativos que cuentan en ese ejercicio:
 * los de campañas conseguidas en él (Sprint 5.22a, decisión 28) y las donaciones de comercios. Un aviso por entidad y ejercicio, aunque la tarea se repita.
 *
 * Además (Sprint 3.7), avisa a cada **donante con certificado fiscal** de ese ejercicio (`tax.certificateReady`, con el enlace a
 * `/mi-cuenta/certificados`): un único email por persona y ejercicio aunque haya donado a varias entidades o la tarea se repita. La persona se
 * identifica por su email canónico, que en la clave del aviso va solo como HMAC.
 */

async function notifyCertificateDonors(db: Db, hmacSecret: string, fiscalYear: number, batchSize: number): Promise<number> {
  let cursor: number | undefined;
  let notified = 0;
  for (;;) {
    const rows = await db.contribution.findMany({
      where: { ...CERTIFIED_DONATION_WHERE, fiscalYear },
      orderBy: { id: 'asc' },
      take: batchSize,
      ...(cursor === undefined ? {} : { skip: 1, cursor: { id: cursor } }),
      select: CERTIFICATE_NOTICE_SELECT
    });
    const messages = certificateNoticeMessages(rows, hmacSecret, fiscalYear);
    if (messages.length > 0) notified += (await db.outboxMessage.createMany({ data: messages, skipDuplicates: true })).count;
    const last = rows.at(-1);
    if (!last || rows.length < batchSize) break;
    cursor = last.id;
  }
  return notified;
}

export const model182ReminderHandler: JobHandler = async ({ db, now, batchSize, deps }) => {
  // El ejercicio anterior en la hora de España (N49): el 1 de enero a las 00:30 de Madrid ya es el año nuevo.
  const fiscalYear = madridYear(now) - 1;
  let cursor: string | undefined;
  let processed = 0;
  let notified = 0;
  for (;;) {
    const organizations = await db.organization.findMany({
      where: { ley49: true, ley49VerifiedAt: { not: null }, archivedAt: null, contributions: { some: { fiscalYear, OR: [CONSOLIDATED_DONATION_WHERE, MERCHANT_DONATION_WHERE] } } },
      orderBy: { id: 'asc' },
      take: batchSize,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      select: { id: true }
    });
    for (const { id } of organizations) notified += await notifySigners(db, id, 'model182.reminder', `${id}:${fiscalYear}`, { fiscalYear });
    processed += organizations.length;
    const last = organizations.at(-1);
    if (!last || organizations.length < batchSize) break;
    cursor = last.id;
  }
  const donorsNotified = await notifyCertificateDonors(db, deps.hmacSecret(), fiscalYear, batchSize);
  return { processed, hasMore: false, detail: { fiscalYear, notified, donorsNotified } };
};
