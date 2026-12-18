import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { feedbackIsDue } from '@/core/measure/campaign-feedback-rules';
import type { KorumPrismaClient } from '@/lib/prisma';
import { loadUserActor } from '@/repositories/actor';
import { getConsoleMetrics } from '@/repositories/console-metrics.repository';
import { ResourceNotFoundError, TenantAccessError } from '@/repositories/tenant-guard';
import { loadEntityMetrics } from '@/services/admin/entity-metrics.service';
import { loadFamilyMetrics } from '@/services/admin/family-metrics.service';
import { madridDay, madridMonth, recordFunnelEvent } from '@/services/measure/funnel-counter.service';
import { answerMotiveSurvey } from '@/services/measure/motive-survey.service';
import { answerCampaignFeedback, loadPendingFeedback } from '@/services/panel/campaign-feedback.service';
import { createInitiative, createOrganization, createTestClient, createUser, signerOf, uniqueId, verifiedSuperadmin } from './test-database';

/**
 * Sprint 5.26 · QA-MET01: la medición del negocio. Los contadores del recorrido sin datos de nadie, las dos preguntas de una sola respuesta (que se contestan una vez y
 * que no unen la respuesta a la persona) y la pantalla de la consola, que solo abre el Super-Admin. La base se comparte: solo se afirma sobre lo creado en este archivo.
 */

const DAY = 86_400_000;
const NOW = new Date();
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY);
const inDays = (days: number) => new Date(NOW.getTime() + days * DAY);

let db: KorumPrismaClient;
const orgIds: string[] = [];

async function entity(overrides: Parameters<typeof createOrganization>[1] = {}) {
  const organization = await createOrganization(db, overrides);
  orgIds.push(organization.id);
  return organization;
}

async function paidDonation(organizationId: string, initiativeId: number, order: string, overrides: Record<string, unknown> = {}) {
  return db.contribution.create({
    data: { organizationId, initiativeId, guestEmail: 'p@x.test', canonicalEmail: 'p@x.test', fiscalYear: 2026, type: 'DONATION', amountCents: 2_500, totalChargedCents: 2_500, paymentMethod: 'CARD', status: 'COMPLETED', paycometOrder: order, ...overrides }
  });
}

const counter = async (initiativeId: number, event: 'INITIATIVE_VIEW' | 'CHECKOUT_OPEN' | 'PAY_CLICK' | 'SHARE_CLICK', bucket = 0) =>
  (await db.funnelCounter.findUnique({ where: { day_initiativeId_event_bucket: { day: madridDay(NOW), initiativeId, event, bucket } } }))?.count ?? 0;
/** El total del mes de toda la plataforma: las pruebas comparan lo de antes con lo de después, porque la base se comparte. */
const motiveCount = async (motive: 'INITIATIVE' | 'CLOSE_TO_ME' | 'ASKED') =>
  (await db.motiveCounter.findUnique({ where: { month_motive: { month: madridMonth(NOW), motive } } }))?.count ?? 0;
const motiveTotal = async () => (await db.motiveCounter.aggregate({ _sum: { count: true } }))._sum.count ?? 0;

beforeAll(async () => {
  db = createTestClient();
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
});

afterAll(async () => {
  await db.$disconnect();
});

describe('contadores del recorrido (decisión 263)', () => {
  it('suma uno por aviso al total del día de la iniciativa, y la entidad sale de la iniciativa', async () => {
    const org = await entity();
    const initiative = await createInitiative(db, org.id, { status: 'FUNDRAISING' });
    for (let i = 0; i < 3; i += 1) expect(await recordFunnelEvent(db, { initiativeId: initiative.id, event: 'INITIATIVE_VIEW', bucket: 0, now: NOW })).toBe('COUNTED');
    await recordFunnelEvent(db, { initiativeId: initiative.id, event: 'PAY_CLICK', bucket: 3, now: NOW });
    await recordFunnelEvent(db, { initiativeId: initiative.id, event: 'PAY_CLICK', bucket: 6, now: NOW });
    expect(await counter(initiative.id, 'INITIATIVE_VIEW')).toBe(3);
    expect(await counter(initiative.id, 'PAY_CLICK', 3)).toBe(1);
    expect(await counter(initiative.id, 'PAY_CLICK', 6)).toBe(1);
    const rows = await db.funnelCounter.findMany({ where: { initiativeId: initiative.id } });
    expect(rows.every((row) => row.organizationId === org.id)).toBe(true);
    // Solo totales: la tabla no tiene ninguna columna con datos de nadie.
    expect(Object.keys(rows[0]!).sort()).toEqual(['bucket', 'count', 'day', 'event', 'id', 'initiativeId', 'organizationId']);
  });

  it('no cuenta borradores, iniciativas que no existen ni entidades archivadas, y no dice cuál de ellas era', async () => {
    const org = await entity();
    const draft = await createInitiative(db, org.id, { status: 'BUDGETING' });
    expect(await recordFunnelEvent(db, { initiativeId: draft.id, event: 'INITIATIVE_VIEW', bucket: 0, now: NOW })).toBe('IGNORED');
    expect(await recordFunnelEvent(db, { initiativeId: 999_999_999, event: 'INITIATIVE_VIEW', bucket: 0, now: NOW })).toBe('IGNORED');
    const archived = await entity({ archivedAt: NOW });
    const old = await createInitiative(db, archived.id, { status: 'FUNDRAISING' });
    expect(await recordFunnelEvent(db, { initiativeId: old.id, event: 'INITIATIVE_VIEW', bucket: 0, now: NOW })).toBe('IGNORED');
    expect(await db.funnelCounter.count({ where: { initiativeId: { in: [draft.id, old.id] } } })).toBe(0);
  });

  it('la base de datos rechaza un tramo de tiempo donde no corresponde y un contador negativo', async () => {
    const org = await entity();
    const initiative = await createInitiative(db, org.id, { status: 'FUNDRAISING' });
    const base = { day: madridDay(NOW), initiativeId: initiative.id, organizationId: org.id };
    await expect(db.funnelCounter.create({ data: { ...base, event: 'INITIATIVE_VIEW', bucket: 2, count: 1 } })).rejects.toThrow();
    await expect(db.funnelCounter.create({ data: { ...base, event: 'PAY_CLICK', bucket: 0, count: 1 } })).rejects.toThrow();
    await expect(db.funnelCounter.create({ data: { ...base, event: 'PAY_CLICK', bucket: 7, count: 1 } })).rejects.toThrow();
    await expect(db.funnelCounter.create({ data: { ...base, event: 'SHARE_CLICK', bucket: 0, count: -1 } })).rejects.toThrow();
  });
});

describe('«¿Qué te ha animado a aportar?» (decisión 264)', () => {
  it('suma un total sin unir la respuesta al pago y solo se contesta una vez', async () => {
    const org = await entity();
    const initiative = await createInitiative(db, org.id, { status: 'FUNDRAISING' });
    const order = uniqueId('KR');
    const donation = await paidDonation(org.id, initiative.id, order);
    const input = { orgSlug: org.slug, initiativeId: initiative.id, order, signature: 'firma-ya-comprobada', answer: 'CLOSE_TO_ME' as const };
    const closeBefore = await motiveCount('CLOSE_TO_ME');
    const initiativeBefore = await motiveCount('INITIATIVE');
    expect(await answerMotiveSurvey(db, input, false, NOW)).toBe('NOT_FOUND');
    expect(await answerMotiveSurvey(db, input, true, NOW)).toBe('ANSWERED');
    expect(await answerMotiveSurvey(db, { ...input, answer: 'INITIATIVE' }, true, NOW)).toBe('ALREADY_ANSWERED');
    expect((await motiveCount('CLOSE_TO_ME')) - closeBefore).toBe(1);
    expect((await motiveCount('INITIATIVE')) - initiativeBefore).toBe(0);
    const stored = await db.contribution.findUniqueOrThrow({ where: { id: donation.id } });
    expect(stored.motiveAsked).toBe(true);
    // El pago solo guarda que ya se preguntó, sin hora ni respuesta; el total no lleva ni iniciativa, ni entidad ni día (auditoría de seguridad del 5.26).
    expect(JSON.stringify(stored)).not.toContain('CLOSE_TO_ME');
    expect(Object.keys(stored)).not.toContain('motiveAnsweredAt');
    expect(Object.keys((await db.motiveCounter.findFirstOrThrow()))).toEqual(['id', 'month', 'motive', 'count']);
  });

  it('un pago de hace más de un día ya no contesta (quien reabre el enlace del recibo no cuenta)', async () => {
    const org = await entity();
    const initiative = await createInitiative(db, org.id, { status: 'FUNDRAISING' });
    const order = uniqueId('KR');
    await paidDonation(org.id, initiative.id, order, { createdAt: new Date(NOW.getTime() - 2 * DAY) });
    const before = await motiveTotal();
    const input = { orgSlug: org.slug, initiativeId: initiative.id, order, signature: 'x', answer: 'ASKED' as const };
    expect(await answerMotiveSurvey(db, input, true, NOW)).toBe('NOT_FOUND');
    expect(await motiveTotal()).toBe(before);
  });

  it('dos envíos a la vez del mismo pago suman una sola vez', async () => {
    const org = await entity();
    const initiative = await createInitiative(db, org.id, { status: 'FUNDRAISING' });
    const order = uniqueId('KR');
    await paidDonation(org.id, initiative.id, order);
    const input = { orgSlug: org.slug, initiativeId: initiative.id, order, signature: 'x', answer: 'ASKED' as const };
    const before = await motiveTotal();
    const results = await Promise.all(Array.from({ length: 6 }, () => answerMotiveSurvey(db, input, true, NOW)));
    expect(results.filter((result) => result === 'ANSWERED')).toHaveLength(1);
    expect((await motiveTotal()) - before).toBe(1);
  });

  it('«Ahora no» cierra la pregunta sin sumar nada y no contesta un pago ajeno, pendiente ni de entradas', async () => {
    const org = await entity();
    const other = await entity();
    const initiative = await createInitiative(db, org.id, { status: 'FUNDRAISING' });
    const order = uniqueId('KR');
    await paidDonation(org.id, initiative.id, order);
    const skip = { orgSlug: org.slug, initiativeId: initiative.id, order, signature: 'x', answer: 'SKIP' as const };
    const before = await motiveTotal();
    expect(await answerMotiveSurvey(db, skip, true, NOW)).toBe('ANSWERED');
    expect(await motiveTotal()).toBe(before);
    expect(await answerMotiveSurvey(db, { ...skip, answer: 'INITIATIVE' }, true, NOW)).toBe('ALREADY_ANSWERED');

    const pendingOrder = uniqueId('KR');
    await paidDonation(org.id, initiative.id, pendingOrder, { status: 'PENDING' });
    expect(await answerMotiveSurvey(db, { ...skip, order: pendingOrder, answer: 'INITIATIVE' }, true, NOW)).toBe('NOT_FOUND');
    const ticketOrder = uniqueId('KR');
    await paidDonation(org.id, initiative.id, ticketOrder, { type: 'TICKET' });
    expect(await answerMotiveSurvey(db, { ...skip, order: ticketOrder, answer: 'INITIATIVE' }, true, NOW)).toBe('NOT_FOUND');
    // El enlace de una entidad no contesta el pago de otra.
    const freshOrder = uniqueId('KR');
    await paidDonation(org.id, initiative.id, freshOrder);
    expect(await answerMotiveSurvey(db, { ...skip, orgSlug: other.slug, order: freshOrder, answer: 'INITIATIVE' }, true, NOW)).toBe('NOT_FOUND');
  });
});

describe('«¿Cómo ha ido?» a la entidad (decisión 265)', () => {
  it('no pregunta por un evento, y cuenta desde que la campaña dejó de recaudar, no desde su meta', async () => {
    const org = await entity();
    // Un evento que llegó a su fecha también pasa a «conseguida», pero no es una campaña con meta.
    await createInitiative(db, org.id, { status: 'GOAL_REACHED', format: 'TICKETING', ticketSubtype: 'EVENT', goalCents: 50_000, ticketMax: 100, ticketPriceCents: 500, closesAt: daysAgo(2) });
    expect(await loadPendingFeedback(db, org.id, NOW)).toEqual([]);
    // Ni se contesta a mano con su identificador: es como si no existiera.
    const event = await db.initiative.findFirstOrThrow({ where: { organizationId: org.id, ticketSubtype: 'EVENT' }, select: { id: true } });
    await expect(answerCampaignFeedback(db, await signerOf(db, org.id), org.id, { initiativeId: event.id, rating: 'GOOD' }, NOW)).resolves.toBe('NOT_FOUND');
    expect(await db.campaignFeedback.count({ where: { initiativeId: event.id } })).toBe(0);
    // Llegó a su meta hace 50 días y siguió recaudando hasta hace 3: se pregunta ahora.
    const keptRaising = await createInitiative(db, org.id, { status: 'GOAL_REACHED', goalReachedAt: daysAgo(50), closesAt: daysAgo(3), title: 'Siguió recaudando' });
    expect((await loadPendingFeedback(db, org.id, NOW)).map((row) => row.initiativeId)).toEqual([keptRaising.id]);
  });

  it('pregunta por las campañas terminadas, una vez y solo a su entidad', async () => {
    const org = await entity();
    const other = await entity();
    const director = await signerOf(db, org.id);
    const otherDirector = await signerOf(db, other.id);
    const reached = await createInitiative(db, org.id, { status: 'GOAL_REACHED', goalReachedAt: daysAgo(3), closesAt: daysAgo(3), title: 'Pizarras' });
    const expired = await createInitiative(db, org.id, { status: 'EXPIRED', closesAt: daysAgo(5), title: 'Excursión' });
    await createInitiative(db, org.id, { status: 'FUNDRAISING', closesAt: inDays(5) });
    await createInitiative(db, org.id, { status: 'CANCELLED', closesAt: daysAgo(2) });
    await createInitiative(db, org.id, { status: 'CLOSED', goalReachedAt: daysAgo(90), closesAt: daysAgo(90) });

    const pending = await loadPendingFeedback(db, org.id, NOW);
    expect(pending.map((row) => row.initiativeId).sort()).toEqual([reached.id, expired.id].sort());
    expect(pending.find((row) => row.initiativeId === reached.id)?.achieved).toBe(true);
    expect(pending.find((row) => row.initiativeId === expired.id)?.achieved).toBe(false);
    expect(await loadPendingFeedback(db, other.id, NOW)).toEqual([]);

    // Otra entidad no contesta por ésta, y no se sabe si la campaña existe.
    await expect(answerCampaignFeedback(db, otherDirector, other.id, { initiativeId: reached.id, rating: 'GOOD' }, NOW)).rejects.toBeInstanceOf(ResourceNotFoundError);
    await expect(answerCampaignFeedback(db, otherDirector, other.id, { initiativeId: 2_147_483_000, rating: 'GOOD' }, NOW)).rejects.toBeInstanceOf(ResourceNotFoundError);
    expect(await db.campaignFeedback.count({ where: { initiativeId: reached.id } })).toBe(0);
    // Cada intento deja su rastro en la entidad de quien lo hace: uno de «es de otra entidad» y otro de «no existe».
    const trace = await db.auditLog.findMany({ where: { organizationId: other.id, action: { in: ['tenant.resource_outside_tenant', 'tenant.resource_not_found'] } }, select: { action: true }, orderBy: { id: 'asc' } });
    expect(trace.map((row) => row.action)).toEqual(['tenant.resource_outside_tenant', 'tenant.resource_not_found']);

    expect(await answerCampaignFeedback(db, director, org.id, { initiativeId: reached.id, rating: 'VERY_GOOD' }, NOW)).toBe('ANSWERED');
    expect(await answerCampaignFeedback(db, director, org.id, { initiativeId: reached.id, rating: 'BAD' }, NOW)).toBe('ALREADY_ANSWERED');
    expect((await db.campaignFeedback.findUniqueOrThrow({ where: { initiativeId: reached.id } })).rating).toBe('VERY_GOOD');
    expect((await loadPendingFeedback(db, org.id, NOW)).map((row) => row.initiativeId)).toEqual([expired.id]);

    // «Ahora no» se guarda sin valoración y tampoco vuelve a preguntar.
    expect(await answerCampaignFeedback(db, director, org.id, { initiativeId: expired.id, rating: 'SKIP' }, NOW)).toBe('ANSWERED');
    expect((await db.campaignFeedback.findUniqueOrThrow({ where: { initiativeId: expired.id } })).rating).toBeNull();
    expect(await loadPendingFeedback(db, org.id, NOW)).toEqual([]);

    const audit = await db.auditLog.findMany({ where: { organizationId: org.id, action: 'survey.campaign_feedback' }, select: { metadataJson: true } });
    expect(audit).toHaveLength(2);
  });

  it('una campaña que sigue recaudando o que no llegó a publicarse no se contesta', async () => {
    const org = await entity();
    const director = await signerOf(db, org.id);
    const open = await createInitiative(db, org.id, { status: 'FUNDRAISING', closesAt: inDays(10) });
    const draft = await createInitiative(db, org.id, { status: 'BUDGETING' });
    for (const initiative of [open, draft]) {
      expect(await answerCampaignFeedback(db, director, org.id, { initiativeId: initiative.id, rating: 'GOOD' }, NOW)).toBe('NOT_FOUND');
    }
    expect(feedbackIsDue({ status: 'FUNDRAISING', closesAt: daysAgo(1), closedEarlyAt: null }, NOW)).toBe(false);
  });

  it('la base no admite dos respuestas para una campaña', async () => {
    const org = await entity();
    const initiative = await createInitiative(db, org.id, { status: 'EXPIRED', closesAt: daysAgo(2) });
    await db.campaignFeedback.create({ data: { initiativeId: initiative.id, organizationId: org.id, rating: 'OK' } });
    await expect(db.campaignFeedback.create({ data: { initiativeId: initiative.id, organizationId: org.id, rating: 'BAD' } })).rejects.toThrow();
  });
});

describe('pantalla «Medición» de la consola', () => {
  it('solo la abre el Super-Admin; cualquier otra persona queda denegada y anotada', async () => {
    const org = await entity();
    const director = await signerOf(db, org.id);
    await expect(getConsoleMetrics(db, director, '90', NOW)).rejects.toBeInstanceOf(TenantAccessError);
    const user = await createUser(db);
    await expect(getConsoleMetrics(db, await loadUserActor(db, user.id), '90', NOW)).rejects.toBeInstanceOf(TenantAccessError);
    expect(await db.auditLog.count({ where: { action: 'tenant.access_denied', actorUserId: director.kind === 'user' ? director.userId : undefined, metadataJson: { path: ['attempted'], equals: 'console.metrics' } } })).toBeGreaterThan(0);
    const { admin } = await verifiedSuperadmin(db, NOW, 'console.metrics');
    const actor = await loadUserActor(db, admin.id, {}, { secondFactor: true });
    const view = await getConsoleMetrics(db, actor, '90', NOW);
    expect(view.period).toBe('90');
    expect(view.entities.funnel.REGISTERED).toBeGreaterThanOrEqual(1);
    // El embudo nunca sube de una etapa a la siguiente.
    const stages = Object.values(view.entities.funnel);
    expect(stages.every((count, index) => index === 0 || count <= stages[index - 1]!)).toBe(true);
  });

  it('la activación de la aportación voluntaria sale de las donaciones pagadas, sin Mi Hucha ni entradas', async () => {
    const org = await entity();
    const initiative = await createInitiative(db, org.id, { status: 'FUNDRAISING' });
    await paidDonation(org.id, initiative.id, uniqueId('KR'), { guaranteeContributionCents: 300 });
    await paidDonation(org.id, initiative.id, uniqueId('KR'), { guaranteeContributionCents: 0 });
    await paidDonation(org.id, initiative.id, uniqueId('KR'), { guaranteeContributionCents: 200, status: 'REFUNDED' });
    await paidDonation(org.id, initiative.id, uniqueId('KR'), { status: 'PENDING', guaranteeContributionCents: 500 });
    await paidDonation(org.id, initiative.id, uniqueId('KR'), { type: 'TICKET', guaranteeContributionCents: 100 });
    const { family, activationByEntity } = await loadFamilyMetrics(db, null);
    const row = activationByEntity.find((entry) => entry.organizationId === org.id);
    expect(row).toMatchObject({ donations: 3, withGuarantee: 2, bps: 6_667 });
    expect(family.activation.donations).toBeGreaterThanOrEqual(3);
    expect(family.payments).toBeGreaterThanOrEqual(4);
  });

  it('enseña las respuestas por entidad y las dos listas de atención (R-34)', async () => {
    const old = await entity({ createdAt: daysAgo(4_000), name: 'Entidad parada de pruebas' });
    const slowOrg = await entity({ createdAt: daysAgo(100) });
    // Publicó hace 40 días con 20 de plazo por delante: ya pasó la mitad y lleva el 10 % de su meta.
    const slow = await createInitiative(db, slowOrg.id, { status: 'FUNDRAISING', quotaReservedAt: daysAgo(40), closesAt: inDays(20), goalCents: 100_000, raisedCents: 10_000 });
    const finished = await createInitiative(db, slowOrg.id, { status: 'EXPIRED', closesAt: daysAgo(4) });
    await db.campaignFeedback.create({ data: { initiativeId: finished.id, organizationId: slowOrg.id, rating: 'GOOD' } });

    const entities = await loadEntityMetrics(db, null, NOW, 100_000);
    expect(entities.inactive.find((row) => row.organizationId === old.id)).toMatchObject({ lastActivityAt: null });
    // La que publicó hace poco no está parada, aunque se diera de alta hace tiempo.
    expect(entities.inactive.some((row) => row.organizationId === slowOrg.id)).toBe(false);
    expect(entities.slow.find((row) => row.initiativeId === slow.id)).toMatchObject({ stage: 'CAMPAIGN_MIDPOINT', raisedBps: 1_000, organizationId: slowOrg.id });
    expect(entities.feedbackByEntity.find((row) => row.organizationId === slowOrg.id)).toMatchObject({ total: 1, ratings: { GOOD: 1, VERY_GOOD: 0, OK: 0, BAD: 0 } });
    expect(entities.feedbackTotals.GOOD).toBeGreaterThanOrEqual(1);
  });
});
