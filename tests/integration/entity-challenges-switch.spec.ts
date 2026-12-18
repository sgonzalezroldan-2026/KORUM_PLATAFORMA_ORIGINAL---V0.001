import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MemberRole } from '@/generated/prisma/enums';
import type { KorumPrismaClient } from '@/lib/prisma';
import { getCheckoutContext } from '@/repositories/checkout.repository';
import { getPublicInitiative, listPublicInitiatives } from '@/repositories/public.repository';
import { TenantAccessError, type SessionActor } from '@/repositories/tenant-guard';
import { ChallengesSwitchError, setChallengesEnabled } from '@/services/panel/challenges-switch.service';
import { createInitiative, createOrganization, createTestClient, createUser } from './test-database';

/**
 * Sprint 5.27a · Interruptor de los retos por grupos de toda la entidad (decisión 266) contra PostgreSQL real: lo cambia una sola persona firmante con segundo factor, con el antes y
 * el después en la auditoría; no lo cambian otra entidad, el Super-Admin, quien no tiene segundo factor ni una entidad suspendida; y apagado, la ficha y el pago de cada iniciativa
 * de la entidad ven el reto como apagado aunque la iniciativa lo tenga encendido.
 */

let db: KorumPrismaClient;

beforeAll(async () => {
  db = createTestClient();
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
});

afterAll(async () => {
  await db.$disconnect();
});

const actorFor = (userId: string, organizationId: string, role: MemberRole, secondFactor = true): SessionActor => ({ kind: 'user', userId, isSuperadmin: false, memberships: [{ organizationId, role }], secondFactor });

async function team() {
  const organization = await createOrganization(db, { vertical: 'SCHOOL', kybStatus: 'VERIFIED', cif: `G${Math.floor(Math.random() * 1e7)}`, iban: 'ES91 2100 0418 4502 0005 1332' });
  const [director, cosigner] = await Promise.all([createUser(db, { twoFactorEnabled: true }), createUser(db, { twoFactorEnabled: true })]);
  await db.organizationMember.createMany({ data: [{ organizationId: organization.id, userId: director.id, role: 'DIRECTOR' }, { organizationId: organization.id, userId: cosigner.id, role: 'COSIGNER' }] });
  return { organization, director: actorFor(director.id, organization.id, 'DIRECTOR'), cosigner: actorFor(cosigner.id, organization.id, 'COSIGNER') };
}

describe('interruptor de los retos de la entidad', () => {
  it('una sola persona firmante lo apaga y lo enciende, y la auditoría guarda el antes y el después', async () => {
    const { organization, cosigner, director } = await team();
    expect((await db.organization.findUniqueOrThrow({ where: { id: organization.id } })).challengesEnabled).toBe(true);
    await expect(setChallengesEnabled(db, cosigner, organization.id, { enabled: false })).resolves.toEqual({ enabled: false });
    expect((await db.organization.findUniqueOrThrow({ where: { id: organization.id } })).challengesEnabled).toBe(false);
    await setChallengesEnabled(db, director, organization.id, { enabled: true });
    const audits = await db.auditLog.findMany({ where: { organizationId: organization.id, action: 'organization.challenges_updated' }, orderBy: { id: 'asc' } });
    expect(audits.map((row) => row.metadataJson)).toEqual([
      { before: true, after: false },
      { before: false, after: true }
    ]);
  });

  it('no deja repetir el valor ni datos mal formados, y no cambia nada', async () => {
    const { organization, director } = await team();
    await expect(setChallengesEnabled(db, director, organization.id, { enabled: true })).rejects.toMatchObject({ reason: 'UNCHANGED' });
    await expect(setChallengesEnabled(db, director, organization.id, { enabled: 'no' })).rejects.toBeInstanceOf(ChallengesSwitchError);
    await expect(setChallengesEnabled(db, director, organization.id, { enabled: false, extra: 1 })).rejects.toMatchObject({ reason: 'INVALID_INPUT' });
    expect(await db.auditLog.count({ where: { organizationId: organization.id, action: 'organization.challenges_updated' } })).toBe(0);
  });

  it('no lo cambia otra entidad, ni quien no tiene el segundo factor, ni el Super-Admin, ni una entidad suspendida', async () => {
    const { organization, director } = await team();
    const other = await team();
    await expect(setChallengesEnabled(db, other.director, organization.id, { enabled: false })).rejects.toBeInstanceOf(TenantAccessError);
    await expect(setChallengesEnabled(db, { ...director, secondFactor: false } as SessionActor, organization.id, { enabled: false })).rejects.toBeInstanceOf(TenantAccessError);
    const admin = await createUser(db, { isSuperadmin: true, twoFactorEnabled: true });
    const superadmin: SessionActor = { kind: 'user', userId: admin.id, isSuperadmin: true, memberships: [], secondFactor: true };
    await expect(setChallengesEnabled(db, superadmin, organization.id, { enabled: false })).rejects.toBeInstanceOf(TenantAccessError);
    const keeper = await createUser(db, { twoFactorEnabled: true });
    await db.organizationSuspension.create({ data: { organizationId: organization.id, reason: 'KYB_DOCUMENTS', facts: 'Falta el certificado de la cuenta de la entidad.', hidesPublic: false, createdById: keeper.id } });
    await expect(setChallengesEnabled(db, director, organization.id, { enabled: false })).rejects.toBeInstanceOf(TenantAccessError);
    expect((await db.organization.findUniqueOrThrow({ where: { id: organization.id } })).challengesEnabled).toBe(true);
  });

  it('apagado, la ficha, el listado y el pago ven el reto apagado aunque la iniciativa lo tenga encendido; encendido, otra vez como la iniciativa', async () => {
    const { organization, director } = await team();
    const initiative = await createInitiative(db, organization.id, { status: 'FUNDRAISING', format: 'BUDGET', rewardEnabled: true, rewardText: 'una tarde de cine' });
    const rewardOf = async () => ({
      detail: (await getPublicInitiative(db, organization.slug, initiative.id)).rewardEnabled,
      listed: (await listPublicInitiatives(db, organization.slug)).find((row) => row.id === initiative.id)?.rewardEnabled,
      checkout: (await getCheckoutContext(db, organization.slug, initiative.id)).rewardEnabled
    });
    expect(await rewardOf()).toEqual({ detail: true, listed: true, checkout: true });
    await setChallengesEnabled(db, director, organization.id, { enabled: false });
    expect(await rewardOf()).toEqual({ detail: false, listed: false, checkout: false });
    // La iniciativa conserva su propio valor: no se toca nada guardado.
    expect((await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).rewardEnabled).toBe(true);
    await setChallengesEnabled(db, director, organization.id, { enabled: true });
    expect(await rewardOf()).toEqual({ detail: true, listed: true, checkout: true });
  });
});
