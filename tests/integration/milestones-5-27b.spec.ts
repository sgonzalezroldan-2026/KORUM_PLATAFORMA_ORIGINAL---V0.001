import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { academicYearFor } from '@/core/finance/academic-year';
import type { MemberRole } from '@/generated/prisma/enums';
import type { KorumPrismaClient } from '@/lib/prisma';
import { findSharableMilestonesOrganization, findVisibleMilestonesOrganizationId, loadPublicMilestonesBlock, readCourseMilestones } from '@/repositories/milestones.repository';
import { loadSponsorTenures } from '@/repositories/sponsorship.repository';
import { TenantAccessError, type SessionActor } from '@/repositories/tenant-guard';
import { recordMilestoneShare } from '@/services/measure/milestone-share.service';
import { MilestonesSwitchError, setMilestonesEnabled } from '@/services/panel/milestones-switch.service';
import { createInitiative, createOrganization, createTestClient, createUser, uniqueId } from './test-database';

/**
 * Sprint 5.27b · Hitos de la comunidad y sellos del curso (decisión 269) y «Comercio amigo desde…» (decisión 270) contra PostgreSQL real: lo que cuenta cada sello, de qué curso es,
 * qué ve un colegio con ánimo de lucro, el interruptor de la entidad, el contador de «Compartir este logro» y la antigüedad de un comercio solo en publicidad.
 */

let db: KorumPrismaClient;
const now = new Date();
const course = academicYearFor(now);

beforeAll(async () => {
  db = createTestClient();
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
});

afterAll(async () => {
  await db.$disconnect();
});

const actorFor = (userId: string, organizationId: string, role: MemberRole, secondFactor = true): SessionActor => ({ kind: 'user', userId, isSuperadmin: false, memberships: [{ organizationId, role }], secondFactor });

async function team(overrides: Parameters<typeof createOrganization>[1] = {}) {
  const organization = await createOrganization(db, { vertical: 'SCHOOL', kybStatus: 'VERIFIED', cif: `G${Math.floor(Math.random() * 1e7)}`, iban: 'ES91 2100 0418 4502 0005 1332', ...overrides });
  const [director, cosigner] = await Promise.all([createUser(db, { twoFactorEnabled: true }), createUser(db, { twoFactorEnabled: true })]);
  await db.organizationMember.createMany({ data: [{ organizationId: organization.id, userId: director.id, role: 'DIRECTOR' }, { organizationId: organization.id, userId: cosigner.id, role: 'COSIGNER' }] });
  return { organization, director: actorFor(director.id, organization.id, 'DIRECTOR'), cosigner: actorFor(cosigner.id, organization.id, 'COSIGNER') };
}

const achieved = (organizationId: string, at: Date, overrides: Parameters<typeof createInitiative>[2] = {}) =>
  createInitiative(db, organizationId, { status: 'GOAL_REACHED', format: 'BUDGET', consolidatedAt: at, closesAt: at, raisedCents: 583_300, ...overrides });

const donate = (organizationId: string, initiativeId: number, createdAt: Date, extra: { groupName?: string; status?: 'COMPLETED' | 'REFUNDED'; type?: 'DONATION' | 'TICKET' } = {}) =>
  db.contribution.create({
    data: { organizationId, initiativeId, fiscalYear: createdAt.getUTCFullYear(), type: extra.type ?? 'DONATION', amountCents: 500, totalChargedCents: 500, paymentMethod: 'CARD', status: extra.status ?? 'COMPLETED', guestEmail: `${uniqueId('p')}@pruebas.example`, createdAt, ...(extra.groupName ? { groupName: extra.groupName } : {}) }
  });

describe('los sellos de un curso', () => {
  it('una entidad sin nada conseguido no tiene sellos; con una campaña abierta, el aviso de que ya está en marcha', async () => {
    const { organization } = await team();
    expect((await readCourseMilestones(db, organization.id, course))?.milestones.stamps).toEqual([]);
    expect(await loadPublicMilestonesBlock(db, organization.slug, now)).toBeNull();
    await createInitiative(db, organization.id, { status: 'FUNDRAISING', format: 'BUDGET' });
    expect(await loadPublicMilestonesBlock(db, organization.slug, now)).toEqual({ kind: 'FIRST_IN_PROGRESS', forProfitSchool: false });
  });

  it('«ya está en marcha» solo con lo que daría el primer sello: un evento con entradas abierto no lo enseña a una entidad normal', async () => {
    const { organization } = await team();
    await createInitiative(db, organization.id, { status: 'FUNDRAISING', format: 'TICKETING', ticketSubtype: 'EVENT' });
    expect(await loadPublicMilestonesBlock(db, organization.slug, now)).toBeNull();
  });

  it('las mejoras son campañas con presupuesto conseguidas en el curso: una entrada o una campaña de otro curso no cuentan', async () => {
    const { organization } = await team();
    const first = new Date(now.getTime() - 3 * 86_400_000);
    await achieved(organization.id, first);
    await achieved(organization.id, new Date(now.getTime() - 86_400_000));
    // Un evento no es una mejora ni un sello de una entidad normal.
    await achieved(organization.id, new Date(now.getTime() - 86_400_000), { format: 'TICKETING', ticketSubtype: 'EVENT' });
    // Conseguida el curso anterior: cuenta en aquel.
    await achieved(organization.id, new Date(Date.UTC(now.getUTCFullYear() - 2, 0, 5)), { academicYear: academicYearFor(new Date(Date.UTC(now.getUTCFullYear() - 2, 0, 5))) });
    const read = await readCourseMilestones(db, organization.id, course);
    expect(read?.milestones.stamps.map((stamp) => stamp.key)).toEqual(['IMPROVEMENTS_1']);
    expect(read?.milestones.stamps[0]?.at?.toISOString()).toBe(first.toISOString());
    const block = await loadPublicMilestonesBlock(db, organization.slug, now);
    expect(block).toMatchObject({ kind: 'STAMPS' });
  });

  it('las aportaciones son donaciones pagadas del curso: una devuelta o una entrada no suman, y el sello baja con ellas', async () => {
    const { organization } = await team();
    const initiative = await createInitiative(db, organization.id, { status: 'FUNDRAISING', format: 'BUDGET' });
    const created = new Date(now.getTime() - 3_600_000);
    await Promise.all(Array.from({ length: 50 }, () => donate(organization.id, initiative.id, created)));
    await donate(organization.id, initiative.id, created, { status: 'REFUNDED' });
    await donate(organization.id, initiative.id, created, { type: 'TICKET' });
    expect((await readCourseMilestones(db, organization.id, course))?.milestones.stamps.map((stamp) => stamp.key)).toEqual(['CONTRIBUTIONS_50']);
    // Un contracargo o una devolución baja la cuenta y el sello deja de verse: no hay estado que corregir.
    const one = await db.contribution.findFirstOrThrow({ where: { initiativeId: initiative.id, type: 'DONATION', status: 'COMPLETED' } });
    await db.contribution.update({ where: { id: one.id }, data: { status: 'REFUNDED' } });
    expect((await readCourseMilestones(db, organization.id, course))?.milestones.stamps).toEqual([]);
  });

  it('las aportaciones de una campaña vencida a la espera de devolverse no dan sello', async () => {
    const { organization } = await team();
    const expired = await createInitiative(db, organization.id, { status: 'EXPIRED', format: 'BUDGET' });
    await Promise.all(Array.from({ length: 50 }, () => donate(organization.id, expired.id, new Date(now.getTime() - 3_600_000))));
    expect((await readCourseMilestones(db, organization.id, course))?.milestones.stamps).toEqual([]);
  });

  it('el primer Antes y Después y el reto de grupo salen con su fecha, y el reto no dice qué grupo', async () => {
    const { organization } = await team();
    const at = new Date(now.getTime() - 2 * 86_400_000);
    const initiative = await achieved(organization.id, at, { rewardEnabled: true, rewardText: 'una tarde de cine', targetFamiliesPerCourse: 2 });
    await db.initiativeCourseProgress.createMany({ data: [{ initiativeId: initiative.id, groupName: '3ºB', familiesCount: 2 }, { initiativeId: initiative.id, groupName: '4ºA', familiesCount: 1 }] });
    await donate(organization.id, initiative.id, new Date(at.getTime() - 7_200_000), { groupName: '3ºB' });
    await donate(organization.id, initiative.id, new Date(at.getTime() - 3_600_000), { groupName: '3ºB' });
    const read = await readCourseMilestones(db, organization.id, course);
    const stamp = read?.milestones.stamps.find((entry) => entry.key === 'GROUP_CHALLENGE');
    expect(stamp?.groups).toBe(1);
    expect(stamp?.at?.getTime()).toBe(at.getTime() - 3_600_000);
    expect(JSON.stringify(read?.milestones)).not.toContain('3ºB');
  });

  it('con los retos apagados el reto de grupo no sale', async () => {
    const { organization } = await team({ challengesEnabled: false });
    const initiative = await achieved(organization.id, new Date(now.getTime() - 86_400_000), { rewardEnabled: true, rewardText: 'cine', targetFamiliesPerCourse: 1 });
    await db.initiativeCourseProgress.create({ data: { initiativeId: initiative.id, groupName: '3ºB', familiesCount: 3 } });
    expect((await readCourseMilestones(db, organization.id, course))?.milestones.stamps.map((stamp) => stamp.key)).not.toContain('GROUP_CHALLENGE');
  });

  it('un colegio con ánimo de lucro gana por eventos celebrados y no por mejoras', async () => {
    const { organization } = await team({ legalForm: 'SCHOOL_OWNER', centerOwnership: 'PRIVATE' });
    await achieved(organization.id, new Date(now.getTime() - 86_400_000), { format: 'TICKETING', ticketSubtype: 'EVENT' });
    await achieved(organization.id, new Date(now.getTime() - 86_400_000), { format: 'BUDGET' });
    const read = await readCourseMilestones(db, organization.id, course);
    expect(read?.milestones.forProfitSchool).toBe(true);
    expect(read?.milestones.stamps.map((stamp) => stamp.key)).toEqual(['EVENTS_1']);
  });
});

describe('interruptor de los hitos de la entidad', () => {
  it('una sola persona firmante lo apaga y lo enciende, con el antes y el después en la auditoría; apagado, no hay hitos', async () => {
    const { organization, director, cosigner } = await team();
    await achieved(organization.id, new Date(now.getTime() - 86_400_000));
    await expect(setMilestonesEnabled(db, cosigner, organization.id, { enabled: false })).resolves.toEqual({ enabled: false });
    expect(await readCourseMilestones(db, organization.id, course)).toBeNull();
    expect(await loadPublicMilestonesBlock(db, organization.slug, now)).toBeNull();
    expect(await findVisibleMilestonesOrganizationId(db, organization.slug)).toBeNull();
    await setMilestonesEnabled(db, director, organization.id, { enabled: true });
    expect(await findVisibleMilestonesOrganizationId(db, organization.slug)).toBe(organization.id);
    expect(await findSharableMilestonesOrganization(db, organization.id, now)).toBe(true);
    const audits = await db.auditLog.findMany({ where: { organizationId: organization.id, action: 'organization.milestones_updated' }, orderBy: { id: 'asc' } });
    expect(audits.map((row) => row.metadataJson)).toEqual([
      { before: true, after: false },
      { before: false, after: true }
    ]);
  });

  it('no deja repetir el valor ni datos mal formados', async () => {
    const { organization, director } = await team();
    await expect(setMilestonesEnabled(db, director, organization.id, { enabled: true })).rejects.toMatchObject({ reason: 'UNCHANGED' });
    await expect(setMilestonesEnabled(db, director, organization.id, { enabled: 'no' })).rejects.toBeInstanceOf(MilestonesSwitchError);
    await expect(setMilestonesEnabled(db, director, organization.id, { enabled: false, extra: 1 })).rejects.toMatchObject({ reason: 'INVALID_INPUT' });
    expect(await db.auditLog.count({ where: { organizationId: organization.id, action: 'organization.milestones_updated' } })).toBe(0);
  });

  it('no lo cambia otra entidad, ni quien no tiene el segundo factor, ni el Super-Admin, ni una entidad suspendida', async () => {
    const { organization, director } = await team();
    const other = await team();
    await expect(setMilestonesEnabled(db, other.director, organization.id, { enabled: false })).rejects.toBeInstanceOf(TenantAccessError);
    await expect(setMilestonesEnabled(db, { ...director, secondFactor: false } as SessionActor, organization.id, { enabled: false })).rejects.toBeInstanceOf(TenantAccessError);
    const admin = await createUser(db, { isSuperadmin: true, twoFactorEnabled: true });
    const superadmin: SessionActor = { kind: 'user', userId: admin.id, isSuperadmin: true, memberships: [], secondFactor: true };
    await expect(setMilestonesEnabled(db, superadmin, organization.id, { enabled: false })).rejects.toBeInstanceOf(TenantAccessError);
    const keeper = await createUser(db, { twoFactorEnabled: true });
    await db.organizationSuspension.create({ data: { organizationId: organization.id, reason: 'KYB_DOCUMENTS', facts: 'Falta el certificado de la cuenta de la entidad.', hidesPublic: false, createdById: keeper.id } });
    await expect(setMilestonesEnabled(db, director, organization.id, { enabled: false })).rejects.toBeInstanceOf(TenantAccessError);
    expect((await db.organization.findUniqueOrThrow({ where: { id: organization.id } })).milestonesEnabled).toBe(true);
  });
});

describe('el contador de «Compartir este logro»', () => {
  it('suma uno al día y a la entidad cuando hay algo que compartir, sin guardar quién ni qué hito', async () => {
    const { organization } = await team();
    await achieved(organization.id, new Date(now.getTime() - 86_400_000));
    await recordMilestoneShare(db, organization.slug, now);
    await recordMilestoneShare(db, organization.slug, now);
    const rows = await db.milestoneShareCounter.findMany({ where: { organizationId: organization.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.count).toBe(2);
    expect(Object.keys(rows[0] ?? {}).sort()).toEqual(['count', 'day', 'id', 'organizationId']);
  });

  it('una entidad no recibe más de 30 cálculos cada 5 minutos, vengan de donde vengan', async () => {
    const { organization } = await team();
    await achieved(organization.id, new Date(now.getTime() - 86_400_000));
    for (let attempt = 0; attempt < 35; attempt += 1) await recordMilestoneShare(db, organization.slug, now);
    const rows = await db.milestoneShareCounter.findMany({ where: { organizationId: organization.id } });
    expect(rows.reduce((sum, row) => sum + row.count, 0)).toBe(30);
  });

  it('no cuenta si la entidad no existe, no tiene sellos o apagó los hitos', async () => {
    const { organization, director } = await team();
    await recordMilestoneShare(db, organization.slug, now);
    await recordMilestoneShare(db, 'no-existe-ninguna-entidad', now);
    expect(await db.milestoneShareCounter.count({ where: { organizationId: organization.id } })).toBe(0);
    await achieved(organization.id, new Date(now.getTime() - 86_400_000));
    await setMilestonesEnabled(db, director, organization.id, { enabled: false });
    await recordMilestoneShare(db, organization.slug, now);
    expect(await db.milestoneShareCounter.count({ where: { organizationId: organization.id } })).toBe(0);
  });
});

describe('«Comercio amigo desde…»', () => {
  const sponsor = (organizationId: string, overrides: Record<string, unknown> = {}) =>
    db.sponsor.create({
      data: {
        organizationId,
        name: 'Ferretería Sol',
        contactPerson: 'Persona',
        phone: '600000000',
        email: `${uniqueId('s')}@pruebas.example`,
        sector: 'Ferretería',
        promo: '',
        code: '',
        tierLabel: 'Plata',
        amountCents: 25_000,
        feeGeneratedCents: 3_750,
        mode: 'ADVERTISING',
        status: 'APPROVED',
        paidAt: new Date('2025-11-05T10:00:00Z'),
        expiresAt: new Date(now.getTime() + 200 * 86_400_000),
        ...overrides
      }
    });

  it('cuenta la cadena de renovaciones y solo en publicidad', async () => {
    const { organization } = await team();
    const first = await sponsor(organization.id, { cifHmac: 'nif-1', expiresAt: new Date('2026-11-05T10:00:00Z') });
    const second = await sponsor(organization.id, { cifHmac: 'nif-1', renewedFromId: first.id, paidAt: new Date('2026-11-04T10:00:00Z') });
    const donation = await sponsor(organization.id, { mode: 'DONATION', name: 'Bar Luna' });
    const tenures = await loadSponsorTenures(db, organization.id, [first.id, second.id, donation.id]);
    expect(tenures.get(second.id)).toEqual({ sinceYear: 2025, courses: 2 });
    expect(tenures.has(donation.id)).toBe(false);
  });

  it('un comercio de otra entidad no se mezcla ni aunque se pida su identificador', async () => {
    const { organization } = await team();
    const other = await team();
    const foreign = await sponsor(other.organization.id);
    expect((await loadSponsorTenures(db, organization.id, [foreign.id])).size).toBe(0);
  });
});
