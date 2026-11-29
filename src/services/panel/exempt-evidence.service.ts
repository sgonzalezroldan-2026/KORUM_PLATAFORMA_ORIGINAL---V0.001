import { daysAfter, RETENTION } from '@/core/privacy/retention-policy';
import { SIGNER_ROLES } from '@/core/security/double-check-evaluation';
import { inTransaction } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { requireOwnedResource } from '@/repositories/ownership';
import { assertNotSuspended, authorizeTenant, recordAudit, recordCrossTenantAttempt, ResourceNotFoundError, TenantAccessError, type SessionActor } from '@/repositories/tenant-guard';
import { getFileUrl, uploadFile } from '@/services/storage/file-asset.service';
import type { StorageProvider } from '@/services/storage/storage-provider';
import { reservePayoutAttempt } from '@/services/payouts/campaign-payout.service';
import { requireSigner } from './kyb.service';

/**
 * Justificante opcional del destino de una campaña al 0 % (Sprint 5.18a3, decisión 140): el presupuesto del autocar o del albergue, la reserva, la carta de la
 * ONG… Ayuda a revisarla antes (la consola enseña primero las que lo traen) y, una vez enviado, forma parte del expediente de la campaña. Privado: lo abren
 * quienes firman en la entidad, con el segundo factor, y el Super-Admin, con registro de cada apertura y una URL firmada de 5 minutos.
 *
 * Solo se sube, se cambia o se quita mientras la campaña es un borrador sin revisión en curso: lo enviado ya no cambia. Sin enviar, la purga lo borra a los
 * 30 días de subirlo (`retainUntil`). Enviado, se conserva hasta 30 días después del plazo de su revisión (y otros 30 si la aprobación no se pudo publicar);
 * al publicarse la campaña, como el resto de su expediente (`retainPublishedEvidence`).
 */

export const MAX_EVIDENCE_BYTES = 4 * 1024 * 1024;

export class ExemptEvidenceError extends Error {
  constructor(readonly reason: 'NOT_EDITABLE' | 'NOTHING_TO_REMOVE') {
    super(`Justificante de la campaña al 0 %: ${reason}.`);
    this.name = 'ExemptEvidenceError';
  }
}

async function loadTarget(db: KorumPrismaClient, actor: SessionActor, organizationId: string, initiativeId: number) {
  const initiative = await db.initiative.findUnique({ where: { id: initiativeId }, select: { organizationId: true } });
  await requireOwnedResource(db, actor, { organizationId, resourceType: 'Initiative', resourceId: initiativeId, resourceLabel: 'Iniciativa', ownerOrganizationId: initiative?.organizationId ?? null });
  if (!initiative) throw new ResourceNotFoundError('Iniciativa');
}

export interface UploadEvidenceInput {
  organizationId: string;
  initiativeId: number;
  bytes: Uint8Array;
  declaredMimeType: string;
  fileName?: string;
}

export async function uploadExemptEvidence(db: KorumPrismaClient, storage: StorageProvider, actor: SessionActor, input: UploadEvidenceInput, now: Date = new Date()): Promise<{ fileId: string }> {
  const signer = await requireSigner(db, actor, input.organizationId, 'exempt_review.evidence_upload');
  await loadTarget(db, actor, input.organizationId, input.initiativeId);
  await assertNotSuspended(db, signer, input.organizationId, { action: 'exempt_review.evidence_upload', initiativeId: input.initiativeId, targetType: 'Initiative', targetId: String(input.initiativeId) });
  // `uploadFile` valida el tipo real, el tamaño y la extensión, y quita los metadatos de una foto.
  const asset = await uploadFile(db, storage, {
    purpose: 'EXEMPT_EVIDENCE',
    bytes: input.bytes,
    declaredMimeType: input.declaredMimeType,
    fileName: input.fileName,
    organizationId: input.organizationId,
    uploadedById: signer.userId,
    retainUntil: daysAfter(now, RETENTION.unattachedInvoiceDays)
  });
  let previous: { bucket: string; objectKey: string } | null = null;
  try {
    previous = await inTransaction(db, async (tx) => {
      const { count } = await tx.initiative.updateMany({ where: { id: input.initiativeId, organizationId: input.organizationId, status: 'BUDGETING', exemptReviewDeadlineAt: null }, data: { updatedAt: now } });
      if (count === 0) throw new ExemptEvidenceError('NOT_EDITABLE');
      const current = await tx.initiative.findUniqueOrThrow({ where: { id: input.initiativeId }, select: { exemptEvidenceFileId: true } });
      await tx.initiative.update({ where: { id: input.initiativeId }, data: { exemptEvidenceFileId: asset.id } });
      await recordAudit(tx, signer, { action: 'exempt_review.evidence_uploaded', organizationId: input.organizationId, targetType: 'Initiative', targetId: String(input.initiativeId), metadata: { fileId: asset.id, sizeBytes: input.bytes.length } }, { required: true });
      // El anterior solo se borra si nunca se envió: uno enviado en una revisión anterior sigue en su expediente.
      if (!current.exemptEvidenceFileId) return null;
      const sent = await tx.exemptCampaignReview.count({ where: { evidenceFileId: current.exemptEvidenceFileId } });
      if (sent > 0) return null;
      return tx.fileAsset.update({ where: { id: current.exemptEvidenceFileId }, data: { deletedAt: now }, select: { bucket: true, objectKey: true } });
    });
  } catch (error) {
    await storage.remove(asset.bucket, asset.objectKey).catch(() => undefined);
    await db.fileAsset.update({ where: { id: asset.id }, data: { deletedAt: now } }).catch(() => undefined);
    throw error;
  }
  if (previous) await storage.remove(previous.bucket, previous.objectKey).catch(() => undefined);
  return { fileId: asset.id };
}

/** Quita el justificante del borrador. Si nunca se envió, se borra; si se envió en una revisión anterior, sigue en su expediente. */
export async function removeExemptEvidence(db: KorumPrismaClient, storage: StorageProvider, actor: SessionActor, organizationId: string, initiativeId: number, now: Date = new Date()): Promise<void> {
  const signer = await requireSigner(db, actor, organizationId, 'exempt_review.evidence_remove');
  await loadTarget(db, actor, organizationId, initiativeId);
  const previous = await inTransaction(db, async (tx) => {
    const { count } = await tx.initiative.updateMany({ where: { id: initiativeId, organizationId, status: 'BUDGETING', exemptReviewDeadlineAt: null }, data: { updatedAt: now } });
    if (count === 0) throw new ExemptEvidenceError('NOT_EDITABLE');
    const current = await tx.initiative.findUniqueOrThrow({ where: { id: initiativeId }, select: { exemptEvidenceFileId: true } });
    if (!current.exemptEvidenceFileId) throw new ExemptEvidenceError('NOTHING_TO_REMOVE');
    await tx.initiative.update({ where: { id: initiativeId }, data: { exemptEvidenceFileId: null } });
    await recordAudit(tx, signer, { action: 'exempt_review.evidence_removed', organizationId, targetType: 'Initiative', targetId: String(initiativeId), metadata: { fileId: current.exemptEvidenceFileId } }, { required: true });
    const sent = await tx.exemptCampaignReview.count({ where: { evidenceFileId: current.exemptEvidenceFileId } });
    if (sent > 0) return null;
    return tx.fileAsset.update({ where: { id: current.exemptEvidenceFileId }, data: { deletedAt: now }, select: { bucket: true, objectKey: true } });
  });
  if (previous) await storage.remove(previous.bucket, previous.objectKey).catch(() => undefined);
}

/**
 * URL firmada de 5 minutos para abrir un justificante de esta entidad: quienes firman con el segundo factor, o el Super-Admin (la guardia lo admite y queda
 * registrado). Uno de otra entidad responde igual que uno que no existe, y queda el rastro.
 */
export async function openExemptEvidence(db: KorumPrismaClient, storage: StorageProvider, actor: SessionActor, organizationId: string, fileId: string, now: Date = new Date()): Promise<string> {
  if (actor.kind !== 'user' || actor.secondFactor !== true) {
    await recordAudit(db, actor, { action: 'tenant.access_denied', organizationId, targetType: 'FileAsset', targetId: fileId, metadata: { reason: 'SECOND_FACTOR_REQUIRED', attempted: 'exempt_review.evidence_open' } });
    throw new TenantAccessError(actor.kind === 'user' ? 'ROLE_NOT_ALLOWED' : 'ANONYMOUS');
  }
  await authorizeTenant(db, actor, organizationId, { roles: SIGNER_ROLES, action: 'exempt_review.evidence_open', targetType: 'FileAsset', targetId: fileId });
  // Cada apertura deja una fila de auditoría y una URL firmada: el mismo límite por persona que abrir una factura de proveedor.
  await reservePayoutAttempt(db, actor, organizationId, 'open', now);
  const file = await db.fileAsset.findUnique({ where: { id: fileId }, select: { id: true, organizationId: true, purpose: true, deletedAt: true } });
  if (!file || file.purpose !== 'EXEMPT_EVIDENCE' || file.deletedAt !== null || file.organizationId !== organizationId) {
    if (file?.organizationId && file.organizationId !== organizationId) await recordCrossTenantAttempt(db, actor, { organizationId, resourceType: 'FileAsset', resourceId: fileId, ownerOrganizationId: file.organizationId });
    throw new ResourceNotFoundError('FileAsset');
  }
  const url = await getFileUrl(db, storage, actor, file.id, { expiresInSeconds: 300 });
  await recordAudit(db, actor, { action: 'exempt_review.evidence_opened', organizationId, targetType: 'FileAsset', targetId: file.id, metadata: {} }, { required: true });
  return url;
}
