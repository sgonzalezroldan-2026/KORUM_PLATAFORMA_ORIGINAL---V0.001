import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { madridDayStart } from '@/core/audit/audit-query';
import { getTrialBalance } from '@/core/finance/ledger.service';
import { reserveInitiativeQuotas } from '@/core/finance/quota-reservation';
import { campaignExpiryHandler } from '@/core/jobs/handlers/campaign-expiry';
import { massRefundHandler } from '@/core/jobs/handlers/mass-refund';
import type { JobDeps } from '@/core/jobs/job-types';
import { madridDay } from '@/core/pledges/pledge-rules';
import { anonymizeOldResizeVotes, purgeExpiredDonorData } from '@/core/privacy/retention-purge';
import type { ExpiredCampaignError } from '@/core/resize/resize-rules';
import type { MemberRole } from '@/generated/prisma/enums';
import type { KorumPrismaClient } from '@/lib/prisma';
import { loadExpiredCampaigns } from '@/repositories/expired-campaigns.repository';
import type { SessionActor } from '@/repositories/tenant-guard';
import { loadBiSnapshot } from '@/services/admin/bi-snapshot';
import { runSupporterBroadcasts } from '@/services/notifications/supporter-broadcast';
import { MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { handlePaymentWebhook } from '@/services/payments/paycomet-webhook.service';
import { decideRefund, launchResizeVote } from '@/services/resize/expired-decision.service';
import { runExpiredDeadlines } from '@/services/resize/expired-auto-refund';
import { closeResizePoll } from '@/services/resize/resize-close';
import { createInitiative, createOrganization, createTestClient, createUser, testJobDeps, uniqueId } from './test-database';

/**
 * Sprint 5.17 · Campañas vencidas: devolución automática a los 14 días, contra PostgreSQL real (QA-PAY13; decisiones 29, 125, 126 y 127).
 *
 * Las tareas recorren toda la base, que se comparte entre archivos: para no adelantar el reloj de todas las campañas, las pruebas mueven las fechas de la suya
 * (`expiredRefundAt`, `closesAt`) y ejecutan la tarea con la hora real.
 */

const secrets = { accountCode: 'KORUMOCK', terminal: '1', password: 'contraseña-de-integración-5-17' };
const DAY = 86_400_000;
const OPTIONS = ['Comprar 4 pizarras con lo recaudado', 'Comprar 3 pizarras y un proyector'];
let db: KorumPrismaClient;
let mock: MockPaycometProvider;
let jobDeps: JobDeps;
const created: string[] = [];

beforeAll(async () => {
  db = createTestClient();
  mock = new MockPaycometProvider({ secrets });
  jobDeps = { paymentProvider: async () => mock, invoicingProvider: () => { throw new Error('sin facturación'); }, refundOriginalIp: async () => '10.0.0.1', ...testJobDeps() };
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
});

afterAll(async () => {
  await db.outboxMessage.deleteMany({ where: { organizationId: { in: created }, status: 'PENDING' } });
  await db.$disconnect();
});

const actorFor = (userId: string, organizationId: string, role: MemberRole): Extract<SessionActor, { kind: 'user' }> => ({ kind: 'user', userId, isSuperadmin: false, memberships: [{ organizationId, role }], secondFactor: true });
const ctx = (now: Date) => ({ db, now, batchSize: 50, deps: jobDeps });

async function team() {
  const organization = await createOrganization(db, { paycometSplitId: uniqueId('split'), kybStatus: 'VERIFIED' });
  created.push(organization.id);
  const director = await createUser(db, { twoFactorEnabled: true });
  const cosigner = await createUser(db, { twoFactorEnabled: true });
  await db.organizationMember.createMany({ data: [{ organizationId: organization.id, userId: director.id, role: 'DIRECTOR' }, { organizationId: organization.id, userId: cosigner.id, role: 'COSIGNER' }] });
  return { organization, director: actorFor(director.id, organization.id, 'DIRECTOR'), directorId: director.id };
}

const deliver = (kind: 'PAYMENT' | 'CHARGEBACK', order: string, amountCents: number) => {
  const { rawBody, contentType } = mock.buildNotification({ kind, order, amountCents });
  return handlePaymentWebhook(db, mock, rawBody, contentType);
};

async function donate(organizationId: string, initiativeId: number, amountCents: number, email = `${uniqueId('familia')}@pruebas.example`) {
  const contribution = await db.contribution.create({
    data: { organizationId, initiativeId, fiscalYear: 2026, type: 'DONATION', amountCents, totalChargedCents: amountCents, paymentMethod: 'BIZUM', paycometOrder: uniqueId('ORD'), status: 'PENDING', guestEmail: email, canonicalEmail: email }
  });
  expect(await deliver('PAYMENT', contribution.paycometOrder!, contribution.totalChargedCents)).toEqual({ status: 200, outcome: 'PROCESSED' });
  return contribution;
}

/** Campaña de presupuesto de 200 € con sus cupos reservados y las donaciones dadas, que vence ahora con la tarea de siempre. */
async function expire(organizationId: string, amounts: number[], firstPayinAgoDays?: number) {
  const initiative = await createInitiative(db, organizationId, { status: 'FUNDRAISING', goalCents: 20_000, costMatCents: 12_000, costInstCents: 4_000, contingencyBps: 1_000, bracketFeeCents: 1_000, maintFeeCents: 500, gatewayFeeCents: 900 });
  await reserveInitiativeQuotas(db, initiative.id);
  const contributions = [];
  for (const amount of amounts) contributions.push(await donate(organizationId, initiative.id, amount));
  if (firstPayinAgoDays !== undefined) await db.initiative.update({ where: { id: initiative.id }, data: { firstPayinAt: new Date(Date.now() - firstPayinAgoDays * DAY) } });
  await db.initiative.update({ where: { id: initiative.id }, data: { closesAt: new Date(Date.now() - 60_000) } });
  await campaignExpiryHandler(ctx(new Date()));
  return { initiative: await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } }), contributions };
}

/** `MASS_REFUND` recorre toda la base: se repite mientras quede trabajo, como en producción (un fallo de otro archivo en un lote posterior no para la prueba). */
async function runMassRefund(): Promise<void> {
  for (let round = 0; round < 20; round += 1) {
    let result: Awaited<ReturnType<typeof massRefundHandler>>;
    try {
      result = await massRefundHandler(ctx(new Date()));
    } catch (error) {
      if (round === 0) throw error;
      return;
    }
    if (!result.hasMore || result.processed === 0) return;
  }
}

const outbox = (organizationId: string, templateKey: string) => db.outboxMessage.findMany({ where: { organizationId, templateKey }, orderBy: { id: 'asc' } });
const statusOf = async (id: number) => (await db.initiative.findUniqueOrThrow({ where: { id } })).status;
/** Pone la fecha de la devolución a `offsetMs` de ahora y deja la campaña vencida hace más de un día (los recordatorios no salen el día del vencimiento). */
const shift = (id: number, offsetMs: number, clock = Date.now()) => db.initiative.update({ where: { id }, data: { expiredRefundAt: new Date(clock + offsetMs), closesAt: new Date(Date.now() - 2 * DAY) } });
/** Reloj de los recordatorios: dos días después del vencimiento (el rastro `initiative.expired` no se puede mover), para que ya no sea «el día del vencimiento». */
const later = () => Date.now() + 2 * DAY;

describe('QA-PAY13 · campaña vencida sin decisión: el día del vencimiento, la fecha; 7, 3 y 1 días antes, los avisos; el día 14, la devolución sola', () => {
  it('guarda la fecha (14 días naturales en España), avisa a quienes firman y a cada persona que donó con ella, y no recuerda nada ese día', async () => {
    const { organization, director } = await team();
    const { initiative, contributions } = await expire(organization.id, [3_000, 2_500]);
    expect(initiative.status).toBe('EXPIRED');
    expect(initiative.expiredRefundAt?.toISOString()).toBe(madridDayStart(madridDay(initiative.closesAt), 15).toISOString());
    expect(contributions).toHaveLength(2);

    const [notice] = await outbox(organization.id, 'initiative.expired');
    expect(notice?.payloadJson).toMatchObject({ initiativeId: initiative.id, raisedCents: 5_500, goalCents: 20_000, refundAt: initiative.expiredRefundAt?.toISOString(), refundingNow: false });
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: 'initiative.expired', targetId: String(initiative.id) } });
    expect(audit.metadataJson).toMatchObject({ refundAt: initiative.expiredRefundAt?.toISOString(), canVote: true });

    // La tarea reparte ya el aviso con la fecha a quienes donaron (una vez por persona), sin esperar a la difusión diaria.
    const supporters = await outbox(organization.id, 'initiative.expiredSupporter');
    expect(supporters).toHaveLength(2);
    for (const message of supporters) expect(message.payloadJson).toMatchObject({ initiativeId: initiative.id, refundAt: initiative.expiredRefundAt?.toISOString() });
    expect(new Set(supporters.map((message) => message.toAddress))).toEqual(new Set(contributions.map((row) => row.guestEmail)));
    expect(await outbox(organization.id, 'expired.decisionReminder')).toHaveLength(0);

    // El panel enseña la fecha a quien firma.
    const view = await loadExpiredCampaigns(db, director, organization.id);
    expect(view.active.find((row) => row.id === initiative.id)?.autoRefundAt).toBe(initiative.expiredRefundAt?.toISOString());
  });

  it('avisa a quienes firman 7, 3 y 1 días antes, una vez cada uno; el día de la fecha devuelve el 100 % sola, con su rastro, y MASS_REFUND lo termina', async () => {
    const { organization } = await team();
    const { initiative, contributions } = await expire(organization.id, [4_000, 1_000]);
    const reminders = () => outbox(organization.id, 'expired.decisionReminder');
    const stages = async () => [...new Set((await reminders()).map((row) => /:auto:(\d+):/.exec(row.idempotencyKey)?.[1]))];

    const clock = later();
    await shift(initiative.id, 7 * DAY - 3_600_000, clock);
    await runExpiredDeadlines(db, new Date(clock), 50);
    await runExpiredDeadlines(db, new Date(clock), 50);
    expect(await stages()).toEqual(['7']);
    expect(await reminders()).toHaveLength(2);
    expect((await reminders())[0]?.payloadJson).toMatchObject({ initiativeId: initiative.id, daysLeft: 7 });
    await shift(initiative.id, 3 * DAY - 3_600_000, clock);
    await runExpiredDeadlines(db, new Date(clock), 50);
    await shift(initiative.id, DAY - 3_600_000, clock);
    await runExpiredDeadlines(db, new Date(clock), 50);
    await runExpiredDeadlines(db, new Date(clock), 50);
    expect(await stages()).toEqual(['7', '3', '1']);
    expect(await reminders()).toHaveLength(6);
    // A cada persona firmante (dos) le llega cada aviso.
    expect(new Set((await reminders()).map((row) => row.toAddress)).size).toBe(2);
    expect(await statusOf(initiative.id)).toBe('EXPIRED');

    // Llega la fecha: la plataforma devuelve sola, sin el Super-Admin.
    await shift(initiative.id, -60_000);
    const result = await runExpiredDeadlines(db, new Date(), 50);
    expect(result.refunding).toContain(initiative.id);
    expect(await statusOf(initiative.id)).toBe('REFUNDING');
    const change = await db.auditLog.findFirstOrThrow({ where: { action: 'initiative.status_changed', targetId: String(initiative.id), metadataJson: { path: ['to'], equals: 'REFUNDING' } } });
    expect(change).toMatchObject({ actorType: 'SYSTEM' });
    expect(change.metadataJson).toMatchObject({ from: 'EXPIRED', reason: 'AUTO_REFUND_NO_DECISION' });
    expect(await db.auditLog.count({ where: { action: 'initiative.auto_refunded', targetId: String(initiative.id), actorType: 'SYSTEM' } })).toBe(1);
    const [decided] = await outbox(organization.id, 'initiative.expiredDecided');
    expect(decided?.payloadJson).toMatchObject({ initiativeId: initiative.id, decision: 'AUTO_REFUND', reason: 'NO_DECISION' });
    expect(await db.supporterBroadcast.count({ where: { initiativeId: initiative.id, templateKey: 'initiative.refundingSupporter' } })).toBe(1);
    // Repetirla no hace nada distinto.
    await runExpiredDeadlines(db, new Date(), 50);
    expect(await db.auditLog.count({ where: { action: 'initiative.auto_refunded', targetId: String(initiative.id) } })).toBe(1);

    await runMassRefund();
    expect(await statusOf(initiative.id)).toBe('REFUNDED');
    for (const row of contributions) expect((await db.contribution.findUniqueOrThrow({ where: { id: row.id } })).status).toBe('REFUNDED');
    expect((await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).quotaReleasedAt).not.toBeNull();
    const trial = await getTrialBalance(db);
    expect(trial.debitCents).toBe(trial.creditCents);
    // El aviso de la fecha ya no sale: la campaña ya se devuelve.
    await runSupporterBroadcasts(db, { now: new Date(), batchSize: 50, hmacSecret: jobDeps.hmacSecret() });
  });

  it('antes de los 14 días si deja de dar tiempo a votar: la fecha es el día 72 desde el primer cobro', async () => {
    const { organization } = await team();
    const { initiative } = await expire(organization.id, [5_000], 64);
    const firstPayinAt = (await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).firstPayinAt!;
    const cutoff = madridDayStart(madridDay(new Date(firstPayinAt.getTime() + 72 * DAY)));
    expect(initiative.status).toBe('EXPIRED');
    expect(initiative.expiredRefundAt?.toISOString()).toBe(cutoff.toISOString());
    expect(initiative.expiredRefundAt!.getTime()).toBeLessThan(madridDayStart(madridDay(initiative.closesAt), 15).getTime());
  });

  it('una campaña conseguida que un contracargo devolvió a recaudar con la fecha ya pasada tiene también sus 14 días, contados desde que vence de verdad', async () => {
    const { organization } = await team();
    const initiative = await createInitiative(db, organization.id, { status: 'FUNDRAISING', goalCents: 20_000, costMatCents: 12_000, costInstCents: 4_000, contingencyBps: 1_000, bracketFeeCents: 1_000, maintFeeCents: 500, gatewayFeeCents: 900 });
    await reserveInitiativeQuotas(db, initiative.id);
    await donate(organization.id, initiative.id, 4_000);
    await db.initiative.update({ where: { id: initiative.id }, data: { closesAt: new Date(Date.now() - 20 * DAY), firstPayinAt: new Date(Date.now() - 30 * DAY) } });
    await campaignExpiryHandler(ctx(new Date()));
    const expired = await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } });
    expect(expired.status).toBe('EXPIRED');
    expect(expired.expiredRefundAt?.toISOString()).toBe(madridDayStart(madridDay(new Date()), 15).toISOString());
    expect(await outbox(organization.id, 'initiative.expiredSupporter')).toHaveLength(1);
  });

  it('una reabierta con el día 72 cerca no recibe además el recordatorio el mismo día en que vence (R1)', async () => {
    const { organization } = await team();
    const initiative = await createInitiative(db, organization.id, { status: 'FUNDRAISING', goalCents: 20_000, costMatCents: 12_000, costInstCents: 4_000, contingencyBps: 1_000, bracketFeeCents: 1_000, maintFeeCents: 500, gatewayFeeCents: 900 });
    await reserveInitiativeQuotas(db, initiative.id);
    await donate(organization.id, initiative.id, 4_000);
    const firstPayinAt = new Date(Date.now() - 66 * DAY);
    await db.initiative.update({ where: { id: initiative.id }, data: { closesAt: new Date(Date.now() - 26 * DAY), firstPayinAt } });
    await campaignExpiryHandler(ctx(new Date()));
    const expired = await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } });
    expect(expired.status).toBe('EXPIRED');
    expect(expired.expiredRefundAt?.toISOString()).toBe(madridDayStart(madridDay(new Date(firstPayinAt.getTime() + 72 * DAY))).toISOString());
    await runExpiredDeadlines(db, new Date(), 50);
    expect(await outbox(organization.id, 'expired.decisionReminder')).toHaveLength(0);
    expect(await outbox(organization.id, 'initiative.expired')).toHaveLength(2);
  });

  it('si vence el mismo día en que deja de dar tiempo a votar, se devuelve ya y se dice así (no «decidid hasta hoy»)', async () => {
    const { organization } = await team();
    const { initiative } = await expire(organization.id, [5_000], 72 - 120 / 86_400);
    expect(initiative.status).toBe('REFUNDING');
    const [notice] = await outbox(organization.id, 'initiative.expired');
    expect(notice?.payloadJson).toMatchObject({ refundingNow: true });
    const change = await db.auditLog.findFirstOrThrow({ where: { action: 'initiative.status_changed', targetId: String(initiative.id), metadataJson: { path: ['to'], equals: 'REFUNDING' } } });
    expect(change.metadataJson).toMatchObject({ reason: 'AUTO_REFUND_NO_VOTE' });
  });

  it('sin votación posible desde el vencimiento (solo quedaba poca ventana), la devolución empieza ya y se dice así a quienes firman (decisión 125)', async () => {
    const { organization } = await team();
    const { initiative } = await expire(organization.id, [5_000], 75);
    expect(initiative.status).toBe('REFUNDING');
    const [notice] = await outbox(organization.id, 'initiative.expired');
    expect(notice?.payloadJson).toMatchObject({ initiativeId: initiative.id, refundingNow: true });
    const change = await db.auditLog.findFirstOrThrow({ where: { action: 'initiative.status_changed', targetId: String(initiative.id), metadataJson: { path: ['to'], equals: 'REFUNDING' } } });
    expect(change.metadataJson).toMatchObject({ reason: 'AUTO_REFUND_NO_VOTE' });
    expect(await outbox(organization.id, 'initiative.expiredSupporter')).toHaveLength(0);
    expect(await db.supporterBroadcast.count({ where: { initiativeId: initiative.id, templateKey: 'initiative.refundingSupporter' } })).toBe(1);
    await runMassRefund();
    expect(await statusOf(initiative.id)).toBe('REFUNDED');
  });

  it('un contracargo que se lleva la última donación deja la campaña sin votación posible: se devuelve en la siguiente ejecución', async () => {
    const { organization } = await team();
    const { initiative, contributions } = await expire(organization.id, [6_000]);
    expect(initiative.status).toBe('EXPIRED');
    expect(await deliver('CHARGEBACK', contributions[0]!.paycometOrder!, 6_000)).toMatchObject({ status: 200 });
    await runExpiredDeadlines(db, new Date(), 50);
    expect(await statusOf(initiative.id)).toBe('REFUNDING');
    const [decided] = await outbox(organization.id, 'initiative.expiredDecided');
    expect(decided?.payloadJson).toMatchObject({ decision: 'AUTO_REFUND', reason: 'NO_VOTE' });
  });

  it('una suspensión no para el plazo (decisión 126): llegada la fecha, se devuelve igual', async () => {
    const { organization, directorId } = await team();
    const { initiative } = await expire(organization.id, [3_000]);
    await db.organizationSuspension.create({ data: { organizationId: organization.id, reason: 'KYB_DOCUMENTS', facts: 'Falta un documento del titular (prueba del 5.17).', hidesPublic: false, createdById: directorId } });
    await shift(initiative.id, -60_000);
    await runExpiredDeadlines(db, new Date(), 50);
    expect(await statusOf(initiative.id)).toBe('REFUNDING');
    // No la devolvió KORUM por la suspensión, sino el plazo de la entidad: su pérdida sí enciende el 🚨 (la decisión 241, N117, es solo para las de KORUM).
    await runMassRefund();
    const row = (await loadBiSnapshot(db, { organizationId: organization.id })).initiatives.find((candidate) => candidate.id === initiative.id)!;
    expect(row).toMatchObject({ status: 'REFUNDED', isNegativeReturnAlert: true });
    expect(row.pricingNetCents).toBeLessThan(0);
  });

  it('si la entidad decide antes, la plataforma no hace nada; llegada la fecha ya no se lanza una votación (DEADLINE_PASSED) y el aviso de la fecha deja de salir', async () => {
    const { organization, director } = await team();
    const decided = await expire(organization.id, [2_000]);
    // Una devolución automática que falló antes de que la entidad decidiera: su alerta se cierra sola en la siguiente ejecución (R2).
    await db.opsAlert.create({ data: { type: 'JOB_FAILED', severity: 'CRITICAL', dedupeKey: `EXPIRED_AUTO_REFUND:${decided.initiative.id}`, detailJson: {}, firstSeenAt: new Date(), lastSeenAt: new Date() } });
    await decideRefund(db, director, organization.id, { initiativeId: decided.initiative.id });
    await shift(decided.initiative.id, -60_000);
    await runExpiredDeadlines(db, new Date(), 50);
    expect(await db.auditLog.count({ where: { action: 'initiative.auto_refunded', targetId: String(decided.initiative.id) } })).toBe(0);
    expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `EXPIRED_AUTO_REFUND:${decided.initiative.id}` } })).toMatchObject({ status: 'RESOLVED' });

    const late = await expire(organization.id, [2_000]);
    await shift(late.initiative.id, -60_000);
    await expect(launchResizeVote(db, director, organization.id, { initiativeId: late.initiative.id, options: OPTIONS })).rejects.toMatchObject({ reason: 'DEADLINE_PASSED' } satisfies Partial<ExpiredCampaignError>);
    // El panel ya no ofrece votar: lo dice antes de pulsar.
    const panel = await loadExpiredCampaigns(db, director, organization.id);
    expect(panel.active.find((row) => row.id === late.initiative.id)?.voteBlockers).toContain('DEADLINE_PASSED');
    expect(await statusOf(late.initiative.id)).toBe('EXPIRED');

    const voting = await expire(organization.id, [2_000]);
    await db.supporterBroadcast.updateMany({ where: { initiativeId: voting.initiative.id, templateKey: 'initiative.expiredSupporter' }, data: { completedAt: null, cursorId: 0 } });
    await db.outboxMessage.deleteMany({ where: { organizationId: organization.id, templateKey: 'initiative.expiredSupporter', payloadJson: { path: ['initiativeId'], equals: voting.initiative.id } } });
    await launchResizeVote(db, director, organization.id, { initiativeId: voting.initiative.id, options: OPTIONS });
    await runSupporterBroadcasts(db, { now: new Date(), batchSize: 50, hmacSecret: jobDeps.hmacSecret() });
    expect((await outbox(organization.id, 'initiative.expiredSupporter')).filter((row) => (row.payloadJson as { initiativeId?: number }).initiativeId === voting.initiative.id)).toHaveLength(0);
    await shift(voting.initiative.id, -60_000);
    await runExpiredDeadlines(db, new Date(), 50);
    expect(await statusOf(voting.initiative.id)).toBe('RESIZE_VOTING');
  });
});

describe('L-112 · el voto sigue unido a su donación mientras esta conserve su email', () => {
  it('al año se anonimiza el email del voto y la donación sigue ligada; cuando la donación pierde su email (6 años), el voto se suelta', async () => {
    const { organization, director } = await team();
    const { initiative, contributions } = await expire(organization.id, [3_000]);
    const poll = await launchResizeVote(db, director, organization.id, { initiativeId: initiative.id, options: OPTIONS });
    expect(poll.status).toBe('RESIZE_VOTING');
    const pollRow = await db.resizePoll.findUniqueOrThrow({ where: { initiativeId: initiative.id } });
    const donation = contributions[0]!;
    const vote = await db.resizeVote.create({ data: { pollId: pollRow.id, canonicalEmail: donation.canonicalEmail!, contributionId: donation.id, optionIndex: 0 } });
    await closeResizePoll(db, pollRow.id, new Date(pollRow.closesAt.getTime() + 60_000));

    expect(await anonymizeOldResizeVotes(db, new Date(Date.now() + 400 * DAY), 500)).toBeGreaterThanOrEqual(1);
    const anonymous = await db.resizeVote.findUniqueOrThrow({ where: { id: vote.id } });
    expect(anonymous.canonicalEmail).not.toContain('@');
    expect(anonymous.contributionId).toBe(donation.id);

    // La donación llega a su plazo de 6 años: pierde su email y el voto se suelta (su elección y el recuento se conservan).
    await db.contribution.update({ where: { id: donation.id }, data: { fiscalYear: 2015 } });
    await purgeExpiredDonorData(db, new Date(), 500);
    expect((await db.contribution.findUniqueOrThrow({ where: { id: donation.id } })).canonicalEmail).toBeNull();
    expect(await db.resizeVote.findUniqueOrThrow({ where: { id: vote.id } })).toMatchObject({ contributionId: null, optionIndex: 0 });
  });
});
