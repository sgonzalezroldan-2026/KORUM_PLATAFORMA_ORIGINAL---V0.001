import { randomUUID } from 'node:crypto';
import { SIGNER_ROLES } from '@/core/security/double-check-evaluation';
import type { Db } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { requireOwnedResource } from '@/repositories/ownership';
import { authorizeTenant, recordAudit, recordCrossTenantAttempt, ResourceNotFoundError, TenantAccessError, type SessionActor } from '@/repositories/tenant-guard';
import { DIRECT_UPLOAD_PURGE_AFTER_MS, DIRECT_UPLOAD_RULES, DIRECT_UPLOAD_TTL_MS, DIRECT_UPLOADS_PER_HOUR, directUploadRejection, fileExtension, stagingObjectKey, type DirectUploadPurpose } from './direct-upload-rules';
import { FileRejectedError } from './file-asset.service';
import { PRIVATE_BUCKET, StorageError, type StorageProvider } from './storage-provider';

/**
 * Subida directa al almacén (Sprint 5.11b, P18.4; reglas en `direct-upload-rules.ts`). Dos pasos:
 *
 * 1. `startDirectUpload`: una persona que firma por la entidad, con el segundo factor de esta sesión, pide permiso para subir un fichero de un uso concreto.
 *    Se anota (`PendingUpload`: entidad, uso, quién, tipo declarado y tamaño) y se le da una URL firmada para subirlo a la zona de espera del cubo privado.
 * 2. `takeDirectUpload`: al confirmar (la ruta de siempre, con el identificador del permiso en lugar del fichero), el servidor lo reclama, solo si es de esa
 *    misma persona, de esa entidad y de ese uso, y no ha caducado ni se ha usado; lee lo subido sin pasar del tope y lo borra de la zona de espera. Quien llama
 *    sigue con el camino de siempre (`publishAchievementPhoto`, `uploadPayoutInvoice`), que vuelve a comprobarlo todo y valida el contenido con `uploadFile`.
 *
 * El permiso no da ningún derecho: es solo dónde está el fichero. Un identificador robado no sirve a otra persona, y uno ya usado no sirve dos veces.
 */

export type DirectUploadFailure = 'RATE_LIMITED' | 'NOT_FOUND' | 'MISSING';

export class DirectUploadError extends Error {
  readonly reason: DirectUploadFailure;

  constructor(reason: DirectUploadFailure) {
    super(`Subida directa rechazada: ${reason}.`);
    this.name = 'DirectUploadError';
    this.reason = reason;
  }
}

export interface StartDirectUploadInput {
  organizationId: string;
  purpose: DirectUploadPurpose;
  initiativeId: number;
  sizeBytes: number;
  mimeType: string;
  fileName?: string;
}

export interface DirectUploadGrant {
  uploadId: string;
  url: string;
  headers: Record<string, string>;
}

/**
 * El permiso se autoriza con la acción de lo que se va a hacer con el fichero, no con una propia: así sigue las mismas reglas, también con la entidad o la
 * campaña suspendidas (el justificante de una liquidación se sube también suspendida; las fotos de un logro, no).
 */
const ACTION_OF: Record<DirectUploadPurpose, string> = { INITIATIVE_BEFORE: 'achievement.photo', INITIATIVE_AFTER: 'achievement.photo', PROVIDER_INVOICE: 'payout.invoice_upload' };

async function requireSignerWithSecondFactor(db: KorumPrismaClient, actor: SessionActor, input: StartDirectUploadInput): Promise<string> {
  const action = ACTION_OF[input.purpose];
  if (actor.kind !== 'user' || actor.secondFactor !== true) {
    await recordAudit(db, actor, { action: 'tenant.access_denied', organizationId: input.organizationId, targetType: 'Initiative', targetId: String(input.initiativeId), metadata: { reason: 'SECOND_FACTOR_REQUIRED', attempted: action } });
    throw new TenantAccessError(actor.kind === 'user' ? 'ROLE_NOT_ALLOWED' : 'ANONYMOUS');
  }
  await authorizeTenant(db, actor, input.organizationId, { roles: SIGNER_ROLES, action, targetType: 'Initiative', targetId: input.initiativeId, allowSuperadmin: false });
  // Una campaña de otra entidad responde igual que una que no existe, y queda en la auditoría.
  const initiative = await db.initiative.findUnique({ where: { id: input.initiativeId }, select: { organizationId: true } });
  await requireOwnedResource(db, actor, { organizationId: input.organizationId, resourceType: 'Initiative', resourceId: input.initiativeId, resourceLabel: 'Iniciativa', ownerOrganizationId: initiative?.organizationId ?? null });
  if (!initiative) throw new ResourceNotFoundError('Iniciativa');
  return actor.userId;
}

export async function startDirectUpload(db: KorumPrismaClient, storage: StorageProvider, actor: SessionActor, input: StartDirectUploadInput, now: Date = new Date()): Promise<DirectUploadGrant> {
  const userId = await requireSignerWithSecondFactor(db, actor, input);
  const rejection = directUploadRejection(input.purpose, input);
  if (rejection) throw new FileRejectedError(rejection);
  const uploadId = randomUUID();
  const objectKey = stagingObjectKey(input.organizationId, input.purpose, uploadId);
  const mimeType = input.mimeType.split(';')[0]!.trim().toLowerCase();
  // El tope por hora se cuenta y se anota en la misma transacción, con un candado por persona: varias peticiones a la vez no pasan juntas del tope.
  // La fila va antes que la URL: si la firma falla, la purga la encuentra igual y no queda nada en el almacén sin dueño.
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`korum:direct-upload:${userId}`}))::text`;
    const recent = await tx.pendingUpload.count({ where: { uploadedById: userId, createdAt: { gt: new Date(now.getTime() - 60 * 60 * 1000) } } });
    if (recent >= DIRECT_UPLOADS_PER_HOUR) throw new DirectUploadError('RATE_LIMITED');
    await tx.pendingUpload.create({
      data: { id: uploadId, organizationId: input.organizationId, purpose: input.purpose, uploadedById: userId, objectKey, mimeType, extension: fileExtension(input.fileName), sizeBytes: input.sizeBytes, createdAt: now, expiresAt: new Date(now.getTime() + DIRECT_UPLOAD_TTL_MS) }
    });
  });
  const signed = await storage.createSignedUploadUrl(PRIVATE_BUCKET, objectKey, mimeType);
  return { uploadId, url: signed.url, headers: signed.headers };
}

export interface TakenUpload {
  purpose: DirectUploadPurpose;
  bytes: Uint8Array;
  declaredMimeType: string;
  /** Un nombre con la extensión que traía el original, para que `uploadFile` la compare con el contenido. */
  fileName?: string;
}

/**
 * Un permiso que no se puede reclamar queda en la auditoría si existe y no es de quien lo pide: el de otra entidad, como cualquier recurso ajeno; el de otra
 * persona de la misma entidad, como un acceso denegado. A quien lo pide se le responde igual que si no existiera.
 */
async function recordRefusedClaim(db: KorumPrismaClient, actor: Extract<SessionActor, { kind: 'user' }>, input: { uploadId: string; organizationId: string }): Promise<void> {
  const existing = await db.pendingUpload.findUnique({ where: { id: input.uploadId }, select: { organizationId: true, uploadedById: true } });
  if (!existing) return;
  if (existing.organizationId !== input.organizationId) {
    await recordCrossTenantAttempt(db, actor, { organizationId: input.organizationId, resourceType: 'PendingUpload', resourceId: input.uploadId, ownerOrganizationId: existing.organizationId });
  } else if (existing.uploadedById !== actor.userId) {
    await recordAudit(db, actor, { action: 'tenant.access_denied', organizationId: input.organizationId, targetType: 'PendingUpload', targetId: input.uploadId, metadata: { reason: 'UPLOAD_NOT_OWNED' } });
  }
}

export async function takeDirectUpload(
  db: KorumPrismaClient,
  storage: StorageProvider,
  actor: SessionActor,
  input: { uploadId: string; organizationId: string; purposes: readonly DirectUploadPurpose[] },
  now: Date = new Date()
): Promise<TakenUpload> {
  if (actor.kind !== 'user') throw new DirectUploadError('NOT_FOUND');
  // Se reclama con una sola escritura condicional: dos confirmaciones a la vez del mismo permiso no sacan dos ficheros.
  const claimed = await db.pendingUpload.updateMany({
    where: { id: input.uploadId, organizationId: input.organizationId, uploadedById: actor.userId, purpose: { in: [...input.purposes] }, consumedAt: null, expiresAt: { gt: now } },
    data: { consumedAt: now }
  });
  if (claimed.count !== 1) {
    await recordRefusedClaim(db, actor, input);
    throw new DirectUploadError('NOT_FOUND');
  }
  const upload = await db.pendingUpload.findUniqueOrThrow({ where: { id: input.uploadId } });
  const purpose = upload.purpose as DirectUploadPurpose;

  let bytes: Uint8Array | null;
  try {
    bytes = await storage.read(PRIVATE_BUCKET, upload.objectKey, DIRECT_UPLOAD_RULES[purpose].maxBytes);
  } catch (error) {
    // Más grande que el tope: la URL firmada no limita el tamaño, así que se comprueba aquí, sin llegar a leerlo entero, y se borra.
    if (error instanceof StorageError && error.code === 'TOO_LARGE') {
      await storage.remove(PRIVATE_BUCKET, upload.objectKey).catch(() => undefined);
      throw new FileRejectedError('TOO_LARGE');
    }
    throw error;
  }
  if (!bytes) throw new DirectUploadError('MISSING');
  // Se borra de la zona de espera aunque luego se rechace: un fichero no se confirma dos veces. Si el borrado falla, lo hace la purga.
  await storage.remove(PRIVATE_BUCKET, upload.objectKey).catch(() => undefined);
  return { purpose, bytes, declaredMimeType: upload.mimeType, fileName: upload.extension ? `fichero.${upload.extension}` : undefined };
}

/**
 * Purga (`DATA_RETENTION_PURGE`): los permisos caducados hace más de un día, usados o no, con lo que quede de ellos en la zona de espera. Si el almacén no
 * borra el objeto, la fila se queda para el siguiente intento.
 */
export async function purgeStaleDirectUploads(db: Db, storage: () => StorageProvider, now: Date, batchSize: number): Promise<{ deleted: number; failed: number }> {
  const stale = await db.pendingUpload.findMany({ where: { expiresAt: { lt: new Date(now.getTime() - DIRECT_UPLOAD_PURGE_AFTER_MS) } }, select: { id: true, objectKey: true }, orderBy: { expiresAt: 'asc' }, take: batchSize });
  if (stale.length === 0) return { deleted: 0, failed: 0 };
  // Solo se pide el almacén si hay algo que borrar, como en la purga de ficheros vencidos.
  const provider = storage();
  let deleted = 0;
  let failed = 0;
  for (const upload of stale) {
    try {
      await provider.remove(PRIVATE_BUCKET, upload.objectKey);
      await db.pendingUpload.delete({ where: { id: upload.id } });
      deleted += 1;
    } catch {
      failed += 1;
    }
  }
  return { deleted, failed };
}
