import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { KorumPrismaClient } from '@/lib/prisma';
import { loadUserActor } from '@/repositories/actor';
import { getPanelOverview } from '@/repositories/panel.repository';
import { getStudioOverview } from '@/repositories/studio.repository';
import { TenantAccessError, type SessionActor } from '@/repositories/tenant-guard';
import { loadTodayTasks } from '@/services/panel/today-tasks.service';
import { ADVERTISING_MODE, TEST_HMAC_SECRET, createInitiative, createOrganization, createTestClient, createUser, uniqueId } from './test-database';

/**
 * Sprint 5.25b · «Hoy toca» (QA-PRD02): qué tareas salen en la portada del panel con datos reales, en qué orden, que una entidad sin nada dice «todo al día»,
 * que con la entidad suspendida no se ofrece lo que el servidor rechazaría y que solo se ve lo propio.
 */

let db: KorumPrismaClient;
const DAY = 86_400_000;
const NOW = new Date();
const inDays = (days: number) => new Date(NOW.getTime() + days * DAY);

interface Tenant {
  orgId: string;
  director: SessionActor;
  gatekeeper: SessionActor;
}

async function createTenant(kybStatus: 'PENDING' | 'VERIFIED', withCosigner: boolean): Promise<Tenant> {
  const organization = await createOrganization(db, { kybStatus, ...ADVERTISING_MODE });
  const actorOf = async (role: 'DIRECTOR' | 'COSIGNER' | 'GATEKEEPER') => {
    const user = await createUser(db, { twoFactorEnabled: true });
    await db.organizationMember.create({ data: { userId: user.id, organizationId: organization.id, role } });
    return loadUserActor(db, user.id);
  };
  const director = await actorOf('DIRECTOR');
  if (withCosigner) await actorOf('COSIGNER');
  return { orgId: organization.id, director, gatekeeper: await actorOf('GATEKEEPER') };
}

const kinds = async (tenant: Tenant) => (await loadTodayTasks(db, TEST_HMAC_SECRET, tenant.director, tenant.orgId, NOW)).tasks.map((task) => task.kind);

let busy: Tenant;
let calm: Tenant;

beforeAll(async () => {
  db = createTestClient();
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
  busy = await createTenant('PENDING', false);
  calm = await createTenant('VERIFIED', true);
  await createInitiative(db, busy.orgId, { title: 'Vencida', status: 'EXPIRED', closesAt: inDays(-1), expiredRefundAt: inDays(10), raisedCents: 1_000 });
  await createInitiative(db, busy.orgId, { title: 'Casi', status: 'FUNDRAISING', closesAt: inDays(3), goalCents: 100_000, raisedCents: 40_000 });
  // No salen: una con la meta conseguida y otra que cierra más tarde.
  await createInitiative(db, busy.orgId, { title: 'Llegada', status: 'FUNDRAISING', closesAt: inDays(3), goalCents: 100_000, raisedCents: 100_000 });
  await createInitiative(db, busy.orgId, { title: 'Lejana', status: 'FUNDRAISING', closesAt: inDays(20), goalCents: 100_000, raisedCents: 0 });
  await createInitiative(db, busy.orgId, { title: 'Sin foto', status: 'CLOSED', closesAt: inDays(-30), raisedCents: 100_000 });
  await createInitiative(db, busy.orgId, { title: 'Función', format: 'TICKETING', ticketSubtype: 'EVENT', status: 'FUNDRAISING', closesAt: inDays(5) });
  const initiative = await createInitiative(db, busy.orgId, { title: 'Con comercio', status: 'FUNDRAISING', closesAt: inDays(30) });
  const sponsor = await db.sponsor.create({
    data: {
      organizationId: busy.orgId, initiativeId: initiative.id, name: 'Panadería', contactPerson: 'x', phone: '1', email: 'c@x.test', sector: 's', tierLabel: 't',
      amountCents: 10_000, feeGeneratedCents: 1_500, promo: 'p', code: uniqueId('C'), expiresAt: inDays(300), mode: 'ADVERTISING', status: 'PENDING', paidAt: NOW, decisionDeadlineAt: inDays(14)
    }
  });
  await db.contribution.create({
    data: { organizationId: busy.orgId, initiativeId: initiative.id, sponsorId: sponsor.id, guestEmail: 'c@x.test', canonicalEmail: 'c@x.test', fiscalYear: 2026, amountCents: 10_000, totalChargedCents: 10_000, paymentMethod: 'CARD', status: 'COMPLETED' }
  });
  await db.idea.create({ data: { organizationId: busy.orgId, alias: 'Código #FAM-0001', authorCanonicalEmail: 'a@x.test', title: 'Un rincón de lectura', category: 'Patios y Deporte', description: 'd', expiresAt: inDays(60), phase: 'PHASE0_MOD' } });
}, 120_000);

afterAll(async () => {
  await db.$disconnect();
});

describe('«Hoy toca» (Sprint 5.25b, QA-PRD02)', () => {
  it('muestra cada tarea pendiente, plazos y dinero primero', async () => {
    expect(await kinds(busy)).toEqual(['EXPIRED_DECIDE', 'CLOSING_SOON', 'SPONSORS', 'IDEAS_REVIEW', 'GATE_PIN', 'DOCUMENTS', 'SECOND_SIGNER', 'PHOTOS']);
  });

  it('da el título, lo que falta y los días de cada una', async () => {
    const { tasks } = await loadTodayTasks(db, TEST_HMAC_SECRET, busy.director, busy.orgId, NOW);
    expect(tasks.find((task) => task.kind === 'EXPIRED_DECIDE')).toMatchObject({ title: 'Vencida' });
    expect(tasks.find((task) => task.kind === 'CLOSING_SOON')).toMatchObject({ title: 'Casi', daysLeft: 3, missingCents: 60_000 });
    expect(tasks.find((task) => task.kind === 'SPONSORS')).toMatchObject({ count: 1, daysLeft: 14 });
    expect(tasks.find((task) => task.kind === 'SECOND_SIGNER')).toMatchObject({ state: 'MISSING' });
    expect(tasks.find((task) => task.kind === 'PHOTOS')).toMatchObject({ count: 1, title: 'Sin foto' });
  });

  it('una entidad sin nada pendiente dice «todo al día»', async () => {
    expect(await loadTodayTasks(db, TEST_HMAC_SECRET, calm.director, calm.orgId, NOW)).toEqual({ tasks: [], suspended: false });
  });

  it('recoge también lo demás que Aprobaciones pone en «Te toca a ti»: un mensaje sin contestar y la factura que se debe a un comercio', async () => {
    const tenant = await createTenant('VERIFIED', true);
    const idea = await db.idea.create({ data: { organizationId: tenant.orgId, alias: 'Código #FAM-0002', authorCanonicalEmail: 'b@x.test', title: 'Más sombra', category: 'Patios y Deporte', description: 'd', expiresAt: inDays(60), phase: 'PUBLIC_VOTING' } });
    await db.ideaMessage.create({ data: { ideaId: idea.id, senderRole: 'FAMILY', senderLabel: 'Familia', body: '¿Cuándo se vota?' } });
    const initiative = await createInitiative(db, tenant.orgId, { title: 'Con factura pendiente', status: 'FUNDRAISING', closesAt: inDays(30) });
    const sponsor = await db.sponsor.create({
      data: {
        organizationId: tenant.orgId, initiativeId: initiative.id, name: 'Librería', contactPerson: 'x', phone: '1', email: 'l@x.test', sector: 's', tierLabel: 't',
        amountCents: 10_000, feeGeneratedCents: 1_500, entityVatCents: 2_100, promo: 'p', code: uniqueId('C'), expiresAt: inDays(300), mode: 'ADVERTISING', status: 'APPROVED', paidAt: NOW, admittedAt: NOW
      }
    });
    await db.contribution.create({
      data: { organizationId: tenant.orgId, initiativeId: initiative.id, sponsorId: sponsor.id, guestEmail: 'l@x.test', canonicalEmail: 'l@x.test', fiscalYear: 2026, amountCents: 10_000, totalChargedCents: 10_000, paymentMethod: 'CARD', status: 'COMPLETED' }
    });
    expect(await kinds(tenant)).toEqual(['IDEAS_ATTENTION', 'SPONSOR_INVOICES']);
  });

  it('el Estudio toma como referencia la última campaña conseguida, no una devuelta ni una en marcha', async () => {
    const tenant = await createTenant('VERIFIED', true);
    await createInitiative(db, tenant.orgId, { title: 'Conseguida', status: 'CLOSED', closesAt: inDays(-60), totalContributions: 87 });
    await createInitiative(db, tenant.orgId, { title: 'Devuelta', status: 'REFUNDED', closesAt: inDays(-10), totalContributions: 0 });
    await createInitiative(db, tenant.orgId, { title: 'En marcha', status: 'FUNDRAISING', closesAt: inDays(10), totalContributions: 3 });
    expect((await getStudioOverview(db, tenant.director, tenant.orgId)).context.lastCampaign).toEqual({ title: 'Conseguida', contributions: 87 });
    expect((await getStudioOverview(db, calm.director, calm.orgId)).context.lastCampaign).toBeNull();
  });

  it('con la entidad suspendida no ofrece decidir, moderar ni compartir lo que no está a la vista', async () => {
    const tenant = await createTenant('PENDING', true);
    await createInitiative(db, tenant.orgId, { title: 'Vencida', status: 'EXPIRED', closesAt: inDays(-1), expiredRefundAt: inDays(10) });
    await createInitiative(db, tenant.orgId, { title: 'Casi', status: 'FUNDRAISING', closesAt: inDays(3), goalCents: 100_000, raisedCents: 0 });
    const admin = await createUser(db, { isSuperadmin: true });
    await db.organizationSuspension.create({ data: { organizationId: tenant.orgId, reason: 'FRAUD', facts: 'Hechos de la prueba', hidesPublic: true, createdById: admin.id } });
    const view = await loadTodayTasks(db, TEST_HMAC_SECRET, tenant.director, tenant.orgId, NOW);
    expect(view.suspended).toBe(true);
    expect(view.tasks.map((task) => task.kind)).toEqual(['DOCUMENTS']);
  });

  it('cuenta en días de calendario: el último día para decidir sobre un comercio es «hoy» y una campaña del séptimo día ya sale', async () => {
    const tenant = await createTenant('VERIFIED', true);
    // Las 10:00 de España de un día de invierno.
    const morning = new Date('2027-01-11T09:00:00Z');
    const initiative = await createInitiative(db, tenant.orgId, { title: 'Del séptimo día', status: 'FUNDRAISING', closesAt: new Date('2027-01-18T22:59:00Z'), goalCents: 100_000, raisedCents: 0 });
    await createInitiative(db, tenant.orgId, { title: 'Del octavo día', status: 'FUNDRAISING', closesAt: new Date('2027-01-19T09:00:00Z'), goalCents: 100_000, raisedCents: 0 });
    const sponsor = await db.sponsor.create({
      data: {
        organizationId: tenant.orgId, initiativeId: initiative.id, name: 'Frutería', contactPerson: 'x', phone: '1', email: 'f@x.test', sector: 's', tierLabel: 't',
        amountCents: 10_000, feeGeneratedCents: 1_500, promo: 'p', code: uniqueId('C'), expiresAt: inDays(300), mode: 'ADVERTISING', status: 'PENDING', paidAt: NOW, decisionDeadlineAt: new Date('2027-01-11T17:00:00Z')
      }
    });
    await db.contribution.create({
      data: { organizationId: tenant.orgId, initiativeId: initiative.id, sponsorId: sponsor.id, guestEmail: 'f@x.test', canonicalEmail: 'f@x.test', fiscalYear: 2027, amountCents: 10_000, totalChargedCents: 10_000, paymentMethod: 'CARD', status: 'COMPLETED' }
    });
    const { tasks } = await loadTodayTasks(db, TEST_HMAC_SECRET, tenant.director, tenant.orgId, morning);
    expect(tasks.filter((task) => task.kind === 'CLOSING_SOON')).toEqual([expect.objectContaining({ title: 'Del séptimo día', daysLeft: 7 })]);
    expect(tasks.find((task) => task.kind === 'SPONSORS')).toMatchObject({ count: 1, daysLeft: 0 });
  });

  it('con solo una campaña suspendida no dice «todo al día»; con la entidad suspendida sigue pidiendo la factura que se debe a un comercio', async () => {
    const admin = await createUser(db, { isSuperadmin: true });
    const paused = await createTenant('VERIFIED', true);
    const held = await createInitiative(db, paused.orgId, { title: 'Parada', status: 'EXPIRED', closesAt: inDays(-1), expiredRefundAt: inDays(10) });
    await db.organizationSuspension.create({ data: { organizationId: paused.orgId, initiativeId: held.id, reason: 'FRAUD', facts: 'Hechos de la prueba', hidesPublic: true, createdById: admin.id } });
    expect(await loadTodayTasks(db, TEST_HMAC_SECRET, paused.director, paused.orgId, NOW)).toEqual({ tasks: [], suspended: true });

    const debtor = await createTenant('VERIFIED', true);
    const initiative = await createInitiative(db, debtor.orgId, { title: 'Con factura', status: 'FUNDRAISING', closesAt: inDays(30) });
    const sponsor = await db.sponsor.create({
      data: {
        organizationId: debtor.orgId, initiativeId: initiative.id, name: 'Papelería', contactPerson: 'x', phone: '1', email: 'p@x.test', sector: 's', tierLabel: 't',
        amountCents: 10_000, feeGeneratedCents: 1_500, entityVatCents: 2_100, promo: 'p', code: uniqueId('C'), expiresAt: inDays(300), mode: 'ADVERTISING', status: 'APPROVED', paidAt: NOW, admittedAt: NOW
      }
    });
    await db.contribution.create({
      data: { organizationId: debtor.orgId, initiativeId: initiative.id, sponsorId: sponsor.id, guestEmail: 'p@x.test', canonicalEmail: 'p@x.test', fiscalYear: 2026, amountCents: 10_000, totalChargedCents: 10_000, paymentMethod: 'CARD', status: 'COMPLETED' }
    });
    await db.organizationSuspension.create({ data: { organizationId: debtor.orgId, reason: 'FRAUD', facts: 'Hechos de la prueba', hidesPublic: true, createdById: admin.id } });
    expect(await kinds(debtor)).toEqual(['SPONSOR_INVOICES']);
  });

  it('el Super-Admin no tiene tareas de la entidad y quien no firma no puede leerlas', async () => {
    const admin = await loadUserActor(db, (await createUser(db, { isSuperadmin: true })).id);
    expect((await loadTodayTasks(db, TEST_HMAC_SECRET, admin, busy.orgId, NOW)).tasks).toEqual([]);
    await expect(loadTodayTasks(db, TEST_HMAC_SECRET, busy.gatekeeper, busy.orgId, NOW)).rejects.toBeInstanceOf(TenantAccessError);
    await expect(loadTodayTasks(db, TEST_HMAC_SECRET, calm.director, busy.orgId, NOW)).rejects.toBeInstanceOf(TenantAccessError);
  });

  it('el menú solo ofrece «Campañas vencidas» y «Fondo de actividades» cuando tienen algo', async () => {
    expect((await getPanelOverview(db, busy.director, busy.orgId)).menu).toEqual({ expired: true, fund: false });
    expect((await getPanelOverview(db, calm.director, calm.orgId)).menu).toEqual({ expired: false, fund: false });

    const funded = await createTenant('VERIFIED', true);
    const initiative = await createInitiative(db, funded.orgId, { title: 'Con bolsa vencida', status: 'CLOSED', closesAt: inDays(-30) });
    const sponsor = await db.sponsor.create({
      data: {
        organizationId: funded.orgId, initiativeId: initiative.id, name: 'Librería', contactPerson: 'x', phone: '1', email: 'l@x.test', sector: 's', tierLabel: 't',
        amountCents: 10_000, feeGeneratedCents: 1_500, promo: 'p', code: uniqueId('C'), expiresAt: inDays(300), mode: 'ADVERTISING', status: 'APPROVED', paidAt: NOW, admittedAt: NOW
      }
    });
    const contribution = await db.contribution.create({
      data: { organizationId: funded.orgId, initiativeId: initiative.id, sponsorId: sponsor.id, guestEmail: 'l@x.test', canonicalEmail: 'l@x.test', fiscalYear: 2026, amountCents: 10_000, totalChargedCents: 10_000, paymentMethod: 'CARD', status: 'COMPLETED' }
    });
    await db.activityFundDeposit.create({ data: { organizationId: funded.orgId, sponsorId: sponsor.id, contributionId: contribution.id, amountCents: 10_000 } });
    expect((await getPanelOverview(db, funded.director, funded.orgId)).menu).toEqual({ expired: false, fund: true });
  });
});
