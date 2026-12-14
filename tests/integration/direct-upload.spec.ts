import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MemberRole } from '@/generated/prisma/enums';
import type { KorumPrismaClient } from '@/lib/prisma';
import { ResourceNotFoundError, TenantAccessError, type SessionActor } from '@/repositories/tenant-guard';
import { publishAchievementPhoto, removeAchievementPhoto } from '@/services/storage/achievement-photos.service';
import { DIRECT_UPLOADS_PER_HOUR, stagingObjectKey } from '@/services/storage/direct-upload-rules';
import { DirectUploadError, purgeStaleDirectUploads, startDirectUpload, takeDirectUpload } from '@/services/storage/direct-upload.service';
import { FileRejectedError, uploadFile } from '@/services/storage/file-asset.service';
import { MemoryStorage } from '@/services/storage/memory-storage';
import { PRIVATE_BUCKET } from '@/services/storage/storage-provider';
import { jpegWithExif } from './image-fixtures';
import { createInitiative, createOrganization, createTestClient, createUser } from './test-database';

/**
 * Subida directa al almacén (Sprint 5.11b, P18 (4), QA-SEC17), contra PostgreSQL real: el permiso solo lo pide quien firma con el segundo factor; lo subido solo
 * lo reclama la misma persona, para su entidad y su uso, una vez y antes de caducar; lo que pasa del tope se borra sin publicarse; y la purga limpia la zona de
 * espera. El fichero reclamado sigue el camino de siempre, que lo valida entero.
 */

const MB = 1024 * 1024;
let db: KorumPrismaClient;
let storage: MemoryStorage;
let organization: Awaited<ReturnType<typeof createOrganization>>;
let other: Awaited<ReturnType<typeof createOrganization>>;
let director: Awaited<ReturnType<typeof createUser>>;
let cosigner: Awaited<ReturnType<typeof createUser>>;
let reached: Awaited<ReturnType<typeof createInitiative>>;

const actorFor = (userId: string, memberships: Array<{ organizationId: string; role: MemberRole }>, overrides: Partial<Extract<SessionActor, { kind: 'user' }>> = {}): SessionActor => ({ kind: 'user', userId, isSuperadmin: false, memberships, secondFactor: true, ...overrides });
const asDirector = () => actorFor(director.id, [{ organizationId: organization.id, role: 'DIRECTOR' }]);
const asCosigner = () => actorFor(cosigner.id, [{ organizationId: organization.id, role: 'COSIGNER' }]);
const tokenOf = (url: string) => new URL(url, 'http://localhost').searchParams.get('token') ?? '';
const pdf = (size: number) => {
  const bytes = new Uint8Array(size).fill(0x20);
  bytes.set(Buffer.from('%PDF-1.7\n'));
  return bytes;
};

beforeAll(async () => {
  db = createTestClient();
  storage = new MemoryStorage();
  organization = await createOrganization(db, { kybStatus: 'VERIFIED' });
  other = await createOrganization(db, { kybStatus: 'VERIFIED' });
  director = await createUser(db);
  cosigner = await createUser(db);
  reached = await createInitiative(db, organization.id, { status: 'GOAL_REACHED', raisedCents: 583_300, title: 'Toldos conseguidos' });
});

afterAll(async () => {
  await db.$disconnect();
});

async function grantAndUpload(actor: SessionActor, purpose: 'INITIATIVE_BEFORE' | 'INITIATIVE_AFTER' | 'PROVIDER_INVOICE', body: Uint8Array, mimeType: string, fileName: string) {
  const grant = await startDirectUpload(db, storage, actor, { organizationId: organization.id, purpose, initiativeId: reached.id, sizeBytes: body.length, mimeType, fileName });
  expect(await storage.acceptSignedUpload(tokenOf(grant.url), body, mimeType)).toBe(true);
  return grant;
}

describe('subida directa al almacén', () => {
  it('una foto sube a la zona de espera, se reclama una vez y se publica por el camino de siempre', async () => {
    const photo = jpegWithExif(6);
    const grant = await grantAndUpload(asDirector(), 'INITIATIVE_BEFORE', photo, 'image/jpeg', 'Antes del patio.JPG');
    const row = await db.pendingUpload.findUniqueOrThrow({ where: { id: grant.uploadId } });
    expect(row).toMatchObject({ organizationId: organization.id, purpose: 'INITIATIVE_BEFORE', uploadedById: director.id, mimeType: 'image/jpeg', extension: 'jpg', consumedAt: null });
    expect(row.objectKey).toBe(stagingObjectKey(organization.id, 'INITIATIVE_BEFORE', grant.uploadId));

    const taken = await takeDirectUpload(db, storage, asDirector(), { uploadId: grant.uploadId, organizationId: organization.id, purposes: ['INITIATIVE_BEFORE'] });
    expect(taken).toMatchObject({ purpose: 'INITIATIVE_BEFORE', declaredMimeType: 'image/jpeg', fileName: 'fichero.jpg' });
    expect(taken.bytes).toEqual(photo);
    expect(storage.has(PRIVATE_BUCKET, row.objectKey)).toBe(false);
    expect((await db.pendingUpload.findUniqueOrThrow({ where: { id: grant.uploadId } })).consumedAt).not.toBeNull();

    const published = await publishAchievementPhoto(db, storage, asDirector(), { organizationId: organization.id, initiativeId: reached.id, slot: 'BEFORE', bytes: taken.bytes, declaredMimeType: taken.declaredMimeType, fileName: taken.fileName, noIdentifiableMinors: true });
    expect((await db.initiative.findUniqueOrThrow({ where: { id: reached.id } })).beforeFileId).toBe(published.fileId);

    await expect(takeDirectUpload(db, storage, asDirector(), { uploadId: grant.uploadId, organizationId: organization.id, purposes: ['INITIATIVE_BEFORE'] })).rejects.toMatchObject({ reason: 'NOT_FOUND' });

    // Sprint 5.24a (`L-008`): quitar la foto. Desde otra entidad no se puede; la propia la retira del logro, del catálogo de ficheros y del almacén.
    const file = await db.fileAsset.findUniqueOrThrow({ where: { id: published.fileId } });
    const outsider = actorFor(director.id, [{ organizationId: other.id, role: 'DIRECTOR' }]);
    await expect(removeAchievementPhoto(db, storage, outsider, { organizationId: organization.id, initiativeId: reached.id, slot: 'BEFORE' })).rejects.toBeInstanceOf(TenantAccessError);
    await expect(removeAchievementPhoto(db, storage, outsider, { organizationId: other.id, initiativeId: reached.id, slot: 'BEFORE' })).rejects.toBeInstanceOf(ResourceNotFoundError);
    expect((await db.initiative.findUniqueOrThrow({ where: { id: reached.id } })).beforeFileId).toBe(published.fileId);
    await expect(removeAchievementPhoto(db, storage, asDirector(), { organizationId: organization.id, initiativeId: reached.id, slot: 'BEFORE' })).resolves.toBe(true);
    expect((await db.initiative.findUniqueOrThrow({ where: { id: reached.id } })).beforeFileId).toBeNull();
    expect((await db.fileAsset.findUniqueOrThrow({ where: { id: published.fileId } })).deletedAt).not.toBeNull();
    expect(storage.has(file.bucket, file.objectKey)).toBe(false);
    await expect(removeAchievementPhoto(db, storage, asDirector(), { organizationId: organization.id, initiativeId: reached.id, slot: 'BEFORE' })).resolves.toBe(false);
  });

  it('el permiso solo vale para quien lo pidió, en su entidad, para su uso y antes de caducar', async () => {
    const grant = await grantAndUpload(asDirector(), 'INITIATIVE_AFTER', jpegWithExif(1), 'image/jpeg', 'despues.jpg');
    const take = (actor: SessionActor, overrides: Partial<Parameters<typeof takeDirectUpload>[3]> = {}, now?: Date) =>
      takeDirectUpload(db, storage, actor, { uploadId: grant.uploadId, organizationId: organization.id, purposes: ['INITIATIVE_AFTER'], ...overrides }, now);
    await expect(take(asCosigner())).rejects.toBeInstanceOf(DirectUploadError);
    await expect(take(actorFor(director.id, [{ organizationId: other.id, role: 'DIRECTOR' }]), { organizationId: other.id })).rejects.toMatchObject({ reason: 'NOT_FOUND' });
    await expect(take(asDirector(), { purposes: ['PROVIDER_INVOICE'] })).rejects.toMatchObject({ reason: 'NOT_FOUND' });
    await expect(take({ kind: 'anonymous' } as SessionActor)).rejects.toMatchObject({ reason: 'NOT_FOUND' });
    await expect(take(asDirector(), {}, new Date(Date.now() + 31 * 60 * 1000))).rejects.toMatchObject({ reason: 'NOT_FOUND' });
    // Nada de lo anterior lo gasta: quien lo pidió aún puede usarlo.
    expect((await take(asDirector())).purpose).toBe('INITIATIVE_AFTER');
  });

  it('reclamar un permiso ajeno queda en la auditoría: el de otra entidad como recurso ajeno y el de otra persona como acceso denegado', async () => {
    const grant = await grantAndUpload(asDirector(), 'INITIATIVE_AFTER', jpegWithExif(1), 'image/jpeg', 'despues.jpg');
    const take = (actor: SessionActor, organizationId: string) => takeDirectUpload(db, storage, actor, { uploadId: grant.uploadId, organizationId, purposes: ['INITIATIVE_AFTER'] });
    await expect(take(asCosigner(), organization.id)).rejects.toMatchObject({ reason: 'NOT_FOUND' });
    await expect(take(actorFor(cosigner.id, [{ organizationId: other.id, role: 'DIRECTOR' }]), other.id)).rejects.toMatchObject({ reason: 'NOT_FOUND' });
    const entries = await db.auditLog.findMany({ where: { targetType: 'PendingUpload', targetId: grant.uploadId }, select: { action: true, organizationId: true, metadataJson: true } });
    expect(entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: 'tenant.access_denied', organizationId: organization.id, metadataJson: expect.objectContaining({ reason: 'UPLOAD_NOT_OWNED' }) }),
        expect.objectContaining({ action: 'tenant.resource_outside_tenant', organizationId: other.id, metadataJson: expect.objectContaining({ ownerOrganizationId: organization.id }) })
      ])
    );
    expect(entries).toHaveLength(2);
    // Quien lo pidió, con su permiso ya caducado, no deja rastro de intrusión.
    await expect(takeDirectUpload(db, storage, asDirector(), { uploadId: grant.uploadId, organizationId: organization.id, purposes: ['INITIATIVE_AFTER'] }, new Date(Date.now() + 31 * 60 * 1000))).rejects.toMatchObject({ reason: 'NOT_FOUND' });
    expect(await db.auditLog.count({ where: { targetType: 'PendingUpload', targetId: grant.uploadId } })).toBe(2);
  });

  it('dos confirmaciones a la vez del mismo permiso sacan un solo fichero', async () => {
    const grant = await grantAndUpload(asDirector(), 'INITIATIVE_AFTER', jpegWithExif(1), 'image/jpeg', 'despues.jpg');
    const results = await Promise.allSettled([0, 1, 2].map(() => takeDirectUpload(db, storage, asDirector(), { uploadId: grant.uploadId, organizationId: organization.id, purposes: ['INITIATIVE_AFTER'] })));
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  });

  it('lo que pasa del tope se borra sin leerlo entero, y lo que no llegó a subirse se dice', async () => {
    const grant = await startDirectUpload(db, storage, asDirector(), { organizationId: organization.id, purpose: 'INITIATIVE_BEFORE', initiativeId: reached.id, sizeBytes: MB, mimeType: 'image/jpeg', fileName: 'antes.jpg' });
    // La URL firmada no limita el tamaño: se sube más de lo declarado y del tope.
    expect(await storage.acceptSignedUpload(tokenOf(grant.url), new Uint8Array(8 * MB + 1), 'image/jpeg')).toBe(true);
    await expect(takeDirectUpload(db, storage, asDirector(), { uploadId: grant.uploadId, organizationId: organization.id, purposes: ['INITIATIVE_BEFORE'] })).rejects.toMatchObject({ reason: 'TOO_LARGE' });
    expect(storage.has(PRIVATE_BUCKET, stagingObjectKey(organization.id, 'INITIATIVE_BEFORE', grant.uploadId))).toBe(false);

    const empty = await startDirectUpload(db, storage, asDirector(), { organizationId: organization.id, purpose: 'INITIATIVE_BEFORE', initiativeId: reached.id, sizeBytes: MB, mimeType: 'image/jpeg' });
    await expect(takeDirectUpload(db, storage, asDirector(), { uploadId: empty.uploadId, organizationId: organization.id, purposes: ['INITIATIVE_BEFORE'] })).rejects.toMatchObject({ reason: 'MISSING' });
  });

  it('un justificante de 9 MB pasa entero y lo valida `uploadFile`; uno disfrazado no', async () => {
    const big = pdf(9 * MB);
    const grant = await grantAndUpload(asDirector(), 'PROVIDER_INVOICE', big, 'application/pdf', 'factura.pdf');
    const taken = await takeDirectUpload(db, storage, asDirector(), { uploadId: grant.uploadId, organizationId: organization.id, purposes: ['PROVIDER_INVOICE'] });
    const asset = await uploadFile(db, storage, { purpose: 'PROVIDER_INVOICE', bytes: taken.bytes, declaredMimeType: taken.declaredMimeType, fileName: taken.fileName, organizationId: organization.id, uploadedById: director.id, retainUntil: new Date(Date.now() + 86_400_000) });
    expect(asset.sizeBytes).toBe(9 * MB);

    const fake = await grantAndUpload(asDirector(), 'PROVIDER_INVOICE', new Uint8Array(1000).fill(0x41), 'application/pdf', 'factura.pdf');
    const disguised = await takeDirectUpload(db, storage, asDirector(), { uploadId: fake.uploadId, organizationId: organization.id, purposes: ['PROVIDER_INVOICE'] });
    await expect(uploadFile(db, storage, { purpose: 'PROVIDER_INVOICE', bytes: disguised.bytes, declaredMimeType: disguised.declaredMimeType, fileName: disguised.fileName, organizationId: organization.id, uploadedById: director.id, retainUntil: new Date(Date.now() + 86_400_000) })).rejects.toBeInstanceOf(FileRejectedError);
  });

  it('el permiso solo lo pide quien firma, con el segundo factor y dentro de sus topes', async () => {
    const input = { organizationId: organization.id, purpose: 'PROVIDER_INVOICE' as const, initiativeId: reached.id, sizeBytes: MB, mimeType: 'application/pdf', fileName: 'factura.pdf' };
    await expect(startDirectUpload(db, storage, actorFor(director.id, [{ organizationId: organization.id, role: 'DIRECTOR' }], { secondFactor: false }), input)).rejects.toBeInstanceOf(TenantAccessError);
    const family = await createUser(db);
    await expect(startDirectUpload(db, storage, actorFor(family.id, []), input)).rejects.toBeInstanceOf(TenantAccessError);
    await expect(startDirectUpload(db, storage, actorFor(director.id, [{ organizationId: other.id, role: 'DIRECTOR' }]), input)).rejects.toBeInstanceOf(TenantAccessError);
    const foreign = await createInitiative(db, other.id, { status: 'GOAL_REACHED', raisedCents: 50_000 });
    await expect(startDirectUpload(db, storage, asDirector(), { ...input, initiativeId: foreign.id })).rejects.toBeInstanceOf(ResourceNotFoundError);
    await expect(startDirectUpload(db, storage, asDirector(), { ...input, initiativeId: 2_000_000_000 })).rejects.toBeInstanceOf(ResourceNotFoundError);
    await expect(startDirectUpload(db, storage, asDirector(), { ...input, sizeBytes: 10 * MB + 1 })).rejects.toMatchObject({ reason: 'TOO_LARGE' });
    await expect(startDirectUpload(db, storage, asDirector(), { ...input, mimeType: 'text/html', fileName: 'x.html' })).rejects.toMatchObject({ reason: 'TYPE_NOT_ALLOWED' });

    const busy = await createUser(db);
    const busyActor = actorFor(busy.id, [{ organizationId: organization.id, role: 'COSIGNER' }]);
    const now = new Date();
    await db.pendingUpload.createMany({
      data: Array.from({ length: DIRECT_UPLOADS_PER_HOUR }, (_, index) => ({ id: crypto.randomUUID(), organizationId: organization.id, purpose: 'PROVIDER_INVOICE' as const, uploadedById: busy.id, objectKey: `staging/${organization.id}/provider_invoice/tope-${busy.id}-${index}`, mimeType: 'application/pdf', sizeBytes: 10, createdAt: now, expiresAt: new Date(now.getTime() + 60_000) }))
    });
    await expect(startDirectUpload(db, storage, busyActor, input, now)).rejects.toMatchObject({ reason: 'RATE_LIMITED' });
    // Pasada la hora, puede seguir.
    await expect(startDirectUpload(db, storage, busyActor, input, new Date(now.getTime() + 61 * 60 * 1000))).resolves.toMatchObject({ uploadId: expect.any(String) });
  });

  it('el tope por hora aguanta peticiones a la vez: de 35 simultáneas, solo pasan las 30 del tope', async () => {
    const hurried = await createUser(db);
    const actor = actorFor(hurried.id, [{ organizationId: organization.id, role: 'COSIGNER' }]);
    const input = { organizationId: organization.id, purpose: 'PROVIDER_INVOICE' as const, initiativeId: reached.id, sizeBytes: MB, mimeType: 'application/pdf', fileName: 'factura.pdf' };
    const results = await Promise.allSettled(Array.from({ length: DIRECT_UPLOADS_PER_HOUR + 5 }, () => startDirectUpload(db, storage, actor, input)));
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(DIRECT_UPLOADS_PER_HOUR);
    for (const result of results.filter((result) => result.status === 'rejected')) expect(result.reason).toMatchObject({ reason: 'RATE_LIMITED' });
    expect(await db.pendingUpload.count({ where: { uploadedById: hurried.id } })).toBe(DIRECT_UPLOADS_PER_HOUR);
  });

  it('con la entidad suspendida sigue las reglas de lo que se va a subir: el justificante sí, las fotos no', async () => {
    const suspended = await createOrganization(db, { kybStatus: 'VERIFIED' });
    const campaign = await createInitiative(db, suspended.id, { status: 'GOAL_REACHED', raisedCents: 100_000 });
    const admin = await createUser(db, { isSuperadmin: true });
    await db.organizationSuspension.create({ data: { organizationId: suspended.id, reason: 'KYB_DOCUMENTS', facts: 'Falta el certificado de la cuenta de la entidad.', hidesPublic: false, createdById: admin.id } });
    const actor = actorFor(director.id, [{ organizationId: suspended.id, role: 'DIRECTOR' }]);
    const input = { organizationId: suspended.id, initiativeId: campaign.id, sizeBytes: MB };
    await expect(startDirectUpload(db, storage, actor, { ...input, purpose: 'PROVIDER_INVOICE', mimeType: 'application/pdf' })).resolves.toMatchObject({ uploadId: expect.any(String) });
    await expect(startDirectUpload(db, storage, actor, { ...input, purpose: 'INITIATIVE_AFTER', mimeType: 'image/jpeg' })).rejects.toBeInstanceOf(TenantAccessError);
  });

  it('la purga borra los permisos caducados hace más de un día y lo que quedó de ellos en la zona de espera', async () => {
    const purgeStorage = new MemoryStorage();
    const old = new Date(Date.now() - 3 * 86_400_000);
    const stale = await startDirectUpload(db, purgeStorage, asDirector(), { organizationId: organization.id, purpose: 'INITIATIVE_AFTER', initiativeId: reached.id, sizeBytes: 10, mimeType: 'image/png' }, old);
    expect(await purgeStorage.acceptSignedUpload(tokenOf(stale.url), new Uint8Array(10), 'image/png')).toBe(true);
    const fresh = await startDirectUpload(db, purgeStorage, asDirector(), { organizationId: organization.id, purpose: 'INITIATIVE_AFTER', initiativeId: reached.id, sizeBytes: 10, mimeType: 'image/png' });
    let total = 0;
    for (;;) {
      const round = await purgeStaleDirectUploads(db, () => purgeStorage, new Date(), 200);
      expect(round.failed).toBe(0);
      total += round.deleted;
      if (round.deleted < 200) break;
    }
    expect(total).toBeGreaterThanOrEqual(1);
    expect(await db.pendingUpload.findUnique({ where: { id: stale.uploadId } })).toBeNull();
    expect(purgeStorage.has(PRIVATE_BUCKET, stagingObjectKey(organization.id, 'INITIATIVE_AFTER', stale.uploadId))).toBe(false);
    expect(await db.pendingUpload.findUnique({ where: { id: fresh.uploadId } })).not.toBeNull();
  });

  it('la base no admite permisos de otro uso ni fuera de la zona de espera', async () => {
    const base = { organizationId: organization.id, uploadedById: director.id, mimeType: 'image/png', sizeBytes: 10, expiresAt: new Date(Date.now() + 60_000) };
    await expect(db.pendingUpload.create({ data: { ...base, id: crypto.randomUUID(), purpose: 'KYB_DOCUMENT', objectKey: `staging/${organization.id}/kyb/${crypto.randomUUID()}` } })).rejects.toThrow();
    await expect(db.pendingUpload.create({ data: { ...base, id: crypto.randomUUID(), purpose: 'INITIATIVE_AFTER', objectKey: `${organization.id}/initiative_after/${crypto.randomUUID()}` } })).rejects.toThrow();
  });
});
