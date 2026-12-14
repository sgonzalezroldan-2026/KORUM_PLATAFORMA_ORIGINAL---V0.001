import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { removeRetiredPublicFiles } from '@/core/jobs/handlers/retired-files';
import { checkPendingImageRemovals } from '@/core/jobs/handlers/support-checks';
import { erasePersonalData } from '@/core/privacy/erasure.service';
import { purgeExpiredPublicationRecords } from '@/core/privacy/retention-purge';
import { retireExpiredSponsorLogos } from '@/core/privacy/retention-sponsors';
import type { Prisma } from '@/generated/prisma/client';
import type { MemberRole } from '@/generated/prisma/enums';
import type { KorumPrismaClient } from '@/lib/prisma';
import { loadSupportInbox } from '@/repositories/support-inbox.repository';
import { toThread } from '@/repositories/support-thread.repository';
import { loadUserActor } from '@/repositories/actor';
import { TenantAccessError, type SessionActor } from '@/repositories/tenant-guard';
import { loadEntityImages, removeImageByKorum } from '@/services/admin/entity-images.service';
import { answerPlatformTicket } from '@/services/admin/console-support.service';
import { closeImageRequest, loadConsoleModeration, moderateSupportReply } from '@/services/admin/support-moderation.service';
import { publishInitiativeCover, removeInitiativeCover } from '@/services/panel/initiative-cover.service';
import { MemoryStorage } from '@/services/storage/memory-storage';
import { buildPersonalDataExport } from '@/core/privacy/personal-data-export';
import type { StorageProvider } from '@/services/storage/storage-provider';
import { reportReply, submitFollowUp } from '@/services/support/support-follow-up.service';
import { answerFamilyTicket } from '@/services/support/support-inbox.service';
import { listSupportTicketsOf, submitSupportTicket } from '@/services/support/support-requests.service';
import { jpegWithExif } from './image-fixtures';
import { createInitiative, createOrganization, createTestClient, createUser, TEST_HMAC_SECRET, TEST_KEYRING, uniqueId, verifiedSuperadmin } from './test-database';

/**
 * Sprint 5.24a · contra PostgreSQL real: la conversación corta de soporte (la familia sigue escribiendo y puede reabrir 14 días), denunciar y ocultar una
 * respuesta del centro (`L-121`), retirar una imagen en 72 horas (`L-008`), la limpieza del almacén (`L-102`) y el borrado a su plazo de las condiciones aceptadas
 * y de los textos anteriores (N145).
 */

const DAY = 86_400_000;

let db: KorumPrismaClient;
let storage: MemoryStorage;

beforeAll(() => {
  db = createTestClient();
  storage = new MemoryStorage();
});

afterAll(async () => {
  await db.outboxMessage.updateMany({ where: { templateKey: { startsWith: 'support.' }, status: 'PENDING' }, data: { status: 'CANCELLED' } });
  await db.outboxMessage.updateMany({ where: { templateKey: 'image.removedByKorum', status: 'PENDING' }, data: { status: 'CANCELLED' } });
  await db.$disconnect();
});

const actorFor = (userId: string, organizationId: string, role: MemberRole): SessionActor => ({ kind: 'user', userId, isSuperadmin: false, memberships: [{ organizationId, role }], secondFactor: true });

async function team() {
  const organization = await createOrganization(db, { kybStatus: 'VERIFIED' });
  const [director, cosigner] = await Promise.all([createUser(db, { twoFactorEnabled: true }), createUser(db, { twoFactorEnabled: true })]);
  await db.organizationMember.createMany({ data: [{ organizationId: organization.id, userId: director.id, role: 'DIRECTOR' }, { organizationId: organization.id, userId: cosigner.id, role: 'COSIGNER' }] });
  return { organization, director: actorFor(director.id, organization.id, 'DIRECTOR') };
}

/** El Super-Admin con su segundo factor de esta sesión, como lo arma la consola. */
async function consoleAdmin(): Promise<SessionActor> {
  const admin = await createUser(db, { isSuperadmin: true, twoFactorEnabled: true });
  return loadUserActor(db, admin.id, { ipHash: 'h' }, { secondFactor: true });
}

const randomCode = () => `TCK-${Math.random().toString(36).replace(/[^a-hjkmnp-z2-9]/g, '').padEnd(6, 'k').slice(0, 6).toUpperCase()}`;

async function familyTicket(organizationId: string, overrides: Partial<Prisma.SupportTicketUncheckedCreateInput> = {}) {
  const family = await createUser(db);
  const ticket = await db.supportTicket.create({
    data: { ticketCode: randomCode(), organizationId, originLabel: 'CEIP de pruebas', senderEmail: family.email, senderUserId: family.id, target: 'ORGANIZATION', topic: 'INITIATIVE', subject: 'Toldos del patio', message: 'Quería saber cuándo se instalan los toldos.', ...overrides }
  });
  return { family, ticket };
}

const followUp = (userId: string, ticketCode: string, message = 'Gracias, pero aún tengo una duda.', now = new Date()) => submitFollowUp({ db, hmacSecret: TEST_HMAC_SECRET }, userId, { ticketCode, message }, now);

describe('la conversación corta', () => {
  it('la familia sigue escribiendo: quienes firman reciben un aviso sin su email, y el tope es de cinco mensajes', async () => {
    const { organization } = await team();
    const { family, ticket } = await familyTicket(organization.id);
    for (let index = 1; index <= 5; index += 1) {
      const sent = await followUp(family.id, ticket.ticketCode, `Mensaje número ${index} de la familia.`);
      expect(sent).toMatchObject({ status: 'SENT', reopened: false, target: 'ORGANIZATION' });
      if (sent.status === 'SENT') expect(sent.outboxIds).toHaveLength(2);
    }
    expect(await followUp(family.id, ticket.ticketCode)).toEqual({ status: 'REJECTED', reason: 'LIMIT_REACHED' });
    expect(await db.supportMessage.count({ where: { ticketId: ticket.id, author: 'SENDER' } })).toBe(5);
    const notices = await db.outboxMessage.findMany({ where: { templateKey: 'support.followUp', organizationId: organization.id } });
    expect(notices).toHaveLength(10);
    expect(JSON.stringify(notices.map((row) => row.payloadJson))).not.toContain(family.email);
    expect(JSON.stringify(notices.map((row) => row.payloadJson))).not.toContain('Mensaje número');
  });

  it('resuelta se reabre escribiendo hasta el final del día 14 en España; después ya no', async () => {
    const { organization } = await team();
    const resolvedAt = new Date('2026-12-01T10:00:00.000Z');
    const { family, ticket } = await familyTicket(organization.id, { status: 'RESOLVED', resolvedAt });
    // El día 14 siguiente es el 15 de diciembre: hasta las 23:59 de España (22:59 UTC).
    expect(await followUp(family.id, ticket.ticketCode, undefined, new Date('2026-12-15T23:00:00.000Z'))).toEqual({ status: 'REJECTED', reason: 'CLOSED' });
    expect(await followUp(family.id, ticket.ticketCode, undefined, new Date('2026-12-15T22:30:00.000Z'))).toMatchObject({ status: 'SENT', reopened: true });
    expect(await db.supportTicket.findUniqueOrThrow({ where: { id: ticket.id } })).toMatchObject({ status: 'OPEN', resolvedAt: null });
  });

  it('solo quien la escribió: otra persona, una consulta de la entidad o una ya vaciada no admiten mensajes', async () => {
    const { organization } = await team();
    const { family, ticket } = await familyTicket(organization.id);
    const stranger = await createUser(db);
    expect(await followUp(stranger.id, ticket.ticketCode)).toEqual({ status: 'REJECTED', reason: 'NOT_FOUND' });
    const { ticket: fromOrg, family: signer } = await familyTicket(organization.id, { target: 'SUPERADMIN', fromOrganization: true });
    expect(await followUp(signer.id, fromOrg.ticketCode)).toEqual({ status: 'REJECTED', reason: 'NOT_FOUND' });
    await db.supportTicket.update({ where: { id: ticket.id }, data: { message: '', subject: '' } });
    expect(await followUp(family.id, ticket.ticketCode)).toEqual({ status: 'REJECTED', reason: 'PURGED' });
    expect(await db.supportMessage.count({ where: { ticketId: { in: [ticket.id, fromOrg.id] } } })).toBe(0);
  });

  it('probar el código de otra persona deja rastro, gasta cupo y, a KORUM, no sale en el registro de la entidad', async () => {
    const { organization } = await team();
    const { ticket } = await familyTicket(organization.id);
    const stranger = await createUser(db);
    for (let index = 0; index < 10; index += 1) expect(await followUp(stranger.id, ticket.ticketCode)).toEqual({ status: 'REJECTED', reason: 'NOT_FOUND' });
    expect(await followUp(stranger.id, ticket.ticketCode)).toEqual({ status: 'REJECTED', reason: 'RATE_LIMITED' });
    expect(await reportReply({ db, hmacSecret: TEST_HMAC_SECRET }, stranger.id, { ticketCode: ticket.ticketCode, messageId: 1, reason: 'OTHER' })).toEqual({ status: 'REJECTED', reason: 'RATE_LIMITED' });
    expect(await db.auditLog.count({ where: { actorUserId: stranger.id, action: 'tenant.access_denied', organizationId: null } })).toBe(10);

    const { family, ticket: toKorum } = await familyTicket(organization.id, { target: 'SUPERADMIN' });
    expect((await followUp(family.id, toKorum.ticketCode)).status).toBe('SENT');
    expect((await db.auditLog.findFirstOrThrow({ where: { action: 'support.ticket_follow_up', targetId: String(toKorum.id) } })).organizationId).toBeNull();
  });

  it('a lo que escribe una entidad, KORUM contesta una vez aunque lleguen dos respuestas a la vez', async () => {
    const { organization } = await team();
    const { ticket } = await familyTicket(organization.id, { target: 'SUPERADMIN', fromOrganization: true });
    const actor = await consoleAdmin();
    const reply = (text: string) => answerPlatformTicket(db, actor, { ticketCode: ticket.ticketCode, reply: text });
    const results = await Promise.all([reply('Primera respuesta de KORUM.'), reply('Segunda respuesta de KORUM.')]);
    expect(results.filter((result) => result.status === 'OK')).toHaveLength(1);
    expect(await db.supportMessage.count({ where: { ticketId: ticket.id } })).toBe(1);
  });

  it('dos envíos a la vez no pasan del tope', async () => {
    const { organization } = await team();
    const { family, ticket } = await familyTicket(organization.id);
    await db.supportMessage.createMany({ data: [1, 2, 3, 4].map((index) => ({ ticketId: ticket.id, author: 'SENDER' as const, body: `Mensaje ${index}` })) });
    const results = await Promise.all([followUp(family.id, ticket.ticketCode, 'El quinto, por un lado.'), followUp(family.id, ticket.ticketCode, 'El quinto, por otro.')]);
    expect(results.filter((result) => result.status === 'SENT')).toHaveLength(1);
    expect(await db.supportMessage.count({ where: { ticketId: ticket.id, author: 'SENDER' } })).toBe(5);
  });
});

async function answered() {
  const { organization, director } = await team();
  const { family, ticket } = await familyTicket(organization.id);
  await answerFamilyTicket({ db }, director, organization.id, { ticketCode: ticket.ticketCode, reply: 'Una respuesta que la familia considera ofensiva.' });
  const message = await db.supportMessage.findFirstOrThrow({ where: { ticketId: ticket.id, author: 'ANSWERER' } });
  return { organization, director, family, ticket, message };
}

const listedThread = async (family: { id: string; email: string }, ticketCode: string) => {
  const rows = await listSupportTicketsOf(db, { id: family.id, email: family.email, emailVerified: true, gdprAnonymizedAt: null });
  return toThread(rows.find((row) => row.ticketCode === ticketCode)!.messages, { forSender: true });
};

describe('denunciar y ocultar una respuesta del centro (L-121)', () => {
  it('la familia la denuncia una vez, KORUM la oculta (deja de leerla), la entidad recibe el motivo y puede volver a enseñarse y a ocultarse', async () => {
    const { organization, director, family, ticket, message } = await answered();
    const stranger = await createUser(db);
    const payload = { ticketCode: ticket.ticketCode, messageId: message.id, reason: 'OFFENSIVE' };
    expect(await reportReply({ db, hmacSecret: TEST_HMAC_SECRET }, stranger.id, payload)).toEqual({ status: 'REJECTED', reason: 'NOT_FOUND' });
    expect(await reportReply({ db, hmacSecret: TEST_HMAC_SECRET }, family.id, payload)).toEqual({ status: 'REPORTED' });
    expect(await reportReply({ db, hmacSecret: TEST_HMAC_SECRET }, family.id, payload)).toEqual({ status: 'REJECTED', reason: 'ALREADY_REPORTED' });
    // La entidad no sabe que se ha denunciado: el rastro no le pertenece hasta que se decide.
    expect(await db.auditLog.count({ where: { organizationId: organization.id, action: 'support.reply_reported' } })).toBe(0);

    // Ni los datos de la pantalla del centro llevan la marca de la denuncia ni el email: solo estas claves.
    const inbox = await loadSupportInbox(db, director, organization.id);
    const seen = [...inbox.families.waiting, ...inbox.families.resolved].find((row) => row.ticketCode === ticket.ticketCode)!;
    expect(Object.keys(seen).sort()).toEqual(['canNotify', 'createdAt', 'message', 'messages', 'reopenedAt', 'resolvedAt', 'status', 'subject', 'ticketCode', 'topic']);
    expect(Object.keys(seen.messages[0]!).sort()).toEqual(['author', 'body', 'createdAt', 'hidden', 'id']);
    expect((await listedThread(family, ticket.ticketCode))[0]).toMatchObject({ reported: true, reportReviewed: false });

    const actor = await consoleAdmin();
    expect((await loadConsoleModeration(db)).pending.map((row) => row.messageId)).toContain(message.id);
    const hidden = await moderateSupportReply(db, actor, { messageId: message.id, decision: 'HIDE' });
    expect(hidden.status).toBe('DONE');
    expect(await moderateSupportReply(db, actor, { messageId: message.id, decision: 'KEEP' })).toEqual({ status: 'REJECTED', reason: 'ALREADY_DECIDED' });
    expect((await listedThread(family, ticket.ticketCode))[0]).toMatchObject({ hidden: true, body: '' });
    expect(await db.outboxMessage.count({ where: { templateKey: 'support.replyHidden', organizationId: organization.id } })).toBe(2);
    expect(await db.outboxMessage.count({ where: { templateKey: 'support.reportDecided', toAddress: family.email } })).toBe(1);

    expect((await moderateSupportReply(db, actor, { messageId: message.id, decision: 'RESTORE' })).status).toBe('DONE');
    expect((await listedThread(family, ticket.ticketCode))[0]).toMatchObject({ hidden: false, body: 'Una respuesta que la familia considera ofensiva.', reportReviewed: true });
    // Volver a enseñarla también se avisa: a quienes firman y a quien la denunció.
    expect(await db.outboxMessage.count({ where: { templateKey: 'support.replyRestored', organizationId: organization.id } })).toBe(2);
    expect(await db.outboxMessage.count({ where: { templateKey: 'support.reportDecided', toAddress: family.email, payloadJson: { path: ['restored'], equals: true } } })).toBe(1);
    expect((await loadConsoleModeration(db)).reviewed.find((row) => row.messageId === message.id)).toMatchObject({ hidden: false });

    // La que se volvió a enseñar se puede ocultar otra vez, con sus avisos de nuevo.
    expect((await moderateSupportReply(db, actor, { messageId: message.id, decision: 'HIDE' }, new Date(Date.now() + 1000))).status).toBe('DONE');
    expect(await db.outboxMessage.count({ where: { templateKey: 'support.replyHidden', organizationId: organization.id } })).toBe(4);
    expect(await db.outboxMessage.count({ where: { templateKey: 'support.reportDecided', toAddress: family.email } })).toBe(3);
    expect((await loadConsoleModeration(db)).reviewed.find((row) => row.messageId === message.id)).toMatchObject({ hidden: true });
    // La copia de sus datos lleva su denuncia: cuándo y por qué.
    const dpo = await verifiedSuperadmin(db);
    const copy = await buildPersonalDataExport(db, TEST_KEYRING, { kind: 'superadmin', actor: dpo.actor, userId: family.id });
    expect(copy.supportTickets[0]?.messages[0]).toMatchObject({ hidden: true, body: '', report: { at: expect.any(String), reason: expect.any(String) } });
  });

  it('una denuncia que se mantuvo se puede ocultar después', async () => {
    const { family, ticket, message } = await answered();
    expect(await reportReply({ db, hmacSecret: TEST_HMAC_SECRET }, family.id, { ticketCode: ticket.ticketCode, messageId: message.id, reason: 'OTHER' })).toEqual({ status: 'REPORTED' });
    const actor = await consoleAdmin();
    expect((await moderateSupportReply(db, actor, { messageId: message.id, decision: 'KEEP' })).status).toBe('DONE');
    expect((await moderateSupportReply(db, actor, { messageId: message.id, decision: 'HIDE' })).status).toBe('DONE');
    expect((await listedThread(family, ticket.ticketCode))[0]).toMatchObject({ hidden: true });
  });

  it('las de KORUM no se denuncian, y solo el Super-Admin decide', async () => {
    const { family, message, ticket, director } = await answered();
    await db.supportTicket.update({ where: { id: ticket.id }, data: { target: 'SUPERADMIN' } });
    expect(await reportReply({ db, hmacSecret: TEST_HMAC_SECRET }, family.id, { ticketCode: ticket.ticketCode, messageId: message.id, reason: 'OTHER' })).toEqual({ status: 'REJECTED', reason: 'NOT_ALLOWED' });
    await expect(moderateSupportReply(db, director, { messageId: message.id, decision: 'HIDE' })).rejects.toBeInstanceOf(TenantAccessError);
  });

  it('la base no deja denunciar ni ocultar lo que escribió la familia', async () => {
    const { organization } = await team();
    const { ticket } = await familyTicket(organization.id);
    await expect(db.supportMessage.create({ data: { ticketId: ticket.id, author: 'SENDER', body: 'x', hiddenAt: new Date() } })).rejects.toThrow();
    await expect(db.supportMessage.create({ data: { ticketId: ticket.id, author: 'ANSWERER', body: 'x', reportResolvedAt: new Date() } })).rejects.toThrow();
  });
});

describe('retirar una imagen en 72 horas (L-008)', () => {
  async function withCover() {
    const { organization, director } = await team();
    const initiative = await createInitiative(db, organization.id, { status: 'FUNDRAISING' });
    const { fileId } = await publishInitiativeCover(db, storage, director, { organizationId: organization.id, initiativeId: initiative.id, bytes: jpegWithExif(), declaredMimeType: 'image/jpeg', fileName: 'toldos.jpg', noMinorsConfirmed: true });
    const asset = await db.fileAsset.findUniqueOrThrow({ where: { id: fileId } });
    return { organization, director, initiative, fileId, asset };
  }

  it('avisa al momento a quienes firman y a KORUM, que la ve desde que llega; la tarea diaria es el respaldo y KORUM cierra la petición', async () => {
    const { organization } = await team();
    const family = await createUser(db);
    const korum = await createUser(db, { isSuperadmin: true });
    const now = new Date();
    const asked = new Date(now.getTime() - 4 * DAY);
    const sent = await submitSupportTicket(
      { db, hmacSecret: TEST_HMAC_SECRET },
      { userId: family.id, payload: { orgSlug: organization.slug, topic: 'IMAGE_REMOVAL', subject: 'Quitad la foto del patio', message: 'Sale mi hija en la foto de los toldos y no quiero que se publique.' }, actor: null, locale: 'ca' },
      asked
    );
    expect(sent.status).toBe('SENT');
    if (sent.status !== 'SENT') return;
    const ticket = await db.supportTicket.findUniqueOrThrow({ where: { ticketCode: sent.ticketCode } });
    expect(ticket.target).toBe('ORGANIZATION');

    // Las dos personas firmantes y cada Super-Admin, en la misma transacción; el de KORUM lleva el código, la entidad y los plazos, sin nada de la familia.
    const korumNotice = await db.outboxMessage.findFirstOrThrow({ where: { templateKey: 'support.imageRemovalKorum', toAddress: korum.email, idempotencyKey: { startsWith: `support.imageRemovalKorum:${sent.ticketCode}:` } } });
    expect(sent.noticeIds).toContain(korumNotice.id);
    expect(await db.outboxMessage.count({ where: { templateKey: 'support.imageRemoval', organizationId: organization.id } })).toBe(2);
    expect(korumNotice.payloadJson).toEqual({
      ticketCode: sent.ticketCode,
      organization: organization.name,
      deadline: new Date(asked.getTime() + 3 * DAY).toISOString(),
      removeBy: new Date(asked.getTime() + 3 * DAY - 3_600_000).toISOString()
    });
    // La consola la enseña desde que llega, con cuánto queda.
    const seen = async (at: Date) => (await loadConsoleModeration(db, at)).removals.find((row) => row.ticketCode === sent.ticketCode)?.stage;
    expect(await seen(asked)).toBe('TIME');
    expect(await seen(new Date(asked.getTime() + 3 * DAY - 60_000))).toBe('NOW');
    expect(await seen(now)).toBe('PASSED');

    // La alerta se abre desde las 24 horas y es crítica en la última pasada antes de que KORUM tenga que haberla retirado.
    const alert = () => db.opsAlert.findFirst({ where: { dedupeKey: `image-removal:${ticket.id}` } });
    await checkPendingImageRemovals(db, new Date(asked.getTime() + DAY - 60_000));
    expect(await alert()).toBeNull();
    await checkPendingImageRemovals(db, new Date(asked.getTime() + 30 * 3_600_000));
    expect(await alert()).toMatchObject({ type: 'IMAGE_REMOVAL_OVERDUE', severity: 'WARNING', resolvedAt: null });
    await checkPendingImageRemovals(db, new Date(asked.getTime() + 2 * DAY));
    expect(await alert()).toMatchObject({ severity: 'CRITICAL', resolvedAt: null });

    const actor = await consoleAdmin();
    expect((await closeImageRequest(db, actor, { ticketCode: sent.ticketCode, outcome: 'REMOVED' }, now)).status).toBe('DONE');
    expect((await db.supportTicket.findUniqueOrThrow({ where: { id: ticket.id } })).status).toBe('RESOLVED');
    expect((await db.opsAlert.findFirstOrThrow({ where: { dedupeKey: `image-removal:${ticket.id}` } })).resolvedAt).not.toBeNull();
    expect(await db.outboxMessage.count({ where: { templateKey: 'support.imageRequestClosed', toAddress: family.email } })).toBe(1);
    expect(await db.outboxMessage.count({ where: { templateKey: 'support.imageClosedByKorum', organizationId: organization.id } })).toBe(2);
    expect(await closeImageRequest(db, actor, { ticketCode: sent.ticketCode, outcome: 'REMOVED' }, now)).toEqual({ status: 'REJECTED', reason: 'NOT_FOUND' });
  });

  it('el centro solo la resuelve diciendo que la retiró y, si la familia la reabre, vuelven a contar 72 horas', async () => {
    const { organization, director } = await team();
    const now = new Date();
    const korum = await createUser(db, { isSuperadmin: true });
    const { family, ticket } = await familyTicket(organization.id, { topic: 'IMAGE_REMOVAL', createdAt: new Date(now.getTime() - 5 * DAY) });
    await checkPendingImageRemovals(db, now);
    expect(await db.opsAlert.count({ where: { dedupeKey: `image-removal:${ticket.id}`, resolvedAt: null } })).toBe(1);

    const answer = (payload: object) => answerFamilyTicket({ db }, director, organization.id, { ticketCode: ticket.ticketCode, ...payload }, now);
    expect(await answer({ status: 'RESOLVED' })).toEqual({ status: 'REJECTED', reason: 'IMAGE_NOT_CONFIRMED' });
    expect(await answer({ reply: 'Ya lo miramos.', status: 'RESOLVED' })).toEqual({ status: 'REJECTED', reason: 'IMAGE_NOT_CONFIRMED' });
    expect(await db.supportMessage.count({ where: { ticketId: ticket.id } })).toBe(0);
    expect(await answer({ status: 'RESOLVED', imageRemoved: true, confirmUnchanged: true })).toMatchObject({ status: 'OK', resolved: true });
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: 'support.ticket_answered', targetId: String(ticket.id) } });
    expect(audit.metadataJson).toMatchObject({ imageRemovedDeclared: true });
    // Resuelta sin escribir, quien la pidió recibe el aviso de que la entidad indica que la ha retirado.
    const closed = await db.outboxMessage.findFirstOrThrow({ where: { templateKey: 'support.imageRequestClosed', toAddress: family.email }, select: { payloadJson: true } });
    expect(closed.payloadJson).toMatchObject({ ticketCode: ticket.ticketCode, outcome: 'DECLARED' });

    const reopened = new Date(now.getTime() + 60_000);
    expect(await followUp(family.id, ticket.ticketCode, 'La foto sigue publicada.', reopened)).toMatchObject({ status: 'SENT', reopened: true });
    expect((await db.supportTicket.findUniqueOrThrow({ where: { id: ticket.id } })).reopenedAt).toEqual(reopened);
    expect(await db.opsAlert.count({ where: { dedupeKey: `image-removal:${ticket.id}`, resolvedAt: null } })).toBe(0);
    // Al reabrirla, quienes firman reciben el plazo nuevo y KORUM vuelve a saberlo al momento: las horas cuentan desde entonces.
    const signers = await db.outboxMessage.findMany({ where: { templateKey: 'support.imageRemoval', organizationId: organization.id }, select: { payloadJson: true } });
    expect(signers).toHaveLength(2);
    expect(signers[0]!.payloadJson).toMatchObject({ deadline: new Date(reopened.getTime() + 3 * DAY).toISOString() });
    expect(await db.outboxMessage.count({ where: { templateKey: 'support.followUp', organizationId: organization.id } })).toBe(0);
    expect(await db.outboxMessage.count({ where: { templateKey: 'support.imageRemovalKorum', toAddress: korum.email, idempotencyKey: { startsWith: `support.imageRemovalKorum:${ticket.ticketCode}:` } } })).toBe(1);
    const early = await loadConsoleModeration(db, new Date(reopened.getTime() + DAY));
    expect(early.removals.find((row) => row.ticketCode === ticket.ticketCode)).toMatchObject({ stage: 'TIME', deadline: new Date(reopened.getTime() + 3 * DAY).toISOString() });
    // Resuelta otra vez, la alerta se cierra en el mismo momento, sin esperar a la tarea.
    await checkPendingImageRemovals(db, new Date(reopened.getTime() + 2 * DAY));
    expect(await db.opsAlert.count({ where: { dedupeKey: `image-removal:${ticket.id}`, resolvedAt: null } })).toBe(1);
    const again = new Date(reopened.getTime() + 2 * DAY);
    expect(await answerFamilyTicket({ db }, director, organization.id, { ticketCode: ticket.ticketCode, status: 'RESOLVED', imageRemoved: true, confirmUnchanged: true }, again)).toMatchObject({ status: 'OK', resolved: true });
    expect(await db.opsAlert.count({ where: { dedupeKey: `image-removal:${ticket.id}`, resolvedAt: null } })).toBe(0);
  });

  it('sin ninguna imagen cambiada pregunta antes de darla por retirada y, si se confirma, KORUM lo comprueba (N153)', async () => {
    const { organization, director, initiative } = await withCover();
    const unchangedAlerts = () => db.opsAlert.count({ where: { organizationId: organization.id, type: 'IMAGE_REMOVAL_UNCHANGED', resolvedAt: null } });
    // Pedida justo después de publicar la portada: desde entonces no ha cambiado nada.
    const published = await db.auditLog.findFirstOrThrow({ where: { organizationId: organization.id, action: 'initiative.cover_published' } });
    const requestedAt = new Date(published.occurredAt.getTime() + 1);
    const { ticket } = await familyTicket(organization.id, { topic: 'IMAGE_REMOVAL', createdAt: requestedAt });
    const answer = (ticketCode: string, payload: object) => answerFamilyTicket({ db }, director, organization.id, { ticketCode, status: 'RESOLVED', imageRemoved: true, ...payload });
    expect(await answer(ticket.ticketCode, {})).toEqual({ status: 'REJECTED', reason: 'NO_IMAGE_CHANGES' });
    expect((await db.supportTicket.findUniqueOrThrow({ where: { id: ticket.id } })).status).not.toBe('RESOLVED');
    expect(await answer(ticket.ticketCode, { confirmUnchanged: true })).toMatchObject({ status: 'OK', resolved: true });
    expect(await unchangedAlerts()).toBe(1);
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: 'support.ticket_answered', targetId: String(ticket.id) } });
    expect(audit.metadataJson).toMatchObject({ imagesUnchanged: true });

    // Con una imagen quitada después de pedirlo, se resuelve sin preguntar ni avisar.
    const { ticket: second } = await familyTicket(organization.id, { topic: 'IMAGE_REMOVAL', createdAt: requestedAt });
    expect(await answer(second.ticketCode, {})).toEqual({ status: 'REJECTED', reason: 'NO_IMAGE_CHANGES' });
    await removeInitiativeCover(db, storage, director, organization.id, initiative.id);
    expect(await answer(second.ticketCode, {})).toMatchObject({ status: 'OK', resolved: true });
    expect(await unchangedAlerts()).toBe(1);
  });

  it('suprimir la cuenta no se lleva una retirada pendiente: se conserva sin email hasta resolverla y entonces se vacía', async () => {
    const { organization } = await team();
    const { family, ticket } = await familyTicket(organization.id, { topic: 'IMAGE_REMOVAL', message: 'Sale mi hijo en la foto del patio.' });
    expect(await followUp(family.id, ticket.ticketCode, 'Está en la página de logros.')).toMatchObject({ status: 'SENT' });
    const { ticket: other } = await familyTicket(organization.id, { senderUserId: family.id, senderEmail: family.email });
    await erasePersonalData(db, { paymentProvider: () => Promise.reject(new Error('sin tarjetas')), keyring: TEST_KEYRING, hmacSecret: TEST_HMAC_SECRET }, { userId: family.id, requestedBy: { kind: 'system', reason: 'INACTIVITY' } });

    expect(await db.supportTicket.findUniqueOrThrow({ where: { id: ticket.id } })).toMatchObject({ senderEmail: null, senderUserId: null, message: 'Sale mi hijo en la foto del patio.' });
    expect(await db.supportMessage.count({ where: { ticketId: ticket.id } })).toBe(1);
    expect(await db.supportTicket.findUniqueOrThrow({ where: { id: other.id } })).toMatchObject({ message: '', subject: '' });
    const now = new Date();
    expect((await loadConsoleModeration(db, now)).removals.map((row) => row.ticketCode)).toContain(ticket.ticketCode);

    const actor = await consoleAdmin();
    expect((await closeImageRequest(db, actor, { ticketCode: ticket.ticketCode, outcome: 'REMOVED' }, now)).status).toBe('DONE');
    expect(await db.supportTicket.findUniqueOrThrow({ where: { id: ticket.id } })).toMatchObject({ status: 'RESOLVED', message: '', subject: '' });
    expect(await db.supportMessage.count({ where: { ticketId: ticket.id } })).toBe(0);
    expect(await db.outboxMessage.count({ where: { templateKey: 'support.imageRequestClosed', idempotencyKey: { startsWith: `support.imageRequestClosed:${ticket.ticketCode}:` } } })).toBe(0);
  });

  it('KORUM la quita desde la ficha: deja de verse, sale del almacén, quienes firman lo saben y no quita una ya cambiada', async () => {
    const { organization, initiative, fileId, asset } = await withCover();
    expect((await loadEntityImages(db, organization.id)).map((image) => image.fileId)).toContain(fileId);
    const { actor } = await verifiedSuperadmin(db);
    const payload = { organizationId: organization.id, kind: 'COVER', refId: initiative.id, fileId, reason: 'FAMILY_REQUEST' };
    const done = await removeImageByKorum(db, () => storage, actor, payload);
    expect(done).toMatchObject({ status: 'DONE', orgSlug: organization.slug });
    expect((await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).coverFileId).toBeNull();
    expect(storage.has(asset.bucket, asset.objectKey)).toBe(false);
    expect(await db.outboxMessage.count({ where: { templateKey: 'image.removedByKorum', organizationId: organization.id } })).toBe(2);
    expect(await db.auditLog.count({ where: { organizationId: organization.id, action: 'organization.image_removed_by_korum' } })).toBe(1);
    expect(await removeImageByKorum(db, () => storage, actor, payload)).toEqual({ status: 'NOT_FOUND' });
  });

  it('la limpieza diaria confirma lo que ya no está en el almacén, y lo que falla se reintenta', async () => {
    const { director, organization, initiative, fileId } = await withCover();
    await removeInitiativeCover(db, storage, director, organization.id, initiative.id);
    const failing = { ...storage, remove: async () => Promise.reject(new Error('almacén caído')) } as unknown as StorageProvider;
    const failed = await removeRetiredPublicFiles(db, () => failing, new Date(), 500);
    expect(failed.failed).toBeGreaterThanOrEqual(1);
    expect((await db.fileAsset.findUniqueOrThrow({ where: { id: fileId } })).storageRemovedAt).toBeNull();
    const done = await removeRetiredPublicFiles(db, () => storage, new Date(), 500);
    expect(done.removed).toBeGreaterThanOrEqual(1);
    expect((await db.fileAsset.findUniqueOrThrow({ where: { id: fileId } })).storageRemovedAt).not.toBeNull();
  });
});

describe('condiciones aceptadas y textos anteriores (N145)', () => {
  it('se borran a los 6 años del cierre del ejercicio y no antes; la campaña se conserva', async () => {
    const { organization } = await team();
    const user = await createUser(db);
    const initiative = await createInitiative(db, organization.id, { status: 'FUNDRAISING' });
    const acceptance = (acceptedAt: Date) =>
      db.tariffAcceptance.create({
        data: { initiativeId: initiative.id, organizationId: organization.id, purpose: 'PUBLISH', acceptedById: user.id, acceptedAt, termsJson: {}, fingerprint: 'huella', goalCents: 10_000, commissionCents: 100, maintFeeCents: 0, gatewayCents: 50, totalRetainedCents: 150 }
      });
    const text = (replacedAt: Date) =>
      db.initiativeTextVersion.create({
        data: { initiativeId: initiative.id, organizationId: organization.id, description: 'Texto anterior', rewardEnabled: false, showPublicBreakdown: true, plaqueEnabled: false, targetFamiliesPerCourse: 0, replacedAt, replacedById: user.id }
      });
    const [oldAcceptance, freshAcceptance] = [await acceptance(new Date('2018-03-10T10:00:00.000Z')), await acceptance(new Date())];
    const [oldText, freshText] = [await text(new Date('2018-03-10T10:00:00.000Z')), await text(new Date())];

    await purgeExpiredPublicationRecords(db, new Date(), 500);
    expect(await db.tariffAcceptance.findUnique({ where: { id: oldAcceptance.id } })).toBeNull();
    expect(await db.initiativeTextVersion.findUnique({ where: { id: oldText.id } })).toBeNull();
    expect(await db.tariffAcceptance.findUnique({ where: { id: freshAcceptance.id } })).not.toBeNull();
    expect(await db.initiativeTextVersion.findUnique({ where: { id: freshText.id } })).not.toBeNull();
    expect(await db.initiative.findUnique({ where: { id: initiative.id } })).not.toBeNull();
  });
});

describe('logotipo de un comercio cuyo distintivo acabó (L-102)', () => {
  it('se retira pasado el plazo para renovar, y no si otra fila con el mismo fichero sigue vigente', async () => {
    const { organization } = await team();
    const now = new Date();
    const logo = () => db.fileAsset.create({ data: { bucket: 'korum-public', objectKey: `logo-${randomCode()}`, purpose: 'SPONSOR_LOGO', visibility: 'PUBLIC', mimeType: 'image/png', sizeBytes: 10, sha256: 'x'.repeat(64), organizationId: organization.id } });
    const sponsor = async (fileId: string, expiresAt: Date) => {
      return db.sponsor.create({ data: { organizationId: organization.id, name: 'Panadería La Espiga', contactPerson: 'Pruebas', phone: '600000000', email: `${uniqueId('comercio')}@pruebas.example`, sector: 'Panadería', tierLabel: 'Oro', amountCents: 25_000, feeGeneratedCents: 3_750, promo: '', code: uniqueId('SP'), status: 'APPROVED', expiresAt, logoFileId: fileId } });
    };
    const [old, renewed, recent] = [await logo(), await logo(), await logo()];
    const expired = new Date(now.getTime() - 40 * DAY);
    const gone = await sponsor(old.id, expired);
    await sponsor(renewed.id, expired);
    await sponsor(renewed.id, new Date(now.getTime() + 100 * DAY));
    await sponsor(recent.id, new Date(now.getTime() - 10 * DAY));

    // En la ficha, el logotipo que comparten una fila y su renovación sale una sola vez, y retirarlo lo suelta en las dos.
    expect((await loadEntityImages(db, organization.id)).filter((image) => image.fileId === renewed.id)).toHaveLength(1);
    await retireExpiredSponsorLogos(db, now, 500);
    expect((await db.fileAsset.findUniqueOrThrow({ where: { id: old.id } })).deletedAt).not.toBeNull();
    expect((await db.sponsor.findUniqueOrThrow({ where: { id: gone.id } })).logoFileId).toBeNull();
    expect((await db.fileAsset.findUniqueOrThrow({ where: { id: renewed.id } })).deletedAt).toBeNull();
    expect((await db.fileAsset.findUniqueOrThrow({ where: { id: recent.id } })).deletedAt).toBeNull();

    const row = (await loadEntityImages(db, organization.id)).find((image) => image.fileId === renewed.id)!;
    const { actor } = await verifiedSuperadmin(db);
    expect((await removeImageByKorum(db, () => storage, actor, { organizationId: organization.id, kind: 'SPONSOR_LOGO', refId: row.refId, fileId: renewed.id, reason: 'RIGHTS' })).status).toBe('DONE');
    expect(await db.sponsor.count({ where: { logoFileId: renewed.id } })).toBe(0);
  });
});
