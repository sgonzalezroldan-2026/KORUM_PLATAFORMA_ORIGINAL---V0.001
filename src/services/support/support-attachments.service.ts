import { daysAfter, RETENTION } from '@/core/privacy/retention-policy';
import { SUPPORT_ATTACHMENT_MAX_MB, SUPPORT_ATTACHMENTS_MAX } from '@/core/support/support-inbox-rules';
import type { Db } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { reserveAttempt } from '@/lib/rate-limit';
import { SUPPORT_ATTACHMENT_UPLOAD_RULE } from '@/lib/rate-limit-rules';
import { recordAudit, ResourceNotFoundError, type SessionActor } from '@/repositories/tenant-guard';
import { authorizeConsoleSession } from '@/services/admin/console-alerts.service';
import { requireSigner } from '@/services/panel/kyb.service';
import { getFileUrl, uploadFile } from '@/services/storage/file-asset.service';
import type { StorageProvider } from '@/services/storage/storage-provider';

/**
 * Adjuntos del buzón prioritario (Sprint 5.20c3d, decisión 226): quien firma en la entidad puede adjuntar a un mensaje a KORUM hasta 3 documentos en PDF o
 * imagen (4 MB cada uno), sobre todo lo que acredite un pago disputado o lo que justifique pedir la revisión de un contracargo. Cada uno se sube antes de
 * enviar el mensaje (por una ruta, por el tope de 1 MB de las acciones): sin enviar, la purga lo borra a los 30 días; enviado, se conserva lo mismo que el
 * mensaje (la purga del buzón lo borra cuando vacía su texto). Privado: lo abre el Super-Admin desde Soporte, con registro de cada apertura y una URL
 * firmada de 5 minutos. Funciona también con la entidad suspendida: escribir a KORUM es justo lo que tiene que poder hacer.
 */

export const MAX_SUPPORT_ATTACHMENT_BYTES = SUPPORT_ATTACHMENT_MAX_MB * 1024 * 1024;

export class SupportAttachmentError extends Error {
  constructor(readonly reason: 'INVALID' | 'RATE_LIMITED') {
    super(`Adjunto del buzón: ${reason}.`);
    this.name = 'SupportAttachmentError';
  }
}

/**
 * Antes de leer el fichero: quien sube firma por la entidad (también suspendida, decisión 226) y la entidad no ha pasado su tope de subidas de adjuntos, propio
 * y aparte del de sus imágenes.
 */
export async function authorizeSupportAttachmentUpload(db: KorumPrismaClient, actor: SessionActor, organizationId: string, now: Date = new Date()): Promise<void> {
  await requireSigner(db, actor, organizationId, 'support.attachment_upload');
  if (!(await reserveAttempt(db, `${SUPPORT_ATTACHMENT_UPLOAD_RULE.prefix}${organizationId}`, SUPPORT_ATTACHMENT_UPLOAD_RULE, now))) throw new SupportAttachmentError('RATE_LIMITED');
}

export interface UploadSupportAttachmentInput {
  organizationId: string;
  bytes: Uint8Array;
  declaredMimeType: string;
  fileName?: string;
}

/** Sube un adjunto, aún sin mensaje. Devuelve su identificador, su tipo y su tamaño, para enseñarlo en el formulario. */
export async function uploadSupportAttachment(
  db: KorumPrismaClient,
  storage: StorageProvider,
  actor: SessionActor,
  input: UploadSupportAttachmentInput,
  now: Date = new Date()
): Promise<{ fileId: string; mimeType: string; sizeBytes: number }> {
  const signer = await requireSigner(db, actor, input.organizationId, 'support.attachment_upload');
  // `uploadFile` valida el tipo real, el tamaño y la extensión, y quita los metadatos de una foto (la de un documento hecha con el móvil lleva su ubicación).
  const asset = await uploadFile(db, storage, {
    purpose: 'SUPPORT_ATTACHMENT',
    bytes: input.bytes,
    declaredMimeType: input.declaredMimeType,
    fileName: input.fileName,
    organizationId: input.organizationId,
    uploadedById: signer.userId,
    retainUntil: daysAfter(now, RETENTION.unattachedInvoiceDays)
  });
  await recordAudit(db, signer, { action: 'support.attachment_uploaded', organizationId: input.organizationId, targetType: 'FileAsset', targetId: asset.id, metadata: { sizeBytes: asset.sizeBytes, mimeType: asset.mimeType } }, { required: true });
  return { fileId: asset.id, mimeType: asset.mimeType, sizeBytes: asset.sizeBytes };
}

/**
 * Une los adjuntos al mensaje recién creado, dentro de su transacción: solo ficheros de esta entidad, subidos por quien escribe, como adjunto del buzón, sin
 * borrar y sin otro mensaje. Desde entonces se conservan como el mensaje (sin el plazo de 30 días de lo no enviado). La base de datos vuelve a comprobarlo.
 */
export async function attachToTicketInTx(tx: Db, input: { ticketId: number; organizationId: string; uploadedById: string; fileIds: readonly string[] }): Promise<number> {
  const fileIds = [...new Set(input.fileIds)];
  if (fileIds.length === 0) return 0;
  if (fileIds.length > SUPPORT_ATTACHMENTS_MAX) throw new SupportAttachmentError('INVALID');
  const files = await tx.fileAsset.findMany({
    where: { id: { in: fileIds }, organizationId: input.organizationId, uploadedById: input.uploadedById, purpose: 'SUPPORT_ATTACHMENT', deletedAt: null, supportAttachment: null },
    select: { id: true }
  });
  if (files.length !== fileIds.length) throw new SupportAttachmentError('INVALID');
  await tx.supportTicketAttachment.createMany({ data: fileIds.map((fileId) => ({ ticketId: input.ticketId, fileId, organizationId: input.organizationId })) });
  // Solo los que siguen sin borrar: si la purga marcó alguno entre la lectura y aquí, el mensaje no se envía con él (N104).
  const kept = await tx.fileAsset.updateMany({ where: { id: { in: fileIds }, deletedAt: null }, data: { retainUntil: null } });
  if (kept.count !== fileIds.length) throw new SupportAttachmentError('INVALID');
  return fileIds.length;
}

/** Un adjunto, tal como lo ve la consola: su tipo y su tamaño (no se guarda el nombre del fichero, que podría llevar datos personales). */
export interface SupportAttachmentView {
  fileId: string;
  mimeType: string;
  sizeBytes: number;
  /** Ya no está: la purga lo borró con el texto del mensaje. */
  purged: boolean;
}

export const supportAttachmentSelect = { orderBy: { id: 'asc' }, select: { file: { select: { id: true, mimeType: true, sizeBytes: true, deletedAt: true } } } } as const;

export const supportAttachmentViews = (rows: ReadonlyArray<{ file: { id: string; mimeType: string; sizeBytes: number; deletedAt: Date | null } }>): SupportAttachmentView[] =>
  rows.map((row) => ({ fileId: row.file.id, mimeType: row.file.mimeType, sizeBytes: row.file.sizeBytes, purged: row.file.deletedAt !== null }));

/**
 * URL firmada de 5 minutos para que el Super-Admin abra un adjunto del buzón desde Soporte (o desde un contracargo): con el segundo factor de la sesión, solo un
 * adjunto unido a un mensaje y cada apertura en la auditoría de la entidad.
 */
export async function openSupportAttachment(db: KorumPrismaClient, storage: StorageProvider, actor: SessionActor, fileId: string): Promise<string> {
  await authorizeConsoleSession(db, actor, 'console.support_attachment_open', 'FileAsset');
  const attachment = await db.supportTicketAttachment.findUnique({ where: { fileId }, select: { ticketId: true, organizationId: true, file: { select: { purpose: true, deletedAt: true } } } });
  if (!attachment || attachment.file.purpose !== 'SUPPORT_ATTACHMENT' || attachment.file.deletedAt !== null) throw new ResourceNotFoundError('FileAsset');
  const url = await getFileUrl(db, storage, actor, fileId, { expiresInSeconds: 300 });
  await recordAudit(db, actor, { action: 'support.attachment_opened', organizationId: attachment.organizationId, targetType: 'FileAsset', targetId: fileId, metadata: { ticketId: attachment.ticketId } }, { required: true });
  return url;
}
