import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { academicYearFor } from '@/core/finance/academic-year';
import type { KorumPrismaClient } from '@/lib/prisma';
import { loadCourseReportData } from '@/repositories/course-report.repository';
import { getPublicReferralCode } from '@/repositories/public.repository';
import { getOrganizationReferrals, listReferrals } from '@/repositories/referral-admin.repository';
import { TenantAccessError, type SessionActor } from '@/repositories/tenant-guard';
import { loadReferralSettings, ReferralError, setReferrer } from '@/services/entity/referral.service';
import { TEST_SCHEMA } from './test-schema';
import { createInitiative, createOrganization, createTestClient, createUser, uniqueId } from './test-database';

/** Sprint 5.25c · la recomendación entre entidades (R-25) y los datos de la memoria del curso (R-24) contra PostgreSQL real. */

let db: KorumPrismaClient;
const NOW = new Date();

beforeAll(() => {
  db = createTestClient();
});

afterAll(async () => {
  await db.$disconnect();
});

type UserActor = Extract<SessionActor, { kind: 'user' }>;
const actorFor = (userId: string, organizationId: string, role: 'DIRECTOR' | 'COSIGNER' | 'GATEKEEPER'): UserActor => ({ kind: 'user', userId, isSuperadmin: false, memberships: [{ organizationId, role }], secondFactor: true });

async function entity(overrides: Parameters<typeof createOrganization>[1] = {}) {
  const organization = await createOrganization(db, overrides);
  const user = await createUser(db, { name: 'Lucia Perez' });
  await db.organizationMember.create({ data: { organizationId: organization.id, userId: user.id, role: 'DIRECTOR', roleLabel: 'Presidencia' } });
  return { organization, director: actorFor(user.id, organization.id, 'DIRECTOR'), userId: user.id };
}

const reason = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ReferralError) return error.reason;
    throw error;
  }
  return 'OK';
};

describe('código de recomendación', () => {
  it('toda entidad tiene el suyo, distinto, con la forma REC-XXXXXX', async () => {
    const codes = await Promise.all(Array.from({ length: 20 }, async () => (await createOrganization(db)).referralCode));
    for (const code of codes) expect(code).toMatch(/^REC-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);
    expect(new Set(codes).size).toBe(codes.length);
  });

  it('desde Ajustes: una vez, nunca el propio y solo antes de publicar', async () => {
    const referrer = await entity({ name: 'AMPA Recomendadora' });
    const newcomer = await entity();
    await createInitiative(db, newcomer.organization.id, { status: 'BUDGETING' });
    expect(await loadReferralSettings(db, newcomer.director, newcomer.organization.id)).toMatchObject({ code: newcomer.organization.referralCode, referredBy: null, canEnter: true });

    const set = (code: string) => setReferrer(db, newcomer.director, newcomer.organization.id, code, NOW);
    expect(await reason(set('nada'))).toBe('INVALID_CODE');
    expect(await reason(set('REC-ZZZZZZ'))).toBe('UNKNOWN_CODE');
    expect(await reason(set(newcomer.organization.referralCode))).toBe('OWN_CODE');
    expect(await set(referrer.organization.referralCode.toLowerCase())).toEqual({ name: 'AMPA Recomendadora' });
    expect(await reason(set(referrer.organization.referralCode))).toBe('ALREADY_SET');
    expect(await loadReferralSettings(db, newcomer.director, newcomer.organization.id)).toMatchObject({ referredBy: { name: 'AMPA Recomendadora' }, canEnter: false });

    // Un borrador descartado queda cancelado sin haberse publicado: todavía puede anotarlo.
    const discarded = await entity();
    await createInitiative(db, discarded.organization.id, { status: 'CANCELLED' });
    expect((await loadReferralSettings(db, discarded.director, discarded.organization.id)).canEnter).toBe(true);

    const published = await entity();
    await createInitiative(db, published.organization.id, { status: 'CANCELLED', quotaReservedAt: NOW });
    expect(await reason(setReferrer(db, published.director, published.organization.id, referrer.organization.referralCode, NOW))).toBe('ALREADY_PUBLISHED');
  });

  it('una entidad cerrada no recomienda y dos envíos a la vez anotan una sola', async () => {
    const closed = await createOrganization(db, { archivedAt: NOW });
    const target = await entity();
    expect(await reason(setReferrer(db, target.director, target.organization.id, closed.referralCode, NOW))).toBe('UNKNOWN_CODE');
    const [one, other] = [await createOrganization(db), await createOrganization(db)];
    const results = await Promise.all([one, other].map((referrer) => reason(setReferrer(db, target.director, target.organization.id, referrer.referralCode, NOW))));
    expect([...results].sort()).toEqual(['ALREADY_SET', 'OK']);
    expect(await db.entityReferral.count({ where: { referredOrganizationId: target.organization.id } })).toBe(1);
  });

  it('una entidad suspendida entera o que se va no publica su código; la que se va tampoco recomienda', async () => {
    const admin = await createUser(db, { isSuperadmin: true });
    const suspended = await entity();
    const leaving = await entity();
    const fine = await entity();
    expect(await getPublicReferralCode(db, fine.organization.slug)).toBe(fine.organization.referralCode);
    await db.organizationSuspension.create({ data: { organizationId: suspended.organization.id, reason: 'KYB_DOCUMENTS', facts: 'Falta un documento', hidesPublic: false, createdById: admin.id } });
    await db.organizationExit.create({ data: { organizationId: leaving.organization.id, origin: 'ENTITY', status: 'WINDING_DOWN', requestedById: leaving.userId, requestedAt: NOW } });
    expect(await getPublicReferralCode(db, suspended.organization.slug)).toBeNull();
    expect(await getPublicReferralCode(db, leaving.organization.slug)).toBeNull();
    const target = await entity();
    expect(await reason(setReferrer(db, target.director, target.organization.id, leaving.organization.referralCode, NOW))).toBe('UNKNOWN_CODE');
  });

  it('solo quien firma en esa entidad: ni la portería ni la firmante de otra', async () => {
    const referrer = await createOrganization(db);
    const target = await entity();
    const stranger = await entity();
    const gatekeeper = actorFor((await createUser(db)).id, target.organization.id, 'GATEKEEPER');
    for (const actor of [stranger.director, gatekeeper]) {
      await expect(setReferrer(db, actor, target.organization.id, referrer.referralCode, NOW)).rejects.toBeInstanceOf(TenantAccessError);
      await expect(loadReferralSettings(db, actor, target.organization.id)).rejects.toBeInstanceOf(TenantAccessError);
    }
    expect(await db.entityReferral.count({ where: { referredOrganizationId: target.organization.id } })).toBe(0);
  });

  it('la base impide recomendarse a sí misma, una segunda recomendación y reescribirla', async () => {
    const [a, b, c] = [await createOrganization(db), await createOrganization(db), await createOrganization(db)];
    await expect(db.entityReferral.create({ data: { referrerOrganizationId: a.id, referredOrganizationId: a.id, source: 'SIGNUP' } })).rejects.toThrow(/not_self/);
    const row = await db.entityReferral.create({ data: { referrerOrganizationId: a.id, referredOrganizationId: b.id, source: 'SIGNUP' } });
    await expect(db.entityReferral.create({ data: { referrerOrganizationId: c.id, referredOrganizationId: b.id, source: 'SIGNUP' } })).rejects.toThrow(/Unique constraint/);
    // Con SQL directo, para ver el mensaje de la base tal cual.
    await expect(db.$executeRawUnsafe(`UPDATE "${TEST_SCHEMA}"."EntityReferral" SET "referrerOrganizationId" = '${c.id}' WHERE id = ${row.id}`)).rejects.toThrow(/KORUM_IMMUTABLE/);
  });

  it('la consola lo ve solo el Super-Admin, en las dos direcciones', async () => {
    const a = await createOrganization(db, { name: 'Primera' });
    const b = await createOrganization(db, { name: 'Segunda' });
    await db.entityReferral.create({ data: { referrerOrganizationId: a.id, referredOrganizationId: b.id, source: 'SETTINGS' } });
    const admin = await createUser(db, { isSuperadmin: true });
    const superadmin: SessionActor = { kind: 'user', userId: admin.id, isSuperadmin: true, memberships: [], secondFactor: true };
    expect((await listReferrals(db, superadmin)).find((row) => row.referredId === b.id)).toMatchObject({ referrerName: 'Primera', referredName: 'Segunda', source: 'SETTINGS' });
    expect((await getOrganizationReferrals(db, superadmin, a.id)).referred.map((row) => row.referredName)).toEqual(['Segunda']);
    expect((await getOrganizationReferrals(db, superadmin, b.id)).referredBy?.referrerName).toBe('Primera');
    const member = await entity();
    await expect(listReferrals(db, member.director)).rejects.toBeInstanceOf(TenantAccessError);
    await expect(getOrganizationReferrals(db, member.director, member.organization.id)).rejects.toBeInstanceOf(TenantAccessError);
  });
});

describe('datos de la memoria del curso', () => {
  it('solo lo conseguido y lo público de la propia entidad, por el curso en que se consiguió', async () => {
    const mine = await entity({ sponsorThanksEnabled: true });
    const other = await entity();
    const id = mine.organization.id;
    const course = academicYearFor(NOW);
    const lastYear = new Date(NOW);
    lastYear.setUTCFullYear(lastYear.getUTCFullYear() - 1);

    const idea = await db.idea.create({ data: { organizationId: id, alias: 'Fam', authorCanonicalEmail: `${uniqueId('a')}@x.test`, title: 'Sombra en el patio', category: 'Patios y Deporte', description: 'd', expiresAt: new Date('2030-01-01') } });
    await createInitiative(db, id, { status: 'CLOSED', title: 'Toldos', raisedCents: 125_000, totalContributions: 48, consolidatedAt: NOW, quotaReservedAt: NOW, sourceIdeaId: idea.id });
    await createInitiative(db, id, { status: 'GOAL_REACHED', title: 'Fiesta', raisedCents: 30_000, totalContributions: 12, closesAt: NOW, consolidatedAt: null });
    await createInitiative(db, id, { status: 'CLOSED', title: 'Del curso pasado', raisedCents: 99_000, totalContributions: 9, consolidatedAt: lastYear });
    await createInitiative(db, id, { status: 'FUNDRAISING', title: 'Aún recaudando' });
    await createInitiative(db, other.organization.id, { status: 'CLOSED', title: 'De otra entidad', consolidatedAt: NOW });

    const sponsor = (name: string, extra: Record<string, unknown>) =>
      db.sponsor.create({ data: { organizationId: id, name, contactPerson: 'x', phone: '1', email: `${uniqueId('s')}@x.test`, sector: 's', tierLabel: 't', amountCents: 25_000, feeGeneratedCents: 3_750, promo: 'p', code: uniqueId('C'), expiresAt: new Date('2030-01-01'), paidAt: NOW, status: 'APPROVED', ...extra } });
    await sponsor('Ferreteria Sol', { mode: 'ADVERTISING' });
    await sponsor('Sin admitir', { mode: 'ADVERTISING', status: 'PENDING' });
    await sponsor('Horno Luna', { mode: 'DONATION' });
    // Era comercio el curso pasado y ha renovado después: la renovación es una fila nueva, pero ya era amigo entonces.
    const firstYear = await sponsor('Libreria Ona', { mode: 'ADVERTISING', paidAt: lastYear, expiresAt: new Date(NOW.getTime() - 1000) });
    await sponsor('Libreria Ona', { mode: 'ADVERTISING', renewedFromId: firstYear.id });

    const report = await loadCourseReportData(db, mine.director, id, null, NOW);
    expect(report.course).toBe(course);
    expect(report.courses).toContain(academicYearFor(lastYear));
    expect(report.achievements.map((achievement) => achievement.title).sort()).toEqual(['Fiesta', 'Toldos']);
    expect(report.totals).toEqual({ achievements: 2, contributions: 60, raisedCents: 155_000 });
    expect(report.ideas).toEqual(['Sombra en el patio']);
    expect([...report.sponsors.advertising].sort()).toEqual(['Ferreteria Sol', 'Libreria Ona']);
    expect(report.sponsors.thanked.map((row) => row.name)).toEqual(['Horno Luna']);
    expect(report.signers).toEqual([{ name: 'Lucia Perez', roleLabel: 'Presidencia', role: 'DIRECTOR' }]);
    // Ni importes de comercios ni datos de familias en lo que sale de aquí.
    expect(JSON.stringify(report)).not.toContain('@');

    const previous = await loadCourseReportData(db, mine.director, id, academicYearFor(lastYear), NOW);
    expect(previous.achievements.map((achievement) => achievement.title)).toEqual(['Del curso pasado']);
    // Quien no era comercio entonces no sale en la memoria de aquel curso; quien lo era y ha renovado, sí.
    expect(previous.sponsors.advertising).toEqual(['Libreria Ona']);

    await expect(loadCourseReportData(db, other.director, id, null, NOW)).rejects.toBeInstanceOf(TenantAccessError);
  });
});
