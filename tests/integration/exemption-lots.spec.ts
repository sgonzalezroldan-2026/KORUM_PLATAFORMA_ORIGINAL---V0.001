import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { syncExemptionLots } from '@/core/finance/exemption-lots';
import { InsufficientQuotaError, releaseInitiativeQuotas, renewOrganizationQuotas, reserveInitiativeQuotas } from '@/core/finance/quota-reservation';
import { quotaRenewalHandler } from '@/core/jobs/handlers/quota-renewal';
import { inTransaction } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { loadFreshStudioContext } from '@/repositories/studio.repository';
import { saveOrganizationTariffs } from '@/services/admin/org-admin.service';
import { closeInitiativeAfterPayout } from '@/services/payments/campaign-close';
import type { JobDeps } from '@/core/jobs/job-types';
import { createInitiative, createOrganization, createTestClient, createUser, testJobDeps, verifiedSuperadmin } from './test-database';

/**
 * Sprint 5.18a2 · Exenciones sin comisión que caducan (QA-FIN13, decisiones 135 y 137) contra PostgreSQL real. Todo con relojes fijos del curso 2026-2027: el
 * exento y la beca del curso cuentan desde el 1 de septiembre y valen hasta las 23:59 de España del 1 de diciembre (`expiresAt` = 2 de diciembre a las 00:00 de
 * Madrid = 2026-12-01T23:00Z). Basta con publicar antes; lo que caduca se pierde, también lo reservado por una campaña que se devuelve después; la diferencia de una
 * subida de medalla tiene su propio plazo; la consola no resucita lo caducado; la tarea diaria cierra lo vencido y recuerda 15 días antes.
 */

const TIERS = [
  { key: 'bronze', name: 'Bronce', icon: '🥉', rank: 1, campaignsRequired: 1, grantCents: 50_000 },
  { key: 'silver', name: 'Plata', icon: '🥈', rank: 2, campaignsRequired: 2, grantCents: 100_000 },
  { key: 'gold', name: 'Oro', icon: '🥇', rank: 3, campaignsRequired: 3, grantCents: 200_000 }
];
const RENEWAL = new Date('2026-08-23T04:30:00Z');
const NOV_15 = new Date('2026-11-15T10:00:00Z');
const NOV_20 = new Date('2026-11-20T10:00:00Z');
const LAST_MINUTE = new Date('2026-12-01T22:59:00Z');
const EXPIRED = new Date('2026-12-01T23:00:00Z');
const DEC_03 = new Date('2026-12-03T10:00:00Z');

let db: KorumPrismaClient;
const created: string[] = [];

beforeAll(async () => {
  db = createTestClient();
  for (const tier of TIERS) await db.medalTierConfig.upsert({ where: { key: tier.key }, create: tier, update: tier });
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL', exemptionValidityMonths: 3 }, update: { exemptionValidityMonths: 3 } });
});

afterAll(async () => {
  await db.outboxMessage.deleteMany({ where: { organizationId: { in: created }, status: 'PENDING' } });
  await db.$disconnect();
});

/** Una entidad del curso 2025-2026 con Plata, renovada al curso 2026-2027 el 23 de agosto: nacen sus dos partes del curso. */
async function renewedEntity(overrides: Parameters<typeof createOrganization>[1] = {}) {
  const organization = await createOrganization(db, { quotaPeriod: '2025-2026', medalRank: 2, exemptLimitCents: 100_000, exemptRemainingCents: 20_000, medalGrantAvailableCents: 0, createdAt: new Date('2025-01-10T10:00:00Z'), ...overrides });
  created.push(organization.id);
  const director = await createUser(db);
  await db.organizationMember.create({ data: { organizationId: organization.id, userId: director.id, role: 'DIRECTOR' } });
  expect(await renewOrganizationQuotas(db, organization.id, '2026-2027', RENEWAL)).toEqual({ renewed: true });
  return { organization, director };
}

/** La tarea `QUOTA_RENEWAL` con un reloj fijo, sin el registro de ejecuciones (que la dejaría correr una vez por día en la base compartida). */
const dailyJob = (now: Date) => quotaRenewalHandler({ db, now, batchSize: 100, deps: testJobDeps() as unknown as JobDeps });
const lotsOf = (organizationId: string) => db.exemptionLot.findMany({ where: { organizationId }, orderBy: { id: 'asc' } });
const quotasOf = (id: string) => db.organization.findUniqueOrThrow({ where: { id }, select: { exemptRemainingCents: true, medalGrantAvailableCents: true, exemptLimitCents: true, quotaPeriod: true } });
const campaign = (organizationId: string, exempt: number, medal: number, overrides: Parameters<typeof createInitiative>[2] = {}) =>
  createInitiative(db, organizationId, { status: 'BUDGETING', format: 'BUDGET', academicYear: '2026-2027', defaultExemptAppliedCents: exempt, medalExemptAppliedCents: medal, ...overrides });

describe('QA-FIN13 · partes del curso con su plazo', () => {
  it('la renovación cierra lo del curso anterior y crea el exento y la beca desde el 1 de septiembre, hasta el 1 de diciembre, con aviso a quienes firman', async () => {
    const { organization, director } = await renewedEntity();
    const lots = await lotsOf(organization.id);
    expect(lots.map((lot) => [lot.kind, lot.source, lot.period, lot.grantedCents, lot.remainingCents, lot.startsAt.toISOString(), lot.expiresAt.toISOString()])).toEqual([
      ['DEFAULT', 'COURSE_RENEWAL', '2026-2027', 100_000, 100_000, '2026-08-31T22:00:00.000Z', '2026-12-01T23:00:00.000Z'],
      ['MEDAL', 'COURSE_RENEWAL', '2026-2027', 100_000, 100_000, '2026-08-31T22:00:00.000Z', '2026-12-01T23:00:00.000Z']
    ]);
    expect(await quotasOf(organization.id)).toMatchObject({ exemptRemainingCents: 100_000, medalGrantAvailableCents: 100_000, quotaPeriod: '2026-2027' });
    const notice = await db.outboxMessage.findFirstOrThrow({ where: { organizationId: organization.id, templateKey: 'exemption.granted', userId: director.id } });
    // Desde el 5.25e (N168), cualquier cambio de curso lleva la invitación a preparar la campaña, no solo la tarea diaria.
    expect(notice.payloadJson).toEqual({ parts: [{ kind: 'DEFAULT', cents: 100_000, lastDay: '2026-12-01' }, { kind: 'MEDAL', cents: 100_000, lastDay: '2026-12-01' }], courseStart: true });
  });

  it('basta con publicar antes de la fecha: a las 23:59 del último día aún se reserva; a las 00:00 ya no, y lo que quedaba se pierde con auditoría', async () => {
    const { organization } = await renewedEntity();
    const early = await campaign(organization.id, 60_000, 20_000);
    expect(await reserveInitiativeQuotas(db, early.id, LAST_MINUTE)).toEqual({ reserved: true });
    expect(await quotasOf(organization.id)).toMatchObject({ exemptRemainingCents: 40_000, medalGrantAvailableCents: 80_000 });
    const uses = await db.exemptionLotUse.findMany({ where: { initiativeId: early.id }, select: { amountCents: true, lot: { select: { kind: true } } } });
    expect(uses.map((use) => [use.lot.kind, use.amountCents]).sort()).toEqual([
      ['DEFAULT', 60_000],
      ['MEDAL', 20_000]
    ]);

    const late = await campaign(organization.id, 10_000, 0);
    await expect(reserveInitiativeQuotas(db, late.id, EXPIRED)).rejects.toBeInstanceOf(InsufficientQuotaError);
    expect(await db.initiative.findUniqueOrThrow({ where: { id: late.id }, select: { quotaReservedAt: true } })).toEqual({ quotaReservedAt: null });
    // La reserva rechazada deshace su transacción entera; lo vencido lo cierran la tarea diaria, el Estudio o la siguiente reserva.
    await inTransaction(db, (tx) => syncExemptionLots(tx, organization.id, EXPIRED));
    expect(await quotasOf(organization.id)).toMatchObject({ exemptRemainingCents: 0, medalGrantAvailableCents: 0 });
    const lots = await lotsOf(organization.id);
    expect(lots.map((lot) => [lot.kind, lot.remainingCents, lot.expiredCents, lot.expiredAt?.toISOString()])).toEqual([
      ['DEFAULT', 0, 40_000, EXPIRED.toISOString()],
      ['MEDAL', 0, 80_000, EXPIRED.toISOString()]
    ]);
    const audits = await db.auditLog.findMany({ where: { organizationId: organization.id, action: 'exemption.expired' } });
    expect(audits.map((audit) => (audit.metadataJson as { cents: number }).cents).sort()).toEqual([40_000, 80_000]);
    // Una campaña sin exento sí se publica tras la fecha.
    const plain = await campaign(organization.id, 0, 0);
    expect(await reserveInitiativeQuotas(db, plain.id, EXPIRED)).toEqual({ reserved: true });
  });

  it('una campaña que se devuelve recupera lo suyo si aún vale; si la parte ya caducó, se pierde aunque sea del mismo curso', async () => {
    const { organization } = await renewedEntity();
    const first = await campaign(organization.id, 30_000, 10_000);
    const second = await campaign(organization.id, 20_000, 0);
    await reserveInitiativeQuotas(db, first.id, NOV_15);
    await reserveInitiativeQuotas(db, second.id, NOV_15);
    expect(await releaseInitiativeQuotas(db, first.id, NOV_20)).toEqual({ released: true, credited: true });
    expect(await quotasOf(organization.id)).toMatchObject({ exemptRemainingCents: 80_000, medalGrantAvailableCents: 100_000 });

    expect(await releaseInitiativeQuotas(db, second.id, DEC_03)).toEqual({ released: true, credited: true });
    expect(await quotasOf(organization.id)).toMatchObject({ exemptRemainingCents: 0, medalGrantAvailableCents: 0 });
    const use = await db.exemptionLotUse.findFirstOrThrow({ where: { initiativeId: second.id } });
    expect(use).toMatchObject({ amountCents: 20_000, creditedCents: 0 });
    expect(use.releasedAt?.toISOString()).toBe(DEC_03.toISOString());
  });

  it('dos campañas a la vez nunca gastan dos veces la misma parte', async () => {
    const { organization } = await renewedEntity();
    const a = await campaign(organization.id, 70_000, 0);
    const b = await campaign(organization.id, 70_000, 0);
    const results = await Promise.allSettled([reserveInitiativeQuotas(db, a.id, NOV_15), reserveInitiativeQuotas(db, b.id, NOV_15)]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const lots = await lotsOf(organization.id);
    expect(lots.find((lot) => lot.kind === 'DEFAULT')?.remainingCents).toBe(30_000);
    expect(await quotasOf(organization.id)).toMatchObject({ exemptRemainingCents: 30_000 });
  });
});

describe('QA-FIN13 · la diferencia de una subida de medalla tiene su propio plazo', () => {
  it('sube a Oro el 20 de noviembre: la diferencia vale hasta el 20 de febrero y sobrevive cuando caduca la beca del curso', async () => {
    const { organization } = await renewedEntity();
    // Dos campañas ya contadas en el curso (la renovación pone el contador a 0): la tercera da Oro.
    await db.organization.update({ where: { id: organization.id }, data: { completedThisYear: 2, completedHistorical: 2 } });
    const reached = await createInitiative(db, organization.id, { status: 'GOAL_REACHED', format: 'BUDGET', academicYear: '2026-2027', goalCents: 300_000, raisedCents: 300_000 });
    await inTransaction(db, (tx) => closeInitiativeAfterPayout(tx, { payoutId: 1, initiativeId: reached.id, organizationId: organization.id, netPaidCents: 250_000, destinationType: 'ORGANIZATION' }, NOV_20));
    const levelUp = (await lotsOf(organization.id)).find((lot) => lot.source === 'MEDAL_LEVEL_UP');
    expect(levelUp).toMatchObject({ kind: 'MEDAL', grantedCents: 100_000, remainingCents: 100_000, period: '2026-2027' });
    expect(levelUp?.expiresAt.toISOString()).toBe('2027-02-20T23:00:00.000Z');
    expect(await quotasOf(organization.id)).toMatchObject({ medalGrantAvailableCents: 200_000 });
    const email = await db.outboxMessage.findFirstOrThrow({ where: { organizationId: organization.id, templateKey: 'medal.levelUp' } });
    expect(email.payloadJson).toMatchObject({ rank: 3, grantCents: 100_000, availableCents: 200_000, grantLastDay: '2027-02-20' });

    // La beca del curso se gasta primero (caduca antes); al caducar, solo queda la de la subida.
    const usesBoth = await campaign(organization.id, 0, 120_000);
    await reserveInitiativeQuotas(db, usesBoth.id, NOV_20);
    const afterUse = await lotsOf(organization.id);
    expect(afterUse.filter((lot) => lot.kind === 'MEDAL').map((lot) => [lot.source, lot.remainingCents])).toEqual([
      ['COURSE_RENEWAL', 0],
      ['MEDAL_LEVEL_UP', 80_000]
    ]);
    await inTransaction(db, (tx) => syncExemptionLots(tx, organization.id, DEC_03));
    expect(await quotasOf(organization.id)).toMatchObject({ exemptRemainingCents: 0, medalGrantAvailableCents: 80_000 });
  });
});

describe('QA-FIN13 · una reserva antigua, sin usos anotados, no se cuela en una parte posterior (H4)', () => {
  it('la beca reservada del curso, caducada, no vuelve a la parte de una subida concedida después', async () => {
    const { organization } = await renewedEntity();
    const course = (await lotsOf(organization.id)).find((lot) => lot.kind === 'MEDAL')!;
    // Una reserva de antes de las partes: su importe salió de la caché y de la parte del curso, sin uso anotado.
    const legacy = await createInitiative(db, organization.id, { status: 'FUNDRAISING', academicYear: '2026-2027', quotaReservedAt: NOV_15, quotaReservedMedalCents: 30_000, quotaReservedPeriod: '2026-2027' });
    await db.exemptionLot.update({ where: { id: course.id }, data: { remainingCents: 70_000 } });
    await db.exemptionLot.create({ data: { organizationId: organization.id, kind: 'MEDAL', source: 'MEDAL_LEVEL_UP', period: '2026-2027', grantedCents: 100_000, remainingCents: 100_000, startsAt: NOV_20, expiresAt: new Date('2027-02-20T23:00:00Z') } });
    await db.organization.update({ where: { id: organization.id }, data: { medalGrantAvailableCents: 170_000 } });

    expect(await releaseInitiativeQuotas(db, legacy.id, DEC_03)).toEqual({ released: true, credited: true });
    expect(await quotasOf(organization.id)).toMatchObject({ medalGrantAvailableCents: 100_000 });
    expect((await lotsOf(organization.id)).find((lot) => lot.source === 'MEDAL_LEVEL_UP')).toMatchObject({ grantedCents: 100_000, remainingCents: 100_000 });
  });

  it('tampoco a un saldo cuadrado otro día: la beca caducada se pierde y el saldo sigue con lo suyo (H9)', async () => {
    const { organization } = await renewedEntity();
    const course = (await lotsOf(organization.id)).find((lot) => lot.kind === 'MEDAL')!;
    const legacy = await createInitiative(db, organization.id, { status: 'FUNDRAISING', academicYear: '2026-2027', quotaReservedAt: NOV_15, quotaReservedMedalCents: 30_000, quotaReservedPeriod: '2026-2027' });
    await db.exemptionLot.update({ where: { id: course.id }, data: { remainingCents: 70_000 } });
    // El 20 de noviembre la entidad tiene 100 € de beca de más: la cuadratura los convierte en un saldo con plazo desde ese día.
    await db.organization.update({ where: { id: organization.id }, data: { medalGrantAvailableCents: 80_000 } });
    await inTransaction(db, (tx) => syncExemptionLots(tx, organization.id, NOV_20));
    const balance = (await lotsOf(organization.id)).find((lot) => lot.source === 'BALANCE' && lot.kind === 'MEDAL');
    expect(balance).toMatchObject({ grantedCents: 10_000, remainingCents: 10_000 });

    expect(await releaseInitiativeQuotas(db, legacy.id, DEC_03)).toEqual({ released: true, credited: true });
    expect(await quotasOf(organization.id)).toMatchObject({ medalGrantAvailableCents: 10_000 });
    expect((await lotsOf(organization.id)).find((lot) => lot.id === balance?.id)).toMatchObject({ grantedCents: 10_000, remainingCents: 10_000 });
  });
});

describe('QA-FIN13 · la consola no resucita lo caducado', () => {
  const tariff = { customRules: true as const, t1Bps: 500, t2Bps: 400, t3Bps: 300, sponsorFeeBps: 1_500, sponsorDonationFeeBps: 1_500, fullIntegrityCheckCents: 180, ticketFeeFixedCents: 45, ticketFeeBps: 200, voucherFeeFixedCents: 45, voucherFeeBps: 200, maintActive: false, maintPerInitCents: 4_900, maintAnnualCapCents: 14_700, exemptCapPerCampaignCents: 150_000, exemptCapPerCampaignBps: 5_000 };

  it('subir el límite con el exento vigente lo mueve en su parte, con la misma fecha; con el exento caducado, solo cambia el límite', async () => {
    const live = await renewedEntity();
    const { actor } = await verifiedSuperadmin(db, NOV_15);
    await saveOrganizationTariffs(db, actor, live.organization.id, { ...tariff, exemptLimitCents: 150_000 }, NOV_15);
    expect(await quotasOf(live.organization.id)).toMatchObject({ exemptLimitCents: 150_000, exemptRemainingCents: 150_000 });
    const moved = (await lotsOf(live.organization.id)).find((lot) => lot.kind === 'DEFAULT');
    expect(moved).toMatchObject({ grantedCents: 150_000, remainingCents: 150_000 });
    expect(moved?.expiresAt.toISOString()).toBe('2026-12-01T23:00:00.000Z');

    const gone = await renewedEntity();
    const { actor: later } = await verifiedSuperadmin(db, DEC_03);
    await saveOrganizationTariffs(db, later, gone.organization.id, { ...tariff, exemptLimitCents: 150_000 }, DEC_03);
    expect(await quotasOf(gone.organization.id)).toMatchObject({ exemptLimitCents: 150_000, exemptRemainingCents: 0 });
    expect((await lotsOf(gone.organization.id)).find((lot) => lot.kind === 'DEFAULT')).toMatchObject({ remainingCents: 0, expiredCents: 100_000 });
  });

  it('una entidad con el exento a 0 que la consola sube recibe el exento del curso, con su fecha: antes del 1 de diciembre lo tiene hasta ese día; después, nada (H3)', async () => {
    const before = await renewedEntity({ customRules: true, exemptLimitCents: 0 });
    expect((await lotsOf(before.organization.id)).filter((lot) => lot.kind === 'DEFAULT')).toEqual([]);
    const { actor } = await verifiedSuperadmin(db, NOV_15);
    await saveOrganizationTariffs(db, actor, before.organization.id, { ...tariff, exemptLimitCents: 150_000 }, NOV_15);
    expect(await quotasOf(before.organization.id)).toMatchObject({ exemptLimitCents: 150_000, exemptRemainingCents: 150_000 });
    const lot = (await lotsOf(before.organization.id)).find((row) => row.kind === 'DEFAULT');
    expect(lot).toMatchObject({ grantedCents: 150_000, remainingCents: 150_000, period: '2026-2027' });
    expect(lot?.expiresAt.toISOString()).toBe('2026-12-01T23:00:00.000Z');

    const after = await renewedEntity({ customRules: true, exemptLimitCents: 0 });
    const { actor: later } = await verifiedSuperadmin(db, DEC_03);
    await saveOrganizationTariffs(db, later, after.organization.id, { ...tariff, exemptLimitCents: 150_000 }, DEC_03);
    expect(await quotasOf(after.organization.id)).toMatchObject({ exemptLimitCents: 150_000, exemptRemainingCents: 0 });
    expect((await lotsOf(after.organization.id)).filter((row) => row.kind === 'DEFAULT')).toEqual([]);
  });

  it('bajar el límite con dos partes del exento vigentes no les quita nada en el curso (decisión 87) y deja las partes sumando lo mismo que el cupo (H5)', async () => {
    const { organization } = await renewedEntity({ customRules: true });
    await db.exemptionLot.create({ data: { organizationId: organization.id, kind: 'DEFAULT', source: 'BALANCE', period: '2026-2027', grantedCents: 20_000, remainingCents: 20_000, startsAt: NOV_15, expiresAt: new Date('2027-02-15T23:00:00Z') } });
    await db.organization.update({ where: { id: organization.id }, data: { exemptRemainingCents: 120_000 } });
    const { actor } = await verifiedSuperadmin(db, NOV_20);
    await saveOrganizationTariffs(db, actor, organization.id, { ...tariff, exemptLimitCents: 10_000 }, NOV_20);
    const cache = (await quotasOf(organization.id)).exemptRemainingCents;
    const parts = (await lotsOf(organization.id)).filter((lot) => lot.kind === 'DEFAULT' && lot.expiredAt === null).reduce((sum, lot) => sum + lot.remainingCents, 0);
    expect([cache, parts]).toEqual([120_000, 120_000]);
    expect((await db.organization.findUniqueOrThrow({ where: { id: organization.id } })).exemptLimitNextCents).toBe(10_000);
  });

  it('el Estudio calcula con lo vigente: tras la fecha no ofrece exento, y antes enseña cada parte con su fecha y el tope de la entidad', async () => {
    const { organization } = await renewedEntity({ exemptCapPerCampaignCents: 120_000, exemptCapPerCampaignBps: 4_000 });
    const before = await loadFreshStudioContext(db, organization.id, NOV_15);
    expect(before.exemptionLots).toEqual([
      { kind: 'DEFAULT', remainingCents: 100_000, lastDay: '2026-12-01' },
      { kind: 'MEDAL', remainingCents: 100_000, lastDay: '2026-12-01' }
    ]);
    expect(before.exemptCap).toEqual({ maxCents: 120_000, maxBps: 4_000 });
    const after = await loadFreshStudioContext(db, organization.id, DEC_03);
    expect([after.exemptRemainingCents, after.medalGrantAvailableCents, after.exemptionLots]).toEqual([0, 0, []]);
  });
});

describe('QA-FIN13 · tarea diaria: cierra lo vencido y recuerda 15 días antes', () => {
  it('el 20 de noviembre recuerda una vez lo que queda; el 3 de diciembre cierra las partes vencidas', async () => {
    const { organization, director } = await renewedEntity();
    await dailyJob(NOV_20);
    await dailyJob(NOV_20);
    const reminders = await db.outboxMessage.findMany({ where: { organizationId: organization.id, templateKey: 'exemption.expiringSoon', userId: director.id } });
    expect(reminders).toHaveLength(1);
    expect(reminders[0]?.payloadJson).toEqual({ parts: [{ kind: 'DEFAULT', cents: 100_000, lastDay: '2026-12-01' }, { kind: 'MEDAL', cents: 100_000, lastDay: '2026-12-01' }] });
    expect((await lotsOf(organization.id)).every((lot) => lot.reminderSentAt?.toISOString() === NOV_20.toISOString())).toBe(true);

    await dailyJob(DEC_03);
    expect(await quotasOf(organization.id)).toMatchObject({ exemptRemainingCents: 0, medalGrantAvailableCents: 0 });
    expect((await lotsOf(organization.id)).every((lot) => lot.expiredAt?.toISOString() === DEC_03.toISOString())).toBe(true);
  });
});
