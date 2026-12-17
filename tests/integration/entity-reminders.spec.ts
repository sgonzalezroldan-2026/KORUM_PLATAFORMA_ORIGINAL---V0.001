import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { reminderOptOutPath, signReminderLink } from '@/core/entity/reminder-link';
import { renewOrganizationQuotas } from '@/core/finance/quota-reservation';
import { SIGNER_ROLES } from '@/core/security/double-check-evaluation';
import type { KorumPrismaClient } from '@/lib/prisma';
import { loadUserActor } from '@/repositories/actor';
import { authorizeTenant, type SessionActor } from '@/repositories/tenant-guard';
import { loadEntityRemindersEnabled, loadReminderOptOutView, optOutFromReminderLink, setEntityReminders } from '@/services/account/entity-reminder-preference.service';
import { loadDailySummary, queueDailySummary } from '@/services/admin/daily-summary';
import { runEntityReminders } from '@/services/notifications/entity-reminders';
import { refreshReminder } from '@/services/notifications/reminder-refresh';
import { loadTodayTasks } from '@/services/panel/today-tasks.service';
import { TEST_HMAC_SECRET, createInitiative, createOrganization, createTestClient, createUser, uniqueId } from './test-database';

/**
 * Sprint 5.25d · QA-PRD04: los recordatorios a quienes firman (como mucho uno por semana y entidad, cada uno una vez, ninguno a quien no puede publicar ni a
 * quien se dio de baja), el aviso de curso nuevo, el resumen diario al Super-Admin y las dos tareas nuevas de «Hoy toca» (N158). La base se comparte: solo se
 * afirma sobre las entidades de este archivo y al acabar se retiran sus mensajes pendientes.
 */

const DAY = 86_400_000;
const addressOf = (userId: string) => `${userId}@pruebas.example`;
const NOW = new Date();
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY);
const inDays = (days: number) => new Date(NOW.getTime() + days * DAY);

let db: KorumPrismaClient;
const created: string[] = [];

interface Tenant {
  orgId: string;
  signerIds: string[];
  director: SessionActor;
}

async function tenant(overrides: Parameters<typeof createOrganization>[1] = {}): Promise<Tenant> {
  const organization = await createOrganization(db, overrides);
  created.push(organization.id);
  const signerIds: string[] = [];
  for (const role of ['DIRECTOR', 'COSIGNER'] as const) {
    const user = await createUser(db, { twoFactorEnabled: true });
    await db.organizationMember.create({ data: { userId: user.id, organizationId: organization.id, role } });
    signerIds.push(user.id);
  }
  return { orgId: organization.id, signerIds, director: await loadUserActor(db, signerIds[0]!) };
}

const messagesOf = (organizationId: string, templateKey?: string) =>
  db.outboxMessage.findMany({ where: { organizationId, ...(templateKey ? { templateKey } : { templateKey: { in: ['entity.campaignPace', 'entity.noCampaign'] } }) }, orderBy: { id: 'asc' }, select: { templateKey: true, userId: true, payloadJson: true, status: true } });

beforeAll(async () => {
  db = createTestClient();
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
});

afterAll(async () => {
  await db.outboxMessage.deleteMany({ where: { status: 'PENDING', templateKey: { in: ['entity.campaignPace', 'entity.noCampaign', 'admin.dailySummary', 'exemption.granted'] } } });
  await db.$disconnect();
});

describe('recordatorios de campaña (R-26)', () => {
  it('a mitad de plazo y por debajo del 40 %: uno por firmante; no se repite ni llega otro antes de una semana', async () => {
    const t = await tenant();
    await createInitiative(db, t.orgId, { title: 'Floja', status: 'FUNDRAISING', quotaReservedAt: daysAgo(20), closesAt: inDays(15), goalCents: 100_000, raisedCents: 10_000 });
    // Ni una que va bien ni una que ya llegó.
    await createInitiative(db, t.orgId, { title: 'Va bien', status: 'FUNDRAISING', quotaReservedAt: daysAgo(20), closesAt: inDays(25), goalCents: 100_000, raisedCents: 60_000 });
    await runEntityReminders(db, NOW);
    const sent = await messagesOf(t.orgId);
    expect(sent.map((m) => m.userId).sort()).toEqual([...t.signerIds].sort());
    expect(sent[0]!.payloadJson).toMatchObject({ campaigns: [{ title: 'Floja', stage: 'CAMPAIGN_MIDPOINT' }] });
    await runEntityReminders(db, NOW);
    await runEntityReminders(db, inDays(3));
    expect(await messagesOf(t.orgId)).toHaveLength(2);
    // A los 9 días la de mitad de plazo ya está dicha; la que cierra en 6 recibe el de su última semana.
    await runEntityReminders(db, inDays(9));
    const after = await messagesOf(t.orgId);
    expect(after).toHaveLength(4);
    expect(after.at(-1)!.payloadJson).toMatchObject({ campaigns: [{ title: 'Floja', stage: 'CAMPAIGN_CLOSING' }] });
  });

  it('dos campañas flojas van en un solo email, primero la que antes se cierra', async () => {
    const t = await tenant();
    await createInitiative(db, t.orgId, { title: 'Cierra tarde', status: 'FUNDRAISING', quotaReservedAt: daysAgo(30), closesAt: inDays(6), goalCents: 100_000, raisedCents: 0 });
    await createInitiative(db, t.orgId, { title: 'Cierra antes', status: 'FUNDRAISING', quotaReservedAt: daysAgo(30), closesAt: inDays(2), goalCents: 100_000, raisedCents: 0 });
    await runEntityReminders(db, NOW);
    const sent = await messagesOf(t.orgId);
    expect(sent).toHaveLength(2);
    expect((sent[0]!.payloadJson as { campaigns: { title: string }[] }).campaigns.map((c) => c.title)).toEqual(['Cierra antes', 'Cierra tarde']);
    // Las dos quedan apuntadas: ninguna vuelve a salir.
    expect(await db.entityReminder.count({ where: { organizationId: t.orgId } })).toBe(2);
  });

  it('no escribe a una entidad suspendida, que se va o con una deuda vencida; ni a quien se dio de baja', async () => {
    const admin = await createUser(db, { isSuperadmin: true });
    const weak = { status: 'FUNDRAISING' as const, quotaReservedAt: daysAgo(20), closesAt: inDays(5), goalCents: 100_000, raisedCents: 0 };
    const suspended = await tenant();
    await createInitiative(db, suspended.orgId, weak);
    await db.organizationSuspension.create({ data: { organizationId: suspended.orgId, reason: 'FRAUD', facts: 'Hechos de la prueba', hidesPublic: true, createdById: admin.id } });
    const leaving = await tenant();
    await createInitiative(db, leaving.orgId, weak);
    await db.organizationExit.create({ data: { organizationId: leaving.orgId, origin: 'ENTITY', status: 'WINDING_DOWN', requestedById: leaving.signerIds[0]! } });
    const optedOut = await tenant();
    await createInitiative(db, optedOut.orgId, weak);
    expect(await setEntityReminders(db, optedOut.signerIds[0]!, false)).toBe(true);
    await runEntityReminders(db, NOW);
    expect(await messagesOf(suspended.orgId)).toEqual([]);
    expect(await messagesOf(leaving.orgId)).toEqual([]);
    expect((await messagesOf(optedOut.orgId)).map((m) => m.userId)).toEqual([optedOut.signerIds[1]]);
  });

  it('a un correo sin confirmar no se le escribe ni se apunta nada: un alta puede llevar el de otra persona', async () => {
    const t = await tenant();
    await db.user.updateMany({ where: { id: { in: t.signerIds } }, data: { emailVerified: false } });
    await createInitiative(db, t.orgId, { title: 'Sin confirmar', status: 'FUNDRAISING', quotaReservedAt: daysAgo(30), closesAt: inDays(5), goalCents: 100_000, raisedCents: 0 });
    const signup = await tenant({ createdAt: daysAgo(8) });
    await db.user.updateMany({ where: { id: { in: signup.signerIds } }, data: { emailVerified: false } });
    await runEntityReminders(db, NOW);
    for (const orgId of [t.orgId, signup.orgId]) {
      expect(await messagesOf(orgId)).toEqual([]);
      expect(await db.entityReminder.count({ where: { organizationId: orgId } })).toBe(0);
    }
    // Al confirmarlo dentro del plazo, sí le llega.
    await db.user.updateMany({ where: { id: { in: signup.signerIds } }, data: { emailVerified: true } });
    await runEntityReminders(db, NOW);
    expect(await messagesOf(signup.orgId, 'entity.noCampaign')).toHaveLength(2);
  });

  it('con la entidad suspendida, quien firma sigue pudiendo apagarlos desde Ajustes', async () => {
    const admin = await createUser(db, { isSuperadmin: true });
    const t = await tenant();
    await db.organizationSuspension.create({ data: { organizationId: t.orgId, reason: 'FRAUD', facts: 'Hechos de la prueba', hidesPublic: true, createdById: admin.id } });
    await expect(authorizeTenant(db, t.director, t.orgId, { roles: SIGNER_ROLES, action: 'panel.reminders', targetType: 'Organization', targetId: t.orgId })).resolves.toMatchObject({ allowed: true });
    expect(await db.auditLog.count({ where: { organizationId: t.orgId, action: 'tenant.access_denied' } })).toBe(0);
  });

  it('si toda la gente firmante se dio de baja no se apunta nada', async () => {
    const t = await tenant();
    await createInitiative(db, t.orgId, { status: 'FUNDRAISING', quotaReservedAt: daysAgo(20), closesAt: inDays(5), goalCents: 100_000, raisedCents: 0 });
    for (const id of t.signerIds) await setEntityReminders(db, id, false);
    await runEntityReminders(db, NOW);
    expect(await db.entityReminder.count({ where: { organizationId: t.orgId } })).toBe(0);
  });
});

describe('lo que cambia entre encolar y enviar', () => {
  const weak = { status: 'FUNDRAISING' as const, quotaReservedAt: daysAgo(20), closesAt: inDays(5), goalCents: 100_000, raisedCents: 0 };

  it('una baja posterior lo cancela; una campaña que ya llegó sale del email sin arrastrar a las demás; sin ninguna, no sale', async () => {
    const t = await tenant();
    const first = await createInitiative(db, t.orgId, { ...weak, title: 'Primera', closesAt: inDays(2) });
    const second = await createInitiative(db, t.orgId, { ...weak, title: 'Segunda' });
    await runEntityReminders(db, NOW);
    const [message] = await messagesOf(t.orgId);
    const row = { templateKey: 'entity.campaignPace', userId: t.signerIds[0]!, organizationId: t.orgId, toAddress: addressOf(t.signerIds[0]!) };
    // Si entre encolar y enviar cambió de correo, a la dirección antigua ya no sale.
    expect(await refreshReminder(db, { ...row, toAddress: 'antigua@pruebas.example' }, message!.payloadJson, NOW)).toBeNull();
    expect(await refreshReminder(db, row, message!.payloadJson, NOW)).toMatchObject({ initiativeId: first.id, campaigns: [{ title: 'Primera' }, { title: 'Segunda' }] });
    await db.initiative.update({ where: { id: first.id }, data: { raisedCents: 100_000 } });
    expect(await refreshReminder(db, row, message!.payloadJson, NOW)).toMatchObject({ initiativeId: second.id, campaigns: [{ title: 'Segunda' }] });
    await setEntityReminders(db, t.signerIds[0]!, false);
    expect(await refreshReminder(db, row, message!.payloadJson, NOW)).toBeNull();
    await db.initiative.update({ where: { id: second.id }, data: { raisedCents: 100_000 } });
    expect(await refreshReminder(db, { ...row, userId: t.signerIds[1]!, toAddress: addressOf(t.signerIds[1]!) }, message!.payloadJson, NOW)).toBeNull();
  });

  it('el aviso de curso sale igual tras la baja, pero sin la invitación', async () => {
    const t = await tenant();
    const row = { templateKey: 'exemption.granted', userId: t.signerIds[0]!, organizationId: t.orgId, toAddress: addressOf(t.signerIds[0]!) };
    const payload = { parts: [], courseStart: true };
    expect(await refreshReminder(db, row, payload, NOW)).toEqual(payload);
    await setEntityReminders(db, t.signerIds[0]!, false);
    expect(await refreshReminder(db, row, payload, NOW)).toEqual({ parts: [], courseStart: false });
    const unverified = { ...row, userId: t.signerIds[1]!, toAddress: addressOf(t.signerIds[1]!) };
    await db.user.update({ where: { id: unverified.userId }, data: { emailVerified: false } });
    expect(await refreshReminder(db, unverified, payload, NOW)).toEqual({ parts: [], courseStart: false });
  });
});

describe('sin primera campaña (R-26)', () => {
  it('a la semana y a las tres semanas, con su texto para colegios con ánimo de lucro; nunca si ya publicó', async () => {
    const fresh = await tenant({ createdAt: daysAgo(8), kybStatus: 'VERIFIED' });
    const school = await tenant({ createdAt: daysAgo(22), legalForm: 'SCHOOL_OWNER', kybStatus: 'PENDING' });
    const published = await tenant({ createdAt: daysAgo(8) });
    await createInitiative(db, published.orgId, { status: 'FUNDRAISING', quotaReservedAt: daysAgo(3), closesAt: inDays(40), goalCents: 100_000, raisedCents: 90_000 });
    const drafting = await tenant({ createdAt: daysAgo(8) });
    await createInitiative(db, drafting.orgId, { status: 'BUDGETING', closesAt: inDays(40) });
    const old = await tenant({ createdAt: daysAgo(100) });
    await runEntityReminders(db, NOW);
    expect((await messagesOf(fresh.orgId))[0]!.payloadJson).toEqual({ stage: 'NO_CAMPAIGN_FIRST', forProfitSchool: false, documentsPending: false });
    expect((await messagesOf(school.orgId))[0]!.payloadJson).toEqual({ stage: 'NO_CAMPAIGN_SECOND', forProfitSchool: true, documentsPending: true });
    expect(await messagesOf(published.orgId)).toEqual([]);
    expect((await messagesOf(drafting.orgId)).length).toBeGreaterThan(0);
    expect(await messagesOf(old.orgId)).toEqual([]);
  });
});

describe('curso nuevo (decisión del promotor, 2026-12-16)', () => {
  it('el email de renovación trae el aviso de curso solo a quien no se dio de baja, y cuenta para el tope semanal', async () => {
    const t = await tenant({ quotaPeriod: '2025-2026', exemptLimitCents: 100_000, exemptRemainingCents: 0, createdAt: new Date('2025-01-10T10:00:00Z') });
    await setEntityReminders(db, t.signerIds[1]!, false);
    const renewal = new Date('2026-09-01T04:30:00Z');
    await renewOrganizationQuotas(db, t.orgId, '2026-2027', renewal, { courseStart: true });
    const sent = await messagesOf(t.orgId, 'exemption.granted');
    const flagOf = (userId: string) => (sent.find((m) => m.userId === userId)!.payloadJson as { courseStart?: boolean }).courseStart ?? false;
    expect(flagOf(t.signerIds[0]!)).toBe(true);
    expect(flagOf(t.signerIds[1]!)).toBe(false);
    expect(await db.entityReminder.findFirst({ where: { organizationId: t.orgId } })).toMatchObject({ kind: 'COURSE_START' });
  });

  it('a un correo sin confirmar le llega el aviso de los cupos, sin la invitación', async () => {
    const t = await tenant({ quotaPeriod: '2025-2026', exemptLimitCents: 100_000, exemptRemainingCents: 0, createdAt: new Date('2025-01-10T10:00:00Z') });
    await db.user.update({ where: { id: t.signerIds[1]! }, data: { emailVerified: false } });
    await renewOrganizationQuotas(db, t.orgId, '2026-2027', new Date('2026-09-01T04:30:00Z'), { courseStart: true });
    const sent = await messagesOf(t.orgId, 'exemption.granted');
    expect(sent).toHaveLength(2);
    expect((sent.find((m) => m.userId === t.signerIds[1])!.payloadJson as { courseStart?: boolean }).courseStart ?? false).toBe(false);
  });

  it('sin invitación si ya hubo un recordatorio esa semana o es un colegio con ánimo de lucro', async () => {
    const renewal = new Date('2026-09-01T04:30:00Z');
    const stale = { quotaPeriod: '2025-2026', exemptLimitCents: 100_000, exemptRemainingCents: 0, createdAt: new Date('2025-01-10T10:00:00Z') };
    const recent = await tenant(stale);
    await db.entityReminder.create({ data: { organizationId: recent.orgId, kind: 'CAMPAIGN_CLOSING', dedupeKey: uniqueId('clave'), sentAt: new Date('2026-08-28T05:00:00Z') } });
    const school = await tenant({ ...stale, legalForm: 'SCHOOL_OWNER' });
    for (const t of [recent, school]) {
      await renewOrganizationQuotas(db, t.orgId, '2026-2027', renewal, { courseStart: true });
      const sent = await messagesOf(t.orgId, 'exemption.granted');
      expect(sent).toHaveLength(2);
      expect(sent.some((m) => (m.payloadJson as { courseStart?: boolean }).courseStart)).toBe(false);
      expect(await db.entityReminder.count({ where: { organizationId: t.orgId, kind: 'COURSE_START' } })).toBe(0);
    }
  });
});

describe('baja de los recordatorios (LSSI art. 21.2)', () => {
  const SECRET = 'clave-de-prueba-de-enlaces-de-los-recordatorios';

  it('el enlace del email da de baja una sola vez, con auditoría; los ajustes la deshacen', async () => {
    const user = await createUser(db);
    const token = new URL(reminderOptOutPath(SECRET, user.id), 'https://k.example').searchParams.get('t')!;
    expect(await loadReminderOptOutView(db, SECRET, token)).toBe('OPEN');
    expect(await optOutFromReminderLink(db, SECRET, token)).toBe(true);
    expect(await optOutFromReminderLink(db, SECRET, token)).toBe(true);
    expect(await loadReminderOptOutView(db, SECRET, token)).toBe('DONE');
    expect(await loadEntityRemindersEnabled(db, user.id)).toBe(false);
    expect(await db.auditLog.count({ where: { actorUserId: user.id, action: 'account.reminders_off' } })).toBe(1);
    expect(await setEntityReminders(db, user.id, true)).toBe(true);
    expect(await loadEntityRemindersEnabled(db, user.id)).toBe(true);
  });

  it('un enlace de otra clave, retocado o de una cuenta suprimida no vale', async () => {
    const user = await createUser(db);
    expect(await optOutFromReminderLink(db, SECRET, signReminderLink('otra-clave-distinta-de-los-enlaces-de-baja', user.id))).toBe(false);
    expect(await optOutFromReminderLink(db, SECRET, `${signReminderLink(SECRET, user.id)}x`)).toBe(false);
    await db.user.update({ where: { id: user.id }, data: { gdprAnonymizedAt: NOW } });
    expect(await loadReminderOptOutView(db, SECRET, signReminderLink(SECRET, user.id))).toBe('INVALID');
  });
});

describe('resumen diario al Super-Admin (R-31)', () => {
  it('uno por persona y día, solo con recuentos, y cuenta los documentos que esperan más de 48 h', async () => {
    const admin = await createUser(db, { isSuperadmin: true });
    const before = await loadDailySummary(db, NOW);
    const late = await tenant({ kybStatus: 'SUBMITTED', kybSubmittedAt: daysAgo(3) });
    await tenant({ kybStatus: 'SUBMITTED', kybSubmittedAt: daysAgo(1) });
    const summary = await loadDailySummary(db, NOW);
    expect(summary.documentsLate).toBe(before.documentsLate + 1);
    await queueDailySummary(db, NOW);
    await queueDailySummary(db, NOW);
    const own = await db.outboxMessage.findMany({ where: { userId: admin.id, templateKey: 'admin.dailySummary' } });
    expect(own).toHaveLength(1);
    expect(Object.keys(own[0]!.payloadJson as object).sort()).toEqual(['boost', 'criticalAlerts', 'day', 'documentsLate', 'exemptReviews', 'exemptReviewsDueSoon', 'negative', 'pricingCritical', 'splitsToResolve', 'supportWaiting']);
    expect(late.orgId).toBeTruthy();
  });
});

describe('«Hoy toca»: contracargo que pide información y campaña al 0 % rechazada (N158)', () => {
  it('salen con su plazo y desaparecen al contestar o al volver a enviar', async () => {
    const t = await tenant();
    const initiative = await createInitiative(db, t.orgId, { title: 'Con contracargo', status: 'CLOSED', closesAt: daysAgo(10), raisedCents: 2_500 });
    const contribution = await db.contribution.create({
      data: { organizationId: t.orgId, initiativeId: initiative.id, guestEmail: 'd@x.test', canonicalEmail: 'd@x.test', fiscalYear: 2026, amountCents: 2_500, totalChargedCents: 2_500, paymentMethod: 'CARD', status: 'CHARGEBACK' }
    });
    const chargeback = await db.chargebackCase.create({ data: { contributionId: contribution.id, organizationId: t.orgId, initiativeId: initiative.id, kind: 'SETTLED', chargedCents: 2_500, amountCents: 2_500, claimableCents: 2_500, chargedAt: daysAgo(1), openedAt: daysAgo(1), entityAskedAt: daysAgo(1) } });

    const admin = await createUser(db, { isSuperadmin: true });
    const rejected = await createInitiative(db, t.orgId, { title: 'Colonias', status: 'BUDGETING', closesAt: inDays(40) });
    await db.exemptCampaignReview.create({
      data: {
        initiativeId: rejected.id, organizationId: t.orgId, status: 'REJECTED', submittedAt: daysAgo(3), submittedById: t.signerIds[0]!, deadlineAt: inDays(2), commitmentAcceptedAt: daysAgo(3), commitmentVersion: '1', fingerprint: uniqueId('huella'), title: 'Colonias', description: 'd', category: 'Colonias', goalCents: 100_000, purposeType: 'TRIP_OR_CAMP', payeeName: 'Casa de colonias',
        decidedAt: daysAgo(1), decidedById: admin.id, rejectReason: 'UNCLEAR_PURPOSE', decisionNote: 'Falta saber a quién se paga.'
      }
    });

    const load = async () => (await loadTodayTasks(db, TEST_HMAC_SECRET, t.director, t.orgId, NOW)).tasks;
    const tasks = await load();
    expect(tasks.find((task) => task.kind === 'CHARGEBACK_INFO')).toMatchObject({ targetId: chargeback.id, title: 'Con contracargo', daysLeft: 4 });
    expect(tasks.find((task) => task.kind === 'EXEMPT_REJECTED')).toMatchObject({ initiativeId: rejected.id, title: 'Colonias' });

    // Contestar citando la referencia quita el aviso del contracargo; otra referencia no vale.
    await db.supportTicket.create({ data: { ticketCode: uniqueId('TK'), organizationId: t.orgId, originLabel: 'Panel', fromOrganization: true, target: 'SUPERADMIN', subject: `CB-${chargeback.id}9`, message: 'Otra cosa' } });
    expect((await load()).some((task) => task.kind === 'CHARGEBACK_INFO')).toBe(true);
    await db.supportTicket.create({ data: { ticketCode: uniqueId('TK'), organizationId: t.orgId, originLabel: 'Panel', fromOrganization: true, target: 'SUPERADMIN', subject: 'Contracargo', message: `Adjunto lo de CB-${chargeback.id}.` } });
    expect((await load()).some((task) => task.kind === 'CHARGEBACK_INFO')).toBe(false);

    // Vuelta a enviar: la última revisión ya no está rechazada.
    await db.exemptCampaignReview.create({
      data: { initiativeId: rejected.id, organizationId: t.orgId, status: 'PENDING', submittedById: t.signerIds[0]!, deadlineAt: inDays(5), commitmentAcceptedAt: NOW, commitmentVersion: '1', fingerprint: uniqueId('huella'), title: 'Colonias', description: 'd2', category: 'Colonias', goalCents: 100_000, purposeType: 'TRIP_OR_CAMP', payeeName: 'Casa de colonias' }
    });
    expect((await load()).some((task) => task.kind === 'EXEMPT_REJECTED')).toBe(false);
  });
});
