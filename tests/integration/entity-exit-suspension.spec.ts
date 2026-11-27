import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addDays } from '@/core/entity/standing-rules';
import { publishInitiative } from '@/core/finance/campaign-window';
import { postJournal } from '@/core/finance/ledger.service';
import type { KorumPrismaClient } from '@/lib/prisma';
import { findPayoutBlockingSuspension, initiativeIsPublic } from '@/repositories/entity-standing';
import { getPublicOrganization } from '@/repositories/public.repository';
import { authorizeTenant, TenantAccessError, type SessionActor } from '@/repositories/tenant-guard';
import { announceClosure, cancelClosure, decideSuspendedFunds, liftSuspension, openBlockedCopy, StandingRejectedError, suspendEntity } from '@/services/admin/entity-standing.service';
import { cancelEntityExit, EntityExitRejectedError, requestEntityExit } from '@/services/entity/entity-exit.service';
import { purgeClosedEntityAcceptances, purgeOldEntityStanding } from '@/core/privacy/retention-cleanup';
import { runEntityLifecycle } from '@/services/entity/entity-lifecycle';
import { loadOrgStanding } from '@/services/admin/org-standing-data';
import { createInitiative, createOrganization, createTestClient, createUser, table, uniqueId, verifiedSuperadmin } from './test-database';

/**
 * Sprint 5.10d · baja de la entidad, suspensión por el Super-Admin y fin del encargo contra PostgreSQL real (`QA-LEG08`; decisiones 55, 56 y 96 a 99).
 *
 * - La baja la pide una sola persona firmante y la anula cualquiera hasta que empiezan los 30 días; mientras, no se publica nada nuevo; con dinero por mover no
 *   empiezan los 30 días; pasados, se cierra el acceso y se borra o anonimiza lo que la entidad trataba como responsable.
 * - La suspensión bloquea en el servidor lo que publica, cambia, firma o mueve dinero, con las excepciones; oculta la página solo con los motivos graves; su
 *   dinero se devuelve o se deja liquidar, y la plataforma lo devuelve sola el día 78; el cierre se anuncia 30 días antes; la copia bloqueada solo se abre anotada.
 */

let db: KorumPrismaClient;
const organizations: string[] = [];

beforeAll(async () => {
  db = createTestClient();
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
});

afterAll(async () => {
  // Ninguna campaña de estas pruebas queda esperando a la tarea de devoluciones de otros archivos (la base se comparte).
  await db.initiative.updateMany({ where: { organizationId: { in: organizations }, status: 'REFUNDING' }, data: { status: 'REFUNDED' } });
  await db.outboxMessage.deleteMany({ where: { organizationId: { in: organizations }, status: 'PENDING' } });
  await db.$disconnect();
});

const signerActor = (userId: string, organizationId: string, role: 'DIRECTOR' | 'COSIGNER'): SessionActor => ({ kind: 'user', userId, isSuperadmin: false, memberships: [{ organizationId, role }], secondFactor: true });

async function team(overrides: Parameters<typeof createOrganization>[1] = {}) {
  const organization = await createOrganization(db, { kybStatus: 'VERIFIED', generalEmail: `info-${uniqueId('g').toLowerCase()}@pruebas.example`, ...overrides });
  organizations.push(organization.id);
  const [director, cosigner] = await Promise.all([createUser(db, { twoFactorEnabled: true }), createUser(db, { twoFactorEnabled: true })]);
  await db.organizationMember.createMany({ data: [{ organizationId: organization.id, userId: director.id, role: 'DIRECTOR' }, { organizationId: organization.id, userId: cosigner.id, role: 'COSIGNER' }] });
  return { organization, director: signerActor(director.id, organization.id, 'DIRECTOR'), cosigner: signerActor(cosigner.id, organization.id, 'COSIGNER') };
}

const fresh = { secondFactorFresh: true };
const audits = (organizationId: string, action: string) => db.auditLog.count({ where: { organizationId, action } });
const standingOutbox = (organizationId: string) => db.outboxMessage.findMany({ where: { organizationId, templateKey: 'org.standing' }, select: { toAddress: true, payloadJson: true, idempotencyKey: true } });

describe('baja de la entidad (decisiones 55 y 98)', () => {
  it('una sola persona firmante la pide con su código, avisa a quienes firman y al email general, y desde entonces no se publica nada', async () => {
    const { organization, cosigner, director } = await team();
    await expect(requestEntityExit(db, cosigner, organization.id, { confirm: true }, { secondFactorFresh: false })).rejects.toMatchObject({ reason: 'REAUTH_REQUIRED' });
    await expect(requestEntityExit(db, cosigner, organization.id, {}, fresh)).rejects.toMatchObject({ reason: 'INVALID' });
    const { outbox } = await requestEntityExit(db, cosigner, organization.id, { confirm: true }, fresh);
    expect(outbox.length).toBe(3);
    const rows = await standingOutbox(organization.id);
    expect(rows.map((row) => row.toAddress)).toContain(organization.generalEmail);
    expect(rows.every((row) => (row.payloadJson as { stage: string }).stage === 'EXIT_REQUESTED')).toBe(true);
    expect(await audits(organization.id, 'organization.exit_requested')).toBe(1);
    await expect(requestEntityExit(db, director, organization.id, { confirm: true }, fresh)).rejects.toMatchObject({ reason: 'ALREADY_REQUESTED' });

    const draft = await createInitiative(db, organization.id, { stage: 'Toda la escuela' });
    await expect(publishInitiative(db, draft.id, new Date())).rejects.toThrow(/baja/);
  });

  it('la anula cualquiera de las dos hasta que empiezan los 30 días; después, no', async () => {
    const { organization, cosigner, director } = await team();
    await requestEntityExit(db, cosigner, organization.id, { confirm: true }, fresh);
    await cancelEntityExit(db, director, organization.id, { confirm: true }, fresh);
    expect(await db.organizationExit.findFirstOrThrow({ where: { organizationId: organization.id }, select: { status: true, cancelledById: true } })).toEqual({ status: 'CANCELLED', cancelledById: director.kind === 'user' ? director.userId : '' });
    expect(await audits(organization.id, 'organization.exit_cancelled')).toBe(1);
    // Se puede volver a pedir.
    await requestEntityExit(db, director, organization.id, { confirm: true }, fresh);
    const now = new Date();
    await runEntityLifecycle(db, now, 50);
    expect((await db.organizationExit.findFirstOrThrow({ where: { organizationId: organization.id, status: { not: 'CANCELLED' } } })).status).toBe('DOWNLOAD_WINDOW');
    await expect(cancelEntityExit(db, cosigner, organization.id, { confirm: true }, fresh)).rejects.toBeInstanceOf(EntityExitRejectedError);
    await expect(cancelEntityExit(db, cosigner, organization.id, { confirm: true }, fresh)).rejects.toMatchObject({ reason: 'TOO_LATE' });
  });

  it('con una campaña en marcha o dinero en la hucha no empiezan los 30 días; sin nada, empiezan; pasados, se cierra y se limpia', async () => {
    const { organization, cosigner } = await team();
    const campaign = await createInitiative(db, organization.id, { status: 'FUNDRAISING', firstPayinAt: new Date() });
    await requestEntityExit(db, cosigner, organization.id, { confirm: true }, fresh);
    const t0 = new Date();
    await runEntityLifecycle(db, t0, 50);
    expect((await db.organizationExit.findFirstOrThrow({ where: { organizationId: organization.id } })).status).toBe('WINDING_DOWN');

    // Liquidada la campaña, pero con dinero aún en su hucha: sigue esperando.
    await db.initiative.update({ where: { id: campaign.id }, data: { status: 'CLOSED' } });
    await postJournal(db, {
      idempotencyKey: uniqueId('test:exit-money'),
      kind: 'PAYIN_DONATION',
      description: 'Dinero que aún no ha salido',
      organizationId: organization.id,
      initiativeId: campaign.id,
      lines: [
        { account: 'PSP_CLEARING', direction: 'DEBIT', amountCents: 1000, organizationId: organization.id },
        { account: 'INITIATIVE_ESCROW', direction: 'CREDIT', amountCents: 1000, organizationId: organization.id, initiativeId: campaign.id }
      ]
    });
    await runEntityLifecycle(db, t0, 50);
    expect((await db.organizationExit.findFirstOrThrow({ where: { organizationId: organization.id } })).status).toBe('WINDING_DOWN');
    await postJournal(db, {
      idempotencyKey: uniqueId('test:exit-money-out'),
      kind: 'SPLIT_PAYOUT_ORGANIZATION',
      description: 'Sale a la entidad',
      organizationId: organization.id,
      initiativeId: campaign.id,
      lines: [
        { account: 'INITIATIVE_ESCROW', direction: 'DEBIT', amountCents: 1000, organizationId: organization.id, initiativeId: campaign.id },
        { account: 'PSP_CLEARING', direction: 'CREDIT', amountCents: 1000, organizationId: organization.id }
      ]
    });

    // Lo que la entidad trataba como responsable.
    const idea = await db.idea.create({ data: { organizationId: organization.id, alias: '#FAM-0001', authorCanonicalEmail: 'autora@pruebas.example', title: 'Más bancos en el patio', category: 'Patio', description: 'Texto de la familia', expiresAt: addDays(t0, 30) } });
    await db.ideaSignatureAudit.create({ data: { ideaId: idea.id, canonicalEmail: 'firma@pruebas.example', reason: 'ideas.audit.firstAccount' } });
    await db.ideaMessage.create({ data: { ideaId: idea.id, senderRole: 'ORGANIZATION', senderLabel: 'El centro', body: 'Gracias por la idea' } });
    await db.supportTicket.create({ data: { ticketCode: uniqueId('TCK'), organizationId: organization.id, originLabel: 'Portal', senderEmail: 'familia@pruebas.example', target: 'ORGANIZATION', subject: 'Duda', message: 'Mi consulta' } });
    const logo = await db.fileAsset.create({ data: { bucket: 'public', objectKey: uniqueId('logo'), visibility: 'PUBLIC', purpose: 'ORG_LOGO', mimeType: 'image/webp', sizeBytes: 10, sha256: 'x'.repeat(64), organizationId: organization.id } });
    await db.organization.update({ where: { id: organization.id }, data: { logoFileId: logo.id } });
    const volunteer = await createUser(db);
    await db.organizationMember.create({ data: { organizationId: organization.id, userId: volunteer.id, role: 'GATEKEEPER' } });

    await runEntityLifecycle(db, t0, 50);
    const opened = await db.organizationExit.findFirstOrThrow({ where: { organizationId: organization.id } });
    expect(opened.status).toBe('DOWNLOAD_WINDOW');
    expect(opened.downloadEndsAt?.getTime()).toBe(addDays(t0, 30).getTime());
    expect((await standingOutbox(organization.id)).some((row) => (row.payloadJson as { stage: string }).stage === 'DOWNLOAD_WINDOW')).toBe(true);
    // Durante los 30 días el panel sigue abierto: la entidad no está cerrada.
    expect((await db.organization.findUniqueOrThrow({ where: { id: organization.id } })).archivedAt).toBeNull();

    // Un día antes no se cierra; al pasar los 30 días, sí.
    await runEntityLifecycle(db, addDays(t0, 29), 50);
    expect((await db.organizationExit.findFirstOrThrow({ where: { organizationId: organization.id } })).status).toBe('DOWNLOAD_WINDOW');
    const closedAt = addDays(t0, 31);
    await runEntityLifecycle(db, closedAt, 50);
    const closed = await db.organization.findUniqueOrThrow({ where: { id: organization.id }, select: { archivedAt: true, logoFileId: true, publicIndexing: true } });
    expect(closed.archivedAt?.getTime()).toBe(closedAt.getTime());
    expect(closed).toMatchObject({ logoFileId: null, publicIndexing: false });
    expect((await db.organizationExit.findFirstOrThrow({ where: { organizationId: organization.id } })).status).toBe('CLOSED');
    expect(await db.organizationMember.count({ where: { organizationId: organization.id } })).toBe(0);
    expect(await db.idea.findUniqueOrThrow({ where: { id: idea.id }, select: { description: true, authorCanonicalEmail: true } })).toEqual({ description: '', authorCanonicalEmail: `anonimizado:idea:${idea.id}` });
    expect(await db.ideaMessage.count({ where: { ideaId: idea.id } })).toBe(0);
    expect((await db.ideaSignatureAudit.findFirstOrThrow({ where: { ideaId: idea.id } })).canonicalEmail).toMatch(/^anonimizado:firma:/);
    expect(await db.supportTicket.findFirstOrThrow({ where: { organizationId: organization.id }, select: { senderEmail: true, message: true } })).toEqual({ senderEmail: null, message: '' });
    expect((await db.fileAsset.findUniqueOrThrow({ where: { id: logo.id } })).retainUntil?.getTime()).toBe(closedAt.getTime());
    // La página deja de ser pública y lo que mueve dinero se conserva.
    await expect(getPublicOrganization(db, organization.slug)).rejects.toThrow();
    expect(await db.escrowLedgerEntry.count({ where: { organizationId: organization.id } })).toBe(4);
    expect(await audits(organization.id, 'organization.exit_closed')).toBe(1);
    // La base no deja deshacer el cierre.
    await expect(db.$executeRawUnsafe(`UPDATE ${table('OrganizationExit')} SET "status" = 'WINDING_DOWN' WHERE "organizationId" = $1`, organization.id)).rejects.toThrow(/KORUM_IMMUTABLE/);
    await expect(db.$executeRawUnsafe(`DELETE FROM ${table('OrganizationExit')} WHERE "organizationId" = $1`, organization.id)).rejects.toThrow(/KORUM_IMMUTABLE/);
  });
});

describe('suspensión por el Super-Admin (decisiones 56, 96 y 99)', () => {
  it('bloquea en el servidor lo que publica, cambia, firma o mueve dinero; deja consultar y las excepciones; avisa con el motivo y los hechos', async () => {
    const { organization, director } = await team();
    const { actor } = await verifiedSuperadmin(db, new Date(), 'organization.suspend');
    await expect(suspendEntity(db, actor, { organizationId: organization.id, reason: 'ETHICS', facts: 'Hechos suficientes.' })).rejects.toBeInstanceOf(StandingRejectedError);
    const { outbox } = await suspendEntity(db, actor, { organizationId: organization.id, reason: 'KYB_DOCUMENTS', facts: 'El certificado de la cuenta no coincide con la razón social.', correctionDeadline: '' });
    expect(outbox.length).toBe(3);
    const notice = (await standingOutbox(organization.id)).find((row) => (row.payloadJson as { stage: string }).stage === 'SUSPENDED');
    expect(notice?.payloadJson).toMatchObject({ reason: 'KYB_DOCUMENTS', facts: 'El certificado de la cuenta no coincide con la razón social.' });
    expect(await audits(organization.id, 'organization.suspended')).toBe(1);
    await expect(suspendEntity(db, actor, { organizationId: organization.id, reason: 'FRAUD', facts: 'Otra suspensión de toda la entidad.' })).rejects.toMatchObject({ reason: 'ALREADY_SUSPENDED' });

    const guard = (action: string) => authorizeTenant(db, director, organization.id, { roles: ['DIRECTOR', 'COSIGNER'], action, targetType: 'Organization' });
    await expect(guard('studio.publish')).rejects.toMatchObject({ reason: 'ENTITY_SUSPENDED' });
    await expect(guard('organization.settings_update')).rejects.toBeInstanceOf(TenantAccessError);
    await expect(guard('panel.view')).resolves.toMatchObject({ allowed: true });
    await expect(guard('kyb.document_upload')).resolves.toMatchObject({ allowed: true });
    await expect(guard('entity.exit_request')).resolves.toMatchObject({ allowed: true });
    expect(await db.auditLog.count({ where: { organizationId: organization.id, action: 'tenant.access_denied', metadataJson: { path: ['reason'], equals: 'ENTITY_SUSPENDED' } } })).toBe(2);
    // Con un motivo documental, la página sigue siendo pública.
    await expect(getPublicOrganization(db, organization.slug)).resolves.toMatchObject({ slug: organization.slug });

    // Pedir la baja no levanta la suspensión.
    await requestEntityExit(db, director, organization.id, { confirm: true }, fresh);
    await expect(guard('studio.save')).rejects.toMatchObject({ reason: 'ENTITY_SUSPENDED' });

    const active = await db.organizationSuspension.findFirstOrThrow({ where: { organizationId: organization.id, liftedAt: null } });
    await liftSuspension(db, actor, { suspensionId: active.id, note: 'Documentos corregidos' });
    await expect(guard('studio.save')).resolves.toMatchObject({ allowed: true });
    await expect(liftSuspension(db, actor, { suspensionId: active.id })).rejects.toMatchObject({ reason: 'NOT_SUSPENDED' });
    // Nada se ha borrado: la suspensión sigue en su tabla, levantada, y no se puede borrar.
    expect((await db.organizationSuspension.findUniqueOrThrow({ where: { id: active.id } })).liftedAt).not.toBeNull();
    await expect(db.$executeRawUnsafe(`DELETE FROM ${table('OrganizationSuspension')} WHERE "id" = $1`, active.id)).rejects.toThrow(/KORUM_IMMUTABLE/);
  });

  it('una sola campaña: solo se para lo que se hace sobre ella; con un motivo grave deja de verse y de cobrar', async () => {
    const { organization, director } = await team();
    const [suspended, other] = await Promise.all([createInitiative(db, organization.id, { status: 'FUNDRAISING' }), createInitiative(db, organization.id, { status: 'FUNDRAISING' })]);
    const { actor } = await verifiedSuperadmin(db, new Date(), 'organization.suspend');
    await suspendEntity(db, actor, { organizationId: organization.id, initiativeId: suspended.id, reason: 'ETHICS_MISLEADING_MONEY', facts: 'La descripción promete un destino que no es el real.' });
    const onInitiative = (initiativeId: number, action: string) => authorizeTenant(db, director, organization.id, { roles: ['DIRECTOR', 'COSIGNER'], action, targetType: 'Initiative', targetId: initiativeId });
    await expect(onInitiative(suspended.id, 'event.cancel')).rejects.toMatchObject({ reason: 'ENTITY_SUSPENDED' });
    await expect(onInitiative(other.id, 'event.cancel')).resolves.toMatchObject({ allowed: true });
    await expect(authorizeTenant(db, director, organization.id, { roles: ['DIRECTOR'], action: 'organization.settings_update', targetType: 'Organization' })).resolves.toMatchObject({ allowed: true });
    expect(await initiativeIsPublic(db, suspended.id)).toBe(false);
    expect(await initiativeIsPublic(db, other.id)).toBe(true);
    await expect(getPublicOrganization(db, organization.slug)).resolves.toMatchObject({ slug: organization.slug });
  });

  it('el dinero de lo suspendido: devolverlo, dejar liquidarlo (solo esa campaña) o, el día 78, devolverlo la plataforma sola', async () => {
    const { organization, director } = await team();
    const now = new Date();
    const [refund, release, auto, soon] = await Promise.all([
      createInitiative(db, organization.id, { status: 'FUNDRAISING', raisedCents: 2500, firstPayinAt: addDays(now, -10) }),
      createInitiative(db, organization.id, { status: 'GOAL_REACHED', raisedCents: 583_300, firstPayinAt: addDays(now, -20) }),
      createInitiative(db, organization.id, { status: 'FUNDRAISING', raisedCents: 0, firstPayinAt: addDays(now, -78) }),
      createInitiative(db, organization.id, { status: 'FUNDRAISING', raisedCents: 0, firstPayinAt: addDays(now, -76) })
    ]);
    const { actor } = await verifiedSuperadmin(db, now, 'organization.suspend');
    await suspendEntity(db, actor, { organizationId: organization.id, reason: 'FRAUD', facts: 'Pagos con tarjetas robadas en varias campañas.' });
    const suspension = await db.organizationSuspension.findFirstOrThrow({ where: { organizationId: organization.id, liftedAt: null } });
    // Fraude: la página deja de verse.
    await expect(getPublicOrganization(db, organization.slug)).rejects.toThrow();

    await decideSuspendedFunds(db, actor, { suspensionId: suspension.id, initiativeId: refund.id, choice: 'REFUND' });
    expect((await db.initiative.findUniqueOrThrow({ where: { id: refund.id } })).status).toBe('REFUNDING');
    await expect(decideSuspendedFunds(db, actor, { suspensionId: suspension.id, initiativeId: refund.id, choice: 'RELEASE' })).rejects.toMatchObject({ reason: 'NOT_RELEASABLE' });
    // Una campaña de presupuesto que aún recauda no se libera: no llegaría a liquidarse y su dinero se quedaría sin salida (auditoría financiera, H2).
    const fundraising = await createInitiative(db, organization.id, { status: 'FUNDRAISING', raisedCents: 0, firstPayinAt: addDays(now, -5) });
    await expect(decideSuspendedFunds(db, actor, { suspensionId: suspension.id, initiativeId: fundraising.id, choice: 'RELEASE' })).rejects.toMatchObject({ reason: 'NOT_RELEASABLE' });

    await decideSuspendedFunds(db, actor, { suspensionId: suspension.id, initiativeId: release.id, choice: 'RELEASE' });
    const payoutGuard = (initiativeId: number, action: string) => authorizeTenant(db, director, organization.id, { roles: ['DIRECTOR', 'COSIGNER'], action, targetType: 'Initiative', targetId: initiativeId });
    await expect(payoutGuard(release.id, 'payout.request')).resolves.toMatchObject({ allowed: true });
    await expect(payoutGuard(release.id, 'studio.save')).rejects.toMatchObject({ reason: 'ENTITY_SUSPENDED' });
    await expect(payoutGuard(refund.id, 'payout.request')).rejects.toMatchObject({ reason: 'ENTITY_SUSPENDED' });

    const result = await runEntityLifecycle(db, now, 100);
    expect(result.autoRefunds).toBeGreaterThanOrEqual(1);
    const automatic = await db.suspensionFundsDecision.findUniqueOrThrow({ where: { suspensionId_initiativeId: { suspensionId: suspension.id, initiativeId: auto.id } } });
    expect(automatic).toMatchObject({ choice: 'REFUND', decidedById: null });
    expect((await db.initiative.findUniqueOrThrow({ where: { id: auto.id } })).status).toBe('CANCELLED');
    expect(await db.opsAlert.count({ where: { type: 'SUSPENDED_FUNDS_WINDOW', status: 'OPEN', dedupeKey: `SUSPENDED_FUNDS_WINDOW:${suspension.id}:${soon.id}` } })).toBe(1);
    expect(await db.auditLog.count({ where: { organizationId: organization.id, action: 'organization.suspension_funds_decided', actorType: 'SYSTEM' } })).toBe(1);
    // Lo decidido no se cambia.
    await expect(db.$executeRawUnsafe(`UPDATE ${table('SuspensionFundsDecision')} SET "choice" = 'RELEASE' WHERE "id" = $1`, automatic.id)).rejects.toThrow(/KORUM_IMMUTABLE/);
  });

  it('el cierre se anuncia con 30 días (o al momento con su causa), se anula, y al levantar la suspensión se anula solo', async () => {
    const { organization } = await team();
    const now = new Date();
    const { actor } = await verifiedSuperadmin(db, now, 'organization.closure_announce');
    await expect(announceClosure(db, actor, { organizationId: organization.id, confirm: true })).rejects.toMatchObject({ reason: 'NOT_SUSPENDED' });
    await suspendEntity(db, actor, { organizationId: organization.id, reason: 'KYB_DOCUMENTS', facts: 'Faltan los estatutos firmados y no han llegado.' });
    await expect(announceClosure(db, actor, { organizationId: organization.id, shortNotice: 'FRAUD', confirm: true })).rejects.toMatchObject({ reason: 'SHORT_NOTICE_NOT_ALLOWED' });
    await announceClosure(db, actor, { organizationId: organization.id, confirm: true });
    const exit = await db.organizationExit.findFirstOrThrow({ where: { organizationId: organization.id } });
    expect(exit).toMatchObject({ origin: 'KORUM_CLOSURE', status: 'NOTICE', closureReason: 'KYB_DOCUMENTS' });
    expect(Math.round((exit.closureEffectiveAt!.getTime() - now.getTime()) / 86_400_000)).toBe(30);
    await cancelClosure(db, actor, { organizationId: organization.id });
    await expect(cancelClosure(db, actor, { organizationId: organization.id })).rejects.toMatchObject({ reason: 'NO_CLOSURE' });

    // Levantar la suspensión anula el cierre anunciado por ella.
    await announceClosure(db, actor, { organizationId: organization.id, confirm: true });
    const suspension = await db.organizationSuspension.findFirstOrThrow({ where: { organizationId: organization.id, liftedAt: null } });
    const lifted = await liftSuspension(db, actor, { suspensionId: suspension.id });
    expect(lifted.detail).toBe('CLOSURE_CANCELLED');
    expect(await db.organizationExit.count({ where: { organizationId: organization.id, status: { in: ['NOTICE', 'WINDING_DOWN', 'DOWNLOAD_WINDOW'] } } })).toBe(0);

    // Sin corregir la causa: pasado el aviso, termina lo que estaba en marcha (aquí nada) y empiezan los 30 días para descargar.
    await suspendEntity(db, actor, { organizationId: organization.id, reason: 'KYB_DOCUMENTS', facts: 'Siguen faltando los estatutos firmados.' });
    await announceClosure(db, actor, { organizationId: organization.id, confirm: true });
    await runEntityLifecycle(db, addDays(now, 29), 50);
    expect((await db.organizationExit.findFirstOrThrow({ where: { organizationId: organization.id, status: { not: 'CANCELLED' } } })).status).toBe('NOTICE');
    await runEntityLifecycle(db, addDays(now, 31), 50);
    expect((await db.organizationExit.findFirstOrThrow({ where: { organizationId: organization.id, status: { not: 'CANCELLED' } } })).status).toBe('DOWNLOAD_WINDOW');
    expect(await audits(organization.id, 'organization.closure_effective')).toBe(1);
  });

  it('la copia bloqueada de una entidad cerrada solo la abre KORUM para una reclamación o una autoridad, anotada', async () => {
    const organization = await createOrganization(db, { archivedAt: new Date() });
    organizations.push(organization.id);
    const { actor, admin } = await verifiedSuperadmin(db, new Date(), 'organization.blocked_copy_open');
    const korum: SessionActor = { kind: 'user', userId: admin.id, isSuperadmin: true, memberships: [], secondFactor: true };
    const read = () => authorizeTenant(db, korum, organization.id, { roles: ['DIRECTOR'], action: 'audit.read', targetType: 'Organization' });
    await expect(read()).rejects.toMatchObject({ reason: 'BLOCKED_COPY' });
    await expect(openBlockedCopy(db, actor, { organizationId: organization.id, purpose: 'AUTHORITY', reference: 'Requerimiento AEPD 12/2027' })).resolves.toMatchObject({ outbox: [] });
    await expect(read()).resolves.toMatchObject({ allowed: true, via: 'SUPERADMIN' });
    const open = await createOrganization(db);
    organizations.push(open.id);
    await expect(openBlockedCopy(db, actor, { organizationId: open.id, purpose: 'CLAIM', reference: 'RC-1' })).rejects.toMatchObject({ reason: 'NOT_CLOSED' });
    // La referencia es un número de expediente, sin nombres de personas.
    await expect(openBlockedCopy(db, actor, { organizationId: organization.id, purpose: 'ENTITY_REQUEST', reference: 'Petición de María' })).rejects.toMatchObject({ reason: 'INVALID' });
    // Los documentos del titular son de KORUM: se siguen viendo sin abrir la copia (auditoría de seguridad, B2).
    const other = await verifiedSuperadmin(db, new Date(), 'kyb.document_open');
    const otherKorum: SessionActor = { kind: 'user', userId: other.admin.id, isSuperadmin: true, memberships: [], secondFactor: true };
    await expect(authorizeTenant(db, otherKorum, organization.id, { roles: ['DIRECTOR'], action: 'kyb.document_open', targetType: 'KybDocument' })).resolves.toMatchObject({ allowed: true });
    await expect(authorizeTenant(db, otherKorum, organization.id, { roles: ['DIRECTOR'], action: 'audit.read', targetType: 'Organization' })).rejects.toMatchObject({ reason: 'BLOCKED_COPY' });
  });
});

describe('correcciones de las auditorías del 5.10d', () => {
  it('lo ya pagado se sigue dando y rechazar un comercio se permite; admitirlo en una campaña suspendida, no (decisiones 101 y 102)', async () => {
    const { organization, director } = await team();
    const campaign = await createInitiative(db, organization.id, { status: 'FUNDRAISING' });
    const { actor } = await verifiedSuperadmin(db, new Date(), 'organization.suspend');
    await suspendEntity(db, actor, { organizationId: organization.id, reason: 'FRAUD', facts: 'Indicios de cobros fraudulentos en la entidad.' });
    const guard = (action: string) => authorizeTenant(db, director, organization.id, { roles: ['DIRECTOR', 'COSIGNER', 'GATEKEEPER'], action, targetType: 'Initiative', targetId: campaign.id });
    for (const action of ['gate.check_in', 'voucher.redeem', 'gate.pin_set', 'sponsor.reject']) await expect(guard(action)).resolves.toMatchObject({ allowed: true });
    await expect(guard('sponsor.approve')).rejects.toMatchObject({ reason: 'ENTITY_SUSPENDED' });
  });

  it('una venta de vales caducada o cancelada no tiene nada que devolver: se decide sin error y lo gastado puede liquidarse (H1)', async () => {
    const { organization, director } = await team();
    const now = new Date();
    const sale = await createInitiative(db, organization.id, { status: 'GOAL_REACHED', format: 'TICKETING', ticketSubtype: 'VOUCHER', voucherTargetCount: 10, voucherValidUntil: addDays(now, -1), raisedCents: 1_000, firstPayinAt: addDays(now, -20) });
    const { actor } = await verifiedSuperadmin(db, now, 'organization.suspend');
    await suspendEntity(db, actor, { organizationId: organization.id, initiativeId: sale.id, reason: 'KYB_DOCUMENTS', facts: 'Falta el certificado de la cuenta de la entidad.' });
    const suspension = await db.organizationSuspension.findFirstOrThrow({ where: { initiativeId: sale.id, liftedAt: null } });
    await expect(decideSuspendedFunds(db, actor, { suspensionId: suspension.id, initiativeId: sale.id, choice: 'REFUND' })).resolves.toMatchObject({ detail: 'UNCHANGED' });
    await expect(authorizeTenant(db, director, organization.id, { roles: ['DIRECTOR'], action: 'payout.request', targetType: 'Initiative', targetId: sale.id })).resolves.toMatchObject({ allowed: true });
  });

  it('la baja de una entidad suspendida espera a que se aclare (decisión 104); y una venta de vales que aún valen sigue en marcha (A2)', async () => {
    const { organization, cosigner } = await team();
    const { actor } = await verifiedSuperadmin(db, new Date(), 'organization.suspend');
    await suspendEntity(db, actor, { organizationId: organization.id, reason: 'FRAUD', facts: 'Indicios de cobros fraudulentos en la entidad.' });
    await requestEntityExit(db, cosigner, organization.id, { confirm: true }, fresh);
    await runEntityLifecycle(db, new Date(), 50);
    expect((await db.organizationExit.findFirstOrThrow({ where: { organizationId: organization.id } })).status).toBe('WINDING_DOWN');
    const suspension = await db.organizationSuspension.findFirstOrThrow({ where: { organizationId: organization.id, liftedAt: null } });
    await liftSuspension(db, actor, { suspensionId: suspension.id });
    // Ya sin suspensión, pero con vales vendidos que aún se pueden gastar: tampoco empiezan los 30 días.
    await createInitiative(db, organization.id, { status: 'CLOSED', format: 'TICKETING', ticketSubtype: 'VOUCHER', voucherTargetCount: 10, voucherValidUntil: addDays(new Date(), 10) });
    await runEntityLifecycle(db, new Date(), 50);
    expect((await db.organizationExit.findFirstOrThrow({ where: { organizationId: organization.id } })).status).toBe('WINDING_DOWN');
    await runEntityLifecycle(db, addDays(new Date(), 11), 50);
    expect((await db.organizationExit.findFirstOrThrow({ where: { organizationId: organization.id } })).status).toBe('DOWNLOAD_WINDOW');
  });

  it('una campaña liberada que un contracargo devuelve a recaudar se puede devolver; si nadie decide, la plataforma la devuelve el día 78 (R1)', async () => {
    const { organization } = await team();
    const now = new Date();
    const [manual, automatic] = await Promise.all([
      createInitiative(db, organization.id, { status: 'GOAL_REACHED', raisedCents: 0, firstPayinAt: addDays(now, -10) }),
      createInitiative(db, organization.id, { status: 'GOAL_REACHED', raisedCents: 0, firstPayinAt: addDays(now, -78) })
    ]);
    const { actor } = await verifiedSuperadmin(db, now, 'organization.suspend');
    await suspendEntity(db, actor, { organizationId: organization.id, reason: 'FRAUD', facts: 'Indicios de cobros fraudulentos en la entidad.' });
    const suspension = await db.organizationSuspension.findFirstOrThrow({ where: { organizationId: organization.id, liftedAt: null } });
    for (const id of [manual.id, automatic.id]) await decideSuspendedFunds(db, actor, { suspensionId: suspension.id, initiativeId: id, choice: 'RELEASE' });
    // Un contracargo las deja por debajo de la meta: vuelven a recaudar (y una vence).
    await db.initiative.update({ where: { id: manual.id }, data: { status: 'FUNDRAISING' } });
    await db.initiative.update({ where: { id: automatic.id }, data: { status: 'EXPIRED' } });
    await expect(decideSuspendedFunds(db, actor, { suspensionId: suspension.id, initiativeId: manual.id, choice: 'RELEASE' })).rejects.toMatchObject({ reason: 'NOT_RELEASABLE' });
    await decideSuspendedFunds(db, actor, { suspensionId: suspension.id, initiativeId: manual.id, choice: 'REFUND' });
    expect((await db.initiative.findUniqueOrThrow({ where: { id: manual.id } })).status).toBe('CANCELLED');
    await runEntityLifecycle(db, now, 100);
    expect((await db.initiative.findUniqueOrThrow({ where: { id: automatic.id } })).status).toBe('CANCELLED');
    expect(await db.auditLog.count({ where: { organizationId: organization.id, action: 'organization.suspension_funds_decided', metadataJson: { path: ['supersedesRelease'], equals: true } } })).toBe(2);
  });

  it('con la entidad y la campaña suspendidas, lo que se decide con su dinero se decide una vez y vale para las dos', async () => {
    const { organization, director } = await team();
    const campaign = await createInitiative(db, organization.id, { status: 'GOAL_REACHED', raisedCents: 0, firstPayinAt: addDays(new Date(), -10) });
    const { actor } = await verifiedSuperadmin(db, new Date(), 'organization.suspend');
    await suspendEntity(db, actor, { organizationId: organization.id, reason: 'KYB_DOCUMENTS', facts: 'Falta el certificado de la cuenta de la entidad.' });
    await suspendEntity(db, actor, { organizationId: organization.id, initiativeId: campaign.id, reason: 'KYB_DOCUMENTS', facts: 'La campaña repite un documento caducado.' });
    const [entityWide, own] = await Promise.all([
      db.organizationSuspension.findFirstOrThrow({ where: { organizationId: organization.id, initiativeId: null, liftedAt: null } }),
      db.organizationSuspension.findFirstOrThrow({ where: { initiativeId: campaign.id, liftedAt: null } })
    ]);
    await decideSuspendedFunds(db, actor, { suspensionId: own.id, initiativeId: campaign.id, choice: 'RELEASE' });
    await expect(decideSuspendedFunds(db, actor, { suspensionId: entityWide.id, initiativeId: campaign.id, choice: 'REFUND' })).rejects.toMatchObject({ reason: 'ALREADY_DECIDED' });
    await expect(authorizeTenant(db, director, organization.id, { roles: ['DIRECTOR'], action: 'payout.request', targetType: 'Initiative', targetId: campaign.id })).resolves.toMatchObject({ allowed: true });
  });

  it('una liberación no vale para una suspensión que llega después: vuelve a parar la liquidación, a avisar y a pedir decisión (S1)', async () => {
    const { organization, director } = await team();
    const now = new Date();
    const campaign = await createInitiative(db, organization.id, { status: 'GOAL_REACHED', raisedCents: 0, firstPayinAt: addDays(now, -76) });
    const { actor } = await verifiedSuperadmin(db, now, 'organization.suspend');
    await suspendEntity(db, actor, { organizationId: organization.id, initiativeId: campaign.id, reason: 'KYB_DOCUMENTS', facts: 'La campaña repite un documento caducado.' });
    const own = await db.organizationSuspension.findFirstOrThrow({ where: { initiativeId: campaign.id, liftedAt: null } });
    await decideSuspendedFunds(db, actor, { suspensionId: own.id, initiativeId: campaign.id, choice: 'RELEASE' });
    const payoutGuard = () => authorizeTenant(db, director, organization.id, { roles: ['DIRECTOR'], action: 'payout.request', targetType: 'Initiative', targetId: campaign.id });
    await expect(payoutGuard()).resolves.toMatchObject({ allowed: true });

    // Después, toda la entidad, por fraude: la liberación anterior no la cubre.
    await suspendEntity(db, actor, { organizationId: organization.id, reason: 'FRAUD', facts: 'Pagos con tarjetas robadas en varias campañas.' });
    const entityWide = await db.organizationSuspension.findFirstOrThrow({ where: { organizationId: organization.id, initiativeId: null, liftedAt: null } });
    await expect(payoutGuard()).rejects.toMatchObject({ reason: 'ENTITY_SUSPENDED' });
    // La aprobación y el envío de la liquidación usan la misma comprobación.
    await expect(findPayoutBlockingSuspension(db, organization.id, campaign.id)).resolves.toMatchObject({ id: entityWide.id });
    // La tarea avisa (día 76: aún no devuelve) y la consola la enseña una sola vez, en la tarjeta de la campaña.
    await runEntityLifecycle(db, now, 100);
    expect(await db.opsAlert.count({ where: { type: 'SUSPENDED_FUNDS_WINDOW', status: 'OPEN', dedupeKey: `SUSPENDED_FUNDS_WINDOW:${entityWide.id}:${campaign.id}` } })).toBe(1);
    const view = await loadOrgStanding(db, organization.id, now);
    expect(view.suspensions.flatMap((suspension) => suspension.pendingFunds.map((row) => [suspension.id, row.initiativeId]))).toEqual([[own.id, campaign.id]]);

    // El Super-Admin vuelve a decidir (desde la tarjeta de la campaña): queda escrito en la suspensión nueva y se cierra el aviso.
    await decideSuspendedFunds(db, actor, { suspensionId: own.id, initiativeId: campaign.id, choice: 'RELEASE' });
    await expect(db.suspensionFundsDecision.findUniqueOrThrow({ where: { suspensionId_initiativeId: { suspensionId: entityWide.id, initiativeId: campaign.id } } })).resolves.toMatchObject({ choice: 'RELEASE' });
    await expect(payoutGuard()).resolves.toMatchObject({ allowed: true });
    expect(await db.opsAlert.count({ where: { type: 'SUSPENDED_FUNDS_WINDOW', status: 'OPEN', dedupeKey: `SUSPENDED_FUNDS_WINDOW:${entityWide.id}:${campaign.id}` } })).toBe(0);
    await expect(decideSuspendedFunds(db, actor, { suspensionId: entityWide.id, initiativeId: campaign.id, choice: 'REFUND' })).rejects.toMatchObject({ reason: 'ALREADY_DECIDED' });
  });

  it('suspensiones, bajas y aceptaciones de una entidad se borran a los 6 años, no antes (decisión 103)', async () => {
    const { organization } = await team();
    const { actor } = await verifiedSuperadmin(db, new Date(), 'organization.suspend');
    await suspendEntity(db, actor, { organizationId: organization.id, reason: 'KYB_DOCUMENTS', facts: 'Falta el certificado de la cuenta de la entidad.' });
    const suspension = await db.organizationSuspension.findFirstOrThrow({ where: { organizationId: organization.id, liftedAt: null } });
    const sevenYearsAgo = new Date(Date.now() - 7 * 366 * 86_400_000);
    await db.organizationSuspension.update({ where: { id: suspension.id }, data: { liftedAt: sevenYearsAgo, liftedById: actor.userId } });
    const recent = await createOrganization(db);
    organizations.push(recent.id);
    await suspendEntity(db, actor, { organizationId: recent.id, reason: 'KYB_DOCUMENTS', facts: 'Falta el certificado de la cuenta de la entidad.' });
    await expect(db.$executeRawUnsafe(`DELETE FROM ${table('OrganizationSuspension')} WHERE "organizationId" = $1`, recent.id)).rejects.toThrow(/KORUM_IMMUTABLE/);

    // Una entidad cerrada hace 7 años, con su aceptación de las condiciones.
    const closed = await createOrganization(db, { archivedAt: sevenYearsAgo });
    organizations.push(closed.id);
    const version = await db.legalDocumentVersion.findFirstOrThrow({ where: { document: 'condiciones-entidades' }, select: { document: true, locale: true, version: true } });
    await db.legalAcceptance.create({ data: { organizationId: closed.id, document: version.document, locale: version.locale, version: version.version, source: 'alta' } });

    expect(await purgeOldEntityStanding(db, new Date(), 1_000)).toBeGreaterThanOrEqual(1);
    expect(await db.organizationSuspension.count({ where: { id: suspension.id } })).toBe(0);
    expect(await db.organizationSuspension.count({ where: { organizationId: recent.id } })).toBe(1);
    expect(await purgeClosedEntityAcceptances(db, new Date(), 1_000)).toBeGreaterThanOrEqual(1);
    expect(await db.legalAcceptance.count({ where: { organizationId: closed.id } })).toBe(0);
  });
});
