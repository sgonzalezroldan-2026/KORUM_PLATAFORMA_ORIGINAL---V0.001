import { notifySigners } from '@/core/jobs/notify';
import { assertVerifiedSuperadmin, revalidateActor, type VerifiedSuperadminActor } from '@/core/security/verified-actor';
import { IMAGE_KINDS, IMAGE_REMOVAL_REASONS, type ImageKind } from '@/core/support/support-text';
import { z } from 'zod';
import { inTransaction } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import type { RequestMeta } from '@/repositories/tenant-guard';
import { writeAudit } from '@/services/audit/audit.service';
import type { StorageProvider } from '@/services/storage/storage-provider';
import { auditWho } from './global-rules.service';

/**
 * Las imágenes públicas de una entidad en su ficha 360º y su retirada por KORUM (Sprint 5.24a, `L-008`): si una familia pide quitar una imagen y el centro no lo
 * hace en 72 horas, KORUM la quita. Pide el Super-Admin verificado y un motivo de la lista; quienes firman lo saben por email. La imagen deja de verse al momento y
 * se borra del almacén (la limpieza diaria lo reintenta si falla).
 */

export interface EntityImage {
  kind: ImageKind;
  /** La iniciativa o el comercio al que pertenece; `null` en el logotipo y la portada de la entidad. */
  refId: number | null;
  name: string | null;
  fileId: string;
  /** ¿Se sirve ya al público? Las fotos de antes y después solo con la campaña cerrada. */
  visible: boolean;
}

const COVER_VISIBLE = ['BUDGETING', 'FUNDRAISING', 'GOAL_REACHED', 'CLOSED'];

export async function loadEntityImages(db: KorumPrismaClient, organizationId: string): Promise<EntityImage[]> {
  const [organization, initiatives, sponsors] = await Promise.all([
    db.organization.findUnique({ where: { id: organizationId }, select: { logoFileId: true, bannerFileId: true } }),
    db.initiative.findMany({
      where: { organizationId, OR: [{ coverFileId: { not: null } }, { beforeFileId: { not: null } }, { afterFileId: { not: null } }] },
      orderBy: { id: 'desc' },
      select: { id: true, title: true, status: true, coverFileId: true, beforeFileId: true, afterFileId: true }
    }),
    // Una renovación comparte el fichero con el año anterior: cada logotipo sale una vez, con su fila más reciente.
    db.sponsor.findMany({ where: { organizationId, logoFileId: { not: null } }, orderBy: { id: 'desc' }, distinct: ['logoFileId'], select: { id: true, name: true, logoFileId: true } })
  ]);
  const images: EntityImage[] = [];
  if (organization?.logoFileId) images.push({ kind: 'LOGO', refId: null, name: null, fileId: organization.logoFileId, visible: true });
  if (organization?.bannerFileId) images.push({ kind: 'BANNER', refId: null, name: null, fileId: organization.bannerFileId, visible: true });
  for (const row of initiatives) {
    if (row.coverFileId) images.push({ kind: 'COVER', refId: row.id, name: row.title, fileId: row.coverFileId, visible: COVER_VISIBLE.includes(row.status) });
    if (row.beforeFileId) images.push({ kind: 'BEFORE', refId: row.id, name: row.title, fileId: row.beforeFileId, visible: row.status === 'CLOSED' });
    if (row.afterFileId) images.push({ kind: 'AFTER', refId: row.id, name: row.title, fileId: row.afterFileId, visible: row.status === 'CLOSED' });
  }
  for (const row of sponsors) if (row.logoFileId) images.push({ kind: 'SPONSOR_LOGO', refId: row.id, name: row.name, fileId: row.logoFileId, visible: true });
  return images;
}

export const removeImageSchema = z
  .object({ organizationId: z.string().min(1).max(64), kind: z.enum(IMAGE_KINDS), refId: z.number().int().positive().max(2_147_483_647).nullable(), fileId: z.string().min(1).max(64), reason: z.enum(IMAGE_REMOVAL_REASONS) })
  .strict();

export type RemoveImageOutcome = { status: 'DONE'; orgSlug: string; outboxIds: number[] } | { status: 'INVALID_INPUT' | 'NOT_FOUND' };

/** Quita la imagen que se le enseñó (su `fileId`): si el centro la cambió entretanto, no se quita la nueva (`NOT_FOUND`). */
export async function removeImageByKorum(db: KorumPrismaClient, storage: () => StorageProvider, actor: VerifiedSuperadminActor, payload: unknown, now: Date = new Date(), meta?: RequestMeta): Promise<RemoveImageOutcome> {
  assertVerifiedSuperadmin(actor, 'organization.image_remove_by_korum', now);
  const parsed = removeImageSchema.safeParse(payload);
  if (!parsed.success) return { status: 'INVALID_INPUT' };
  const { organizationId, kind, refId, fileId, reason } = parsed.data;
  const done = await inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'organization.image_remove_by_korum', now);
    const organization = await tx.organization.findFirst({ where: { id: organizationId, archivedAt: null }, select: { slug: true } });
    if (!organization) return null;
    let name: string | null = null;
    if (kind === 'LOGO' || kind === 'BANNER') {
      const column = kind === 'LOGO' ? 'logoFileId' : 'bannerFileId';
      const { count } = await tx.organization.updateMany({ where: { id: organizationId, [column]: fileId }, data: { [column]: null } });
      if (count !== 1) return null;
    } else if (refId === null) {
      return null;
    } else if (kind === 'SPONSOR_LOGO') {
      const sponsor = await tx.sponsor.findFirst({ where: { id: refId, organizationId, logoFileId: fileId }, select: { name: true } });
      if (!sponsor) return null;
      // Se suelta en todas las filas que lo usan (las renovaciones lo comparten): ninguna queda apuntando a un fichero retirado.
      const { count } = await tx.sponsor.updateMany({ where: { organizationId, logoFileId: fileId }, data: { logoFileId: null } });
      if (count < 1) return null;
      name = sponsor.name;
    } else {
      const column = kind === 'COVER' ? 'coverFileId' : kind === 'BEFORE' ? 'beforeFileId' : 'afterFileId';
      const initiative = await tx.initiative.findFirst({ where: { id: refId, organizationId, [column]: fileId }, select: { title: true } });
      if (!initiative) return null;
      const { count } = await tx.initiative.updateMany({ where: { id: refId, [column]: fileId }, data: { [column]: null } });
      if (count !== 1) return null;
      name = initiative.title;
    }
    const file = await tx.fileAsset.update({ where: { id: fileId }, data: { deletedAt: now }, select: { bucket: true, objectKey: true } });
    await writeAudit(tx, { ...auditWho(actor, meta), organizationId, action: 'organization.image_removed_by_korum', targetType: 'Organization', targetId: organizationId, metadata: { kind, refId, fileId, reason } });
    const batch = `${fileId}`;
    await notifySigners(tx, organizationId, 'image.removedByKorum', batch, { orgSlug: organization.slug, image: kind, ...(name ? { name: name.slice(0, 200) } : {}), reason });
    const queued = await tx.outboxMessage.findMany({ where: { templateKey: 'image.removedByKorum', idempotencyKey: { startsWith: `image.removedByKorum:${batch}:` } }, select: { id: true } });
    return { orgSlug: organization.slug, file, outboxIds: queued.map((row) => row.id) };
  });
  if (!done) return { status: 'NOT_FOUND' };
  try {
    await storage().remove(done.file.bucket, done.file.objectKey);
  } catch {
    // La limpieza diaria lo borra: la imagen ya no se sirve.
  }
  return { status: 'DONE', orgSlug: done.orgSlug, outboxIds: done.outboxIds };
}
