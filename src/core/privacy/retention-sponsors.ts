import type { Db } from '@/lib/db';
import { daysBefore, fiscalCutoff, RETENTION, yearsAfter } from './retention-policy';

/**
 * Plazos de los datos de los comercios (tabla de plazos §3.8, `L-039`, Sprint 5.16c), en la tarea semanal `DATA_RETENTION_PURGE`. Se vacían los datos, nunca la fila:
 * el comercio sigue en el libro mayor, en sus facturas (que guardan su propia copia del NIF) y en el registro de actividad, con su nombre comercial.
 *
 * - **Contacto** (persona, teléfono, email, dirección y web): en publicidad, mientras dure su distintivo y 1 año más, fila a fila (cada año es una fila); en donación,
 *   5 años desde la última donación del mismo comercio en la entidad (decisión 52), por su NIF.
 * - **Datos de facturación** (NIF cifrado y su huella, razón social y domicilio fiscal de la factura): 6 años desde el cierre del ejercicio de su último cobro, por su NIF.
 *
 * Se busca por comercio (entidad y huella del NIF) y por su último cobro: un comercio que sigue activo no ocupa el lote de los que ya vencieron.
 */

const EMPTY_CONTACT = { contactPerson: '', phone: '', email: '', address: '', website: '' };

export async function purgeSponsorContacts(db: Db, now: Date, limit: number): Promise<number> {
  let purged = 0;
  // Publicidad: cada año es una fila con su distintivo.
  const advertising = await db.sponsor.findMany({
    where: { mode: 'ADVERTISING', contactPurgedAt: null, paidAt: { not: null }, expiresAt: { lt: daysBefore(now, RETENTION.sponsorContactDaysAfterBadge) } },
    orderBy: { id: 'asc' },
    take: limit,
    select: { id: true }
  });
  if (advertising.length > 0) purged += (await db.sponsor.updateMany({ where: { id: { in: advertising.map((row) => row.id) }, contactPurgedAt: null }, data: { ...EMPTY_CONTACT, contactPurgedAt: now } })).count;

  // Donación: 5 años desde la última donación del mismo comercio.
  const cutoff = yearsAfter(now, -RETENTION.donorSponsorContactYears);
  const donating = { mode: 'DONATION' as const, contactPurgedAt: null, paidAt: { not: null } };
  const groups = await db.sponsor.groupBy({ by: ['organizationId', 'cifHmac'], where: { ...donating, cifHmac: { not: null } }, _max: { paidAt: true }, having: { paidAt: { _max: { lt: cutoff } } }, orderBy: { organizationId: 'asc' }, take: limit });
  for (const group of groups) {
    if (group.cifHmac === null) continue;
    purged += (await db.sponsor.updateMany({ where: { ...donating, organizationId: group.organizationId, cifHmac: group.cifHmac, paidAt: { lt: cutoff } }, data: { ...EMPTY_CONTACT, contactPurgedAt: now } })).count;
  }
  // Sin NIF reconocible (filas anteriores al 5.16a): cada fila por su fecha.
  const orphans = await db.sponsor.findMany({ where: { ...donating, cifHmac: null, paidAt: { lt: cutoff } }, take: limit, select: { id: true } });
  if (orphans.length > 0) purged += (await db.sponsor.updateMany({ where: { id: { in: orphans.map((row) => row.id) }, contactPurgedAt: null }, data: { ...EMPTY_CONTACT, contactPurgedAt: now } })).count;
  return purged;
}

export async function purgeSponsorBilling(db: Db, now: Date, limit: number): Promise<number> {
  const cutoff = fiscalCutoff(now, RETENTION.fiscalYears);
  const empty = { cifEnc: null, cifKeyVersion: null, cifHmac: null, billingName: '', billingAddress: '', billingPurgedAt: now };
  let purged = 0;
  // El NIF sirve mientras el comercio tenga cobros dentro del plazo (sus facturas y el reconocimiento por NIF): se vacía cuando vence el último.
  const groups = await db.sponsor.groupBy({ by: ['organizationId', 'cifHmac'], where: { billingPurgedAt: null, paidAt: { not: null }, cifHmac: { not: null } }, _max: { paidAt: true }, having: { paidAt: { _max: { lt: cutoff } } }, orderBy: { organizationId: 'asc' }, take: limit });
  for (const group of groups) {
    if (group.cifHmac === null) continue;
    purged += (await db.sponsor.updateMany({ where: { organizationId: group.organizationId, cifHmac: group.cifHmac, billingPurgedAt: null, paidAt: { lt: cutoff } }, data: empty })).count;
  }
  const orphans = await db.sponsor.findMany({ where: { billingPurgedAt: null, cifHmac: null, paidAt: { lt: cutoff } }, take: limit, select: { id: true } });
  if (orphans.length > 0) purged += (await db.sponsor.updateMany({ where: { id: { in: orphans.map((row) => row.id) }, billingPurgedAt: null }, data: empty })).count;
  return purged;
}

/**
 * Destinatario de las facturas completas de KORUM (tabla de plazos §3.1, Sprint 5.20b): 6 años desde el cierre del ejercicio en que se emitió cada una se borran su
 * nombre, su NIF y su domicilio. Quedan el número, los importes, las líneas y la huella encadenada, y la factura dice que su destinatario se borró. Las
 * simplificadas no tienen destinatario. La base de datos solo deja tocar el destinatario para esto (`Invoice_immutable_guard`).
 */
export async function purgeInvoiceRecipients(db: Db, now: Date, limit: number): Promise<number> {
  const due = await db.invoice.findMany({
    where: { purgedAt: null, issuedAt: { lt: fiscalCutoff(now, RETENTION.fiscalYears) }, OR: [{ recipientName: { not: null } }, { recipientTaxIdEnc: { not: null } }, { recipientAddress: { not: null } }] },
    orderBy: { id: 'asc' },
    take: limit,
    select: { id: true }
  });
  if (due.length === 0) return 0;
  return (
    await db.invoice.updateMany({
      where: { id: { in: due.map((row) => row.id) }, purgedAt: null },
      data: { recipientName: null, recipientTaxIdEnc: null, recipientTaxIdKeyVersion: null, recipientAddress: null, purgedAt: now }
    })
  ).count;
}

/**
 * El logotipo de un comercio cuyo distintivo acabó (Sprint 5.24a, `L-102`): deja de estar publicado y la limpieza diaria lo borra del almacén. Una renovación
 * comparte el fichero con el año anterior, así que solo se retira cuando ninguna fila que lo usa sigue vigente, pendiente o dentro del plazo para renovar.
 */
export async function retireExpiredSponsorLogos(db: Db, now: Date, limit: number): Promise<number> {
  const cutoff = daysBefore(now, RETENTION.sponsorLogoDaysAfterBadge);
  const files = await db.fileAsset.findMany({
    where: { purpose: 'SPONSOR_LOGO', deletedAt: null, sponsorLogos: { some: {}, every: { expiresAt: { lt: cutoff }, status: { not: 'PENDING' } } } },
    take: limit,
    select: { id: true }
  });
  if (files.length === 0) return 0;
  const ids = files.map((file) => file.id);
  // Primero el fichero: si el segundo paso fallara, queda retirado igual y la referencia muerta no se sirve (`publicFileId`). Al revés, el fichero quedaría
  // publicado sin ninguna fila que lo busque.
  const { count } = await db.fileAsset.updateMany({ where: { id: { in: ids }, deletedAt: null }, data: { deletedAt: now } });
  await db.sponsor.updateMany({ where: { logoFileId: { in: ids } }, data: { logoFileId: null } });
  return count;
}
