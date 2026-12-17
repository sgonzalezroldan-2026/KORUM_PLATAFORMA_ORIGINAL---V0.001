import { SIGNER_ROLES } from '@/core/security/double-check-evaluation';
import type { Prisma } from '@/generated/prisma/client';
import type { Db } from '@/lib/db';

/**
 * Avisos de las tareas programadas a quienes firman en una entidad (`DIRECTOR` y `COSIGNER`). Se escriben en la bandeja de salida
 * (`OutboxMessage`) dentro de la transacción del cambio que los provoca; el envío es del Sprint 2.6. La clave de idempotencia lleva
 * el motivo y a la persona, así que repetir la tarea no duplica el aviso. Las plantillas (`templateKey`) las define el catálogo de
 * EXPERIENCIA_DE_PRODUCTO §4; aquí solo se fijan sus nombres.
 */
export async function notifySigners(db: Db, organizationId: string, templateKey: string, subjectKey: string, payload: Prisma.InputJsonObject, onlyUsers: Prisma.UserWhereInput = {}): Promise<number> {
  const signers = await db.organizationMember.findMany({
    where: { organizationId, role: { in: [...SIGNER_ROLES] }, user: { AND: [{ gdprAnonymizedAt: null, isSuperadmin: false }, onlyUsers] } },
    select: { userId: true, user: { select: { email: true, locale: true } } }
  });
  const data = signers.map((signer) => ({
    idempotencyKey: `${templateKey}:${subjectKey}:${signer.userId}`,
    templateKey,
    locale: signer.user.locale,
    toAddress: signer.user.email,
    userId: signer.userId,
    organizationId,
    payloadJson: payload
  }));
  if (data.length === 0) return 0;
  const { count } = await db.outboxMessage.createMany({ data, skipDuplicates: true });
  return count;
}

/**
 * Como `notifySigners`, pero devuelve los identificadores de los avisos de ese motivo para enviarlos al momento (Sprint 5.24a). Los busca por el prefijo de su clave,
 * así que también encuentra los que ya estaban en la bandeja con la misma clave.
 */
export async function notifySignersQueued(db: Db, organizationId: string, templateKey: string, subjectKey: string, payload: Prisma.InputJsonObject): Promise<number[]> {
  await notifySigners(db, organizationId, templateKey, subjectKey, payload);
  const queued = await db.outboxMessage.findMany({ where: { templateKey, idempotencyKey: { startsWith: `${templateKey}:${subjectKey}:` } }, select: { id: true } });
  return queued.map((row) => row.id);
}

/**
 * Aviso a las personas de KORUM (Super-Admin), en la misma transacción del cambio que lo provoca (Sprint 5.24a, `L-008`). Devuelve los identificadores para enviarlos al
 * momento: lo que corre prisa no puede esperar a la tarea diaria.
 */
export async function notifySuperadmins(db: Db, templateKey: string, subjectKey: string, payload: Prisma.InputJsonObject): Promise<number[]> {
  const admins = await db.user.findMany({ where: { isSuperadmin: true, gdprAnonymizedAt: null }, select: { id: true, email: true, locale: true } });
  if (admins.length === 0) return [];
  const data = admins.map((admin) => ({ idempotencyKey: `${templateKey}:${subjectKey}:${admin.id}`, templateKey, locale: admin.locale, toAddress: admin.email, userId: admin.id, payloadJson: payload }));
  await db.outboxMessage.createMany({ data, skipDuplicates: true });
  const queued = await db.outboxMessage.findMany({ where: { idempotencyKey: { in: data.map((row) => row.idempotencyKey) } }, select: { id: true } });
  return queued.map((row) => row.id);
}
