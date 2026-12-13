import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CONSOLE_CONFIDENTIALITY_VERSION } from '@/core/admin/console-confidentiality';
import { purgeOldDirectMessages } from '@/core/privacy/retention-cleanup';
import type { MemberRole } from '@/generated/prisma/enums';
import type { KorumPrismaClient } from '@/lib/prisma';
import { getConsoleAudit } from '@/repositories/audit.repository';
import { getConsoleBusiness, getOrganization360 } from '@/repositories/console.repository';
import { TenantAccessError, type SessionActor } from '@/repositories/tenant-guard';
import { verifySuperadminSession } from '@/core/security/verified-actor';
import { acceptConsoleConfidentiality, loadAccessReview, recordAccessReview } from '@/services/admin/console-confidentiality.service';
import { sendDirectEmailToOrganization } from '@/services/admin/console-support.service';
import { loadEntitySettings } from '@/services/panel/entity-settings-data';
import { KybRejectedError, openKybDocument, uploadKybDocument } from '@/services/panel/kyb.service';
import { MemoryStorage } from '@/services/storage/memory-storage';
import { createOrganization, createTestClient, createUser, table, TEST_HMAC_SECRET, verifiedSuperadmin } from './test-database';

/**
 * Sprint 5.10c · Cumplimiento: la entidad y la consola contra PostgreSQL real (`QA-LEG05`).
 *
 * - El documento de identidad de quien representa dice de quién es; solo lo abren quien lo subió y el Super-Admin, y si es de la otra persona firmante le llega
 *   un email (decisión 92, `L-042`). La base no deja cambiar de quién es ni ponerlo en otro tipo de documento.
 * - El texto del email directo de KORUM se conserva 12 meses y se ve en la ficha 360º (`L-054`).
 * - Compromiso de confidencialidad y revisión semestral de la consola (decisión 94, `L-059`).
 * - La auditoría y el negocio de la consola filtrados por una entidad quedan en su lista de accesos de KORUM (`L-065`).
 */

let db: KorumPrismaClient;
let storage: MemoryStorage;
const createdOrganizations: string[] = [];

beforeAll(async () => {
  db = createTestClient();
  storage = new MemoryStorage();
  // La ficha 360º y el negocio leen las reglas globales: la suite no depende de que otra las haya creado antes.
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
});

afterAll(async () => {
  await db.outboxMessage.deleteMany({ where: { organizationId: { in: createdOrganizations }, status: 'PENDING' } });
  await db.$disconnect();
});

const actorFor = (userId: string, memberships: Array<{ organizationId: string; role: MemberRole }>, overrides: Partial<Extract<SessionActor, { kind: 'user' }>> = {}): Extract<SessionActor, { kind: 'user' }> => ({
  kind: 'user',
  userId,
  isSuperadmin: false,
  memberships,
  secondFactor: true,
  ...overrides
});

const pdf = (label: string) => new TextEncoder().encode(`%PDF-1.4\n% ${label} ${Math.random()}\n%%EOF\n`);

async function team() {
  const organization = await createOrganization(db);
  createdOrganizations.push(organization.id);
  const [director, cosigner] = await Promise.all([createUser(db, { twoFactorEnabled: true, name: 'Ana Dirección' }), createUser(db, { twoFactorEnabled: true, name: 'Luis Presidencia' })]);
  await db.organizationMember.createMany({ data: [{ organizationId: organization.id, userId: director.id, role: 'DIRECTOR' }, { organizationId: organization.id, userId: cosigner.id, role: 'COSIGNER', roleLabel: 'Presidencia del AFA' }] });
  return {
    organization,
    directorUser: director,
    cosignerUser: cosigner,
    director: actorFor(director.id, [{ organizationId: organization.id, role: 'DIRECTOR' }]),
    cosigner: actorFor(cosigner.id, [{ organizationId: organization.id, role: 'COSIGNER' }])
  };
}

const uploadDni = (actor: SessionActor, organizationId: string, holder: unknown) =>
  uploadKybDocument(db, storage, actor, { organizationId, kind: 'REPRESENTATIVE_ID', bytes: pdf('dni'), declaredMimeType: 'application/pdf', fileName: 'dni.pdf', holder });

describe('QA-LEG05 · documento de identidad de quien representa (decisión 92, L-042)', () => {
  it('si es de la otra persona firmante, le llega un email; solo lo abren quien lo subió y el Super-Admin', async () => {
    const { organization, director, cosigner, cosignerUser } = await team();
    const { documentId } = await uploadDni(director, organization.id, { holder: 'OTHER_SIGNER', holderUserId: cosignerUser.id });
    expect(await db.kybDocument.findUniqueOrThrow({ where: { id: documentId } })).toMatchObject({ holder: 'OTHER_SIGNER', holderUserId: cosignerUser.id, uploadedById: director.userId });
    const notice = await db.outboxMessage.findFirstOrThrow({ where: { organizationId: organization.id, templateKey: 'kyb.holderNotice' } });
    expect(notice).toMatchObject({ userId: cosignerUser.id, toAddress: cosignerUser.email, payloadJson: { documentId } });
    expect((await db.auditLog.findFirstOrThrow({ where: { organizationId: organization.id, action: 'kyb.document_uploaded' } })).metadataJson).toMatchObject({ kind: 'REPRESENTATIVE_ID', holder: 'OTHER_SIGNER', thirdPartyInformed: false });

    // La titular del documento ve que está, pero no lo abre: lo subió la otra persona.
    await expect(openKybDocument(db, storage, cosigner, organization.id, documentId)).rejects.toBeInstanceOf(TenantAccessError);
    expect(await db.auditLog.findFirst({ where: { organizationId: organization.id, action: 'tenant.access_denied', targetId: String(documentId), metadataJson: { path: ['reason'], equals: 'NOT_UPLOADER' } } })).not.toBeNull();
    const view = await loadEntitySettings(db, cosigner, organization.id);
    expect(view.kyb.documents.find((document) => document.id === documentId)).toMatchObject({ canOpen: false, holderIsViewer: true });
    expect(view.kyb.otherSigners).toEqual([{ userId: director.userId, name: 'Ana Dirección', roleLabel: null }]);
    await expect(openKybDocument(db, storage, director, organization.id, documentId)).resolves.toMatch(/^memory:\/\/signed\//);
    const { admin } = await verifiedSuperadmin(db);
    const korum = actorFor(admin.id, [], { isSuperadmin: true });
    await expect(openKybDocument(db, storage, korum, organization.id, documentId)).resolves.toMatch(/^memory:\/\/signed\//);
    // La consulta de KORUM queda en la lista de accesos de esa entidad.
    expect(await db.auditLog.count({ where: { organizationId: organization.id, action: 'superadmin.access', actorUserId: admin.id } })).toBeGreaterThan(0);
  });

  it('hay que decir de quién es; la otra persona tiene que firmar hoy por la entidad, y a un tercero hay que haberlo avisado', async () => {
    const { organization, director } = await team();
    const stranger = await createUser(db);
    for (const holder of [undefined, { holder: 'THIRD_PARTY' }, { holder: 'OTHER_SIGNER' }]) await expect(uploadDni(director, organization.id, holder)).rejects.toMatchObject({ reason: 'HOLDER_REQUIRED' });
    await expect(uploadDni(director, organization.id, { holder: 'OTHER_SIGNER', holderUserId: stranger.id })).rejects.toMatchObject({ reason: 'HOLDER_NOT_SIGNER' });
    await expect(uploadDni(director, organization.id, { holder: 'OTHER_SIGNER', holderUserId: director.userId })).rejects.toMatchObject({ reason: 'HOLDER_NOT_SIGNER' });
    await expect(uploadKybDocument(db, storage, director, { organizationId: organization.id, kind: 'STATUTES', bytes: pdf('estatutos'), declaredMimeType: 'application/pdf', fileName: 'e.pdf', holder: { holder: 'SELF' } })).rejects.toBeInstanceOf(KybRejectedError);
    expect(await db.kybDocument.count({ where: { organizationId: organization.id } })).toBe(0);

    const { documentId } = await uploadDni(director, organization.id, { holder: 'THIRD_PARTY', thirdPartyInformed: true });
    expect(await db.kybDocument.findUniqueOrThrow({ where: { id: documentId } })).toMatchObject({ holder: 'THIRD_PARTY', holderUserId: null });
    expect((await db.auditLog.findFirstOrThrow({ where: { organizationId: organization.id, action: 'kyb.document_uploaded' } })).metadataJson).toMatchObject({ holder: 'THIRD_PARTY', thirdPartyInformed: true });
    expect(await db.outboxMessage.count({ where: { organizationId: organization.id, templateKey: 'kyb.holderNotice' } })).toBe(0);
  });

  it('la base no deja cambiar de quién es un documento ni ponerlo en otro tipo', async () => {
    const { organization, director, cosignerUser } = await team();
    const { documentId } = await uploadDni(director, organization.id, { holder: 'SELF' });
    await expect(db.$executeRawUnsafe(`UPDATE ${table('KybDocument')} SET holder = 'OTHER_SIGNER', "holderUserId" = '${cosignerUser.id}' WHERE id = ${documentId}`)).rejects.toThrow(/sustituido|deja de estar unido a una cuenta/);
    const statutes = await uploadKybDocument(db, storage, director, { organizationId: organization.id, kind: 'STATUTES', bytes: pdf('estatutos'), declaredMimeType: 'application/pdf', fileName: 'e.pdf' });
    const fileId = (await db.kybDocument.findUniqueOrThrow({ where: { id: statutes.documentId } })).fileId;
    await expect(db.$executeRawUnsafe(`INSERT INTO ${table('KybDocument')} ("organizationId", kind, "fileId", holder) VALUES ('${organization.id}', 'TAX_ID_CARD', '${fileId}', 'SELF')`)).rejects.toThrow(/holder_check|check constraint/i);
  });
});

describe('L-054 · el texto del email directo de KORUM se conserva 12 meses', () => {
  it('se guarda al enviarlo, se ve en la ficha 360º y la purga lo borra al año, dejando la auditoría', async () => {
    const { organization } = await team();
    const { actor, admin } = await verifiedSuperadmin(db);
    const sentAt = new Date();
    const message = { subject: 'Revisión de documentos', message: 'Hemos revisado vuestra documentación y está todo en orden.\n\nUn saludo.' };
    expect(await sendDirectEmailToOrganization(db, actor, TEST_HMAC_SECRET, organization.id, message, sentAt)).toMatchObject({ status: 'SENT', recipients: 2 });
    const stored = await db.platformDirectMessage.findFirstOrThrow({ where: { organizationId: organization.id } });
    expect(stored).toMatchObject({ subject: message.subject, message: message.message, recipients: 2, sentById: admin.id });
    expect((await db.auditLog.findFirstOrThrow({ where: { organizationId: organization.id, action: 'support.direct_email_sent' } })).metadataJson).toMatchObject({ directMessageId: stored.id });
    const view = await getOrganization360(db, actorFor(admin.id, [], { isSuperadmin: true }), organization.id);
    expect(view?.directMessages).toEqual([{ id: stored.id, subject: message.subject, message: message.message, recipients: 2, sentAt: sentAt.toISOString() }]);

    // Antes de los 12 meses no se toca; después, se borra el texto y queda el rastro del envío.
    await purgeOldDirectMessages(db, new Date(sentAt.getTime() + 364 * 86_400_000), 500);
    expect(await db.platformDirectMessage.count({ where: { id: stored.id } })).toBe(1);
    await purgeOldDirectMessages(db, new Date(sentAt.getTime() + 366 * 86_400_000), 500);
    expect(await db.platformDirectMessage.count({ where: { id: stored.id } })).toBe(0);
    expect(await db.auditLog.count({ where: { organizationId: organization.id, action: 'support.direct_email_sent' } })).toBe(1);
  });
});

describe('QA-LEG05 · consola: compromiso de confidencialidad y revisión semestral (decisión 94, L-059)', () => {
  it('la persona del equipo acepta el compromiso una vez, con versión y fecha; otra cuenta no puede', async () => {
    const admin = await createUser(db, { isSuperadmin: true, twoFactorEnabled: true, consoleConfidentialityVersion: null, consoleConfidentialityAcceptedAt: null });
    const actor = actorFor(admin.id, [], { isSuperadmin: true });
    const now = new Date();
    await acceptConsoleConfidentiality(db, actor, undefined, now);
    expect(await db.user.findUniqueOrThrow({ where: { id: admin.id } })).toMatchObject({ consoleConfidentialityVersion: CONSOLE_CONFIDENTIALITY_VERSION, consoleConfidentialityAcceptedAt: now });
    await acceptConsoleConfidentiality(db, actor, undefined, new Date(now.getTime() + 1_000));
    expect(await db.auditLog.count({ where: { action: 'superadmin.confidentiality_accepted', actorUserId: admin.id } })).toBe(1);
    expect((await db.user.findUniqueOrThrow({ where: { id: admin.id } })).consoleConfidentialityAcceptedAt).toEqual(now);

    const family = await createUser(db);
    await expect(acceptConsoleConfidentiality(db, actorFor(family.id, []), undefined, now)).rejects.toBeInstanceOf(TenantAccessError);
    expect(await db.auditLog.count({ where: { actorUserId: family.id, action: 'tenant.access_denied', metadataJson: { path: ['attempted'], equals: 'superadmin.confidentiality_accept' } } })).toBe(1);
    await expect(acceptConsoleConfidentiality(db, { ...actor, secondFactor: false }, undefined, now)).rejects.toBeInstanceOf(TenantAccessError);
    // La base exige versión y fecha juntas.
    await expect(db.user.update({ where: { id: family.id }, data: { consoleConfidentialityVersion: CONSOLE_CONFIDENTIALITY_VERSION } })).rejects.toThrow();
  });

  it('sin el compromiso aceptado, KORUM no ve nada de una entidad ni hace nada: ni la ficha 360º, ni el negocio, ni el DNI, ni las acciones verificadas (auditoría del 5.10c)', async () => {
    const { organization, director } = await team();
    const { documentId } = await uploadDni(director, organization.id, { holder: 'SELF' });
    const pending = await createUser(db, { isSuperadmin: true, twoFactorEnabled: true, consoleConfidentialityVersion: null, consoleConfidentialityAcceptedAt: null });
    const korum = actorFor(pending.id, [], { isSuperadmin: true });
    await expect(getOrganization360(db, korum, organization.id)).rejects.toMatchObject({ reason: 'CONFIDENTIALITY_REQUIRED' });
    await expect(getConsoleBusiness(db, korum, {})).rejects.toMatchObject({ reason: 'CONFIDENTIALITY_REQUIRED' });
    await expect(openKybDocument(db, storage, korum, organization.id, documentId)).rejects.toMatchObject({ reason: 'CONFIDENTIALITY_REQUIRED' });
    await expect(loadEntitySettings(db, korum, organization.id)).rejects.toBeInstanceOf(TenantAccessError);
    expect(await db.auditLog.count({ where: { actorUserId: pending.id, action: 'tenant.access_denied', metadataJson: { path: ['reason'], equals: 'CONFIDENTIALITY_REQUIRED' } } })).toBeGreaterThanOrEqual(4);
    expect(await db.auditLog.count({ where: { actorUserId: pending.id, action: 'superadmin.access' } })).toBe(0);
    // Las acciones del Super-Admin verificado tampoco: la sesión con el segundo factor reciente no basta.
    const session = await db.session.create({ data: { id: `ses-${pending.id}`, token: `tok-${pending.id}`, userId: pending.id, expiresAt: new Date(Date.now() + 3_600_000), secondFactorVerifiedAt: new Date() } });
    await expect(verifySuperadminSession(db, { userId: pending.id, sessionId: session.id, operation: 'test.operation' })).rejects.toMatchObject({ reason: 'CONFIDENTIALITY_REQUIRED' });
    // Tras aceptarlo, todo vuelve a funcionar.
    await acceptConsoleConfidentiality(db, korum);
    await expect(getOrganization360(db, korum, organization.id)).resolves.toMatchObject({ organization: { id: organization.id } });
  });

  it('la revisión semestral queda anotada con cuántas personas tienen acceso, y deja de tocar hasta dentro de 6 meses', async () => {
    const { actor } = await verifiedSuperadmin(db);
    const now = new Date();
    await recordAccessReview(db, actor, undefined, now);
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: 'superadmin.access_reviewed', actorUserId: actor.userId } });
    expect(audit.metadataJson).toMatchObject({ admins: expect.any(Number), pendingConfidentiality: expect.any(Number) });
    const review = await loadAccessReview(db, new Date(now.getTime() + 1_000));
    expect(review.due).toBe(false);
    expect(review.nextReviewAt!.getTime() - review.lastReviewedAt!.getTime()).toBe(182 * 86_400_000);
    expect((await loadAccessReview(db, new Date(now.getTime() + 183 * 86_400_000))).due).toBe(true);
  });
});

describe('QA-LEG05 · lista de accesos de KORUM (L-065, contrato de encargo §8)', () => {
  it('la auditoría y el negocio de la consola filtrados por una entidad quedan anotados con esa entidad', async () => {
    const { organization } = await team();
    const { admin } = await verifiedSuperadmin(db);
    const korum = actorFor(admin.id, [], { isSuperadmin: true });
    const before = await db.auditLog.count({ where: { organizationId: organization.id, action: 'superadmin.access' } });
    await getConsoleAudit(db, korum, { organizationId: organization.id });
    await getConsoleBusiness(db, korum, { organizationId: organization.id });
    const rows = await db.auditLog.findMany({ where: { organizationId: organization.id, action: 'superadmin.access' }, orderBy: { id: 'asc' } });
    expect(rows).toHaveLength(before + 2);
    expect(rows.slice(-2).map((row) => (row.metadataJson as { operation: string }).operation)).toEqual(['console.audit', 'console.business']);
    // Sin filtro de entidad no hay entidad que anotar (sigue quedando la apertura de la consola, sin entidad).
    await getConsoleAudit(db, korum, {});
    expect(await db.auditLog.count({ where: { organizationId: organization.id, action: 'superadmin.access' } })).toBe(before + 2);
  });
});
