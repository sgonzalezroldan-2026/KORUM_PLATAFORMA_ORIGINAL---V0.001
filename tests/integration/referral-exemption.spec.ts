import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { academicYearFor } from '@/core/finance/academic-year';
import { calculatePublicBreakdown4Lines } from '@/core/finance/tco.service';
import { computeStudioBoard } from '@/core/studio/studio-board';
import { blankStudioDraft, defaultCloseOn, madridIsoDate, type StudioDraft } from '@/core/studio/studio-draft';
import { InsufficientQuotaError, releaseInitiativeQuotas, reserveInitiativeQuotas } from '@/core/finance/quota-reservation';
import { renewOrganizationQuotas } from '@/core/finance/quota-renewal';
import { lastValidDayOf } from '@/core/finance/exemption-rules';
import { courseEndsAt, referralExemptionExpiresAt } from '@/core/entity/referral-reward-rules';
import type { KorumPrismaClient } from '@/lib/prisma';
import { getOrganizationReferrals } from '@/repositories/referral-admin.repository';
import { loadFreshStudioContext } from '@/repositories/studio.repository';
import type { SessionActor } from '@/repositories/tenant-guard';
import { imposeBreachDebt } from '@/services/admin/entity-breach-debts.service';
import { decideExemptReview } from '@/services/admin/exempt-review-admin.service';
import { decideReferralExemption, ReferralExemptionError } from '@/services/admin/referral-exemptions.service';
import { loadReferralProgram, saveReferralProgram } from '@/services/admin/referral-program.service';
import { grantReferralExemption, sweepReferralExemptions } from '@/services/entity/referral-exemption.service';
import { loadReferralSettings, ReferralError, setReferrer } from '@/services/entity/referral.service';
import { publishStudioInitiative } from '@/services/panel/studio.service';
import { TEST_SCHEMA } from './test-schema';
import { createInitiative, createOrganization, createTestClient, createUser, uniqueId, verifiedSuperadmin, withAcceptedTerms } from './test-database';

/**
 * Sprint 5.25e · Exención por recomendación (decisión 84 y decisiones del promotor del 2026-12-17) contra PostgreSQL real: se concede una vez, cuando la entidad
 * recomendada publica su primera iniciativa; los motivos por los que no; el tope por curso, también con dos publicaciones a la vez; la reserva y la devolución en
 * una campaña; el final del curso; lo que puede la consola, y lo que vigila la base de datos.
 */

let db: KorumPrismaClient;
const NOW = new Date();
const PERIOD = academicYearFor(NOW);
const PROGRAM = { referralProgramActive: true, referralExemptCents: 10_000, referralRewardsPerYear: 3 };
const EXPLANATION = 'La entidad recomendada se dio de baja al poco de publicar su primera campaña.';
let saved: { referralProgramActive: boolean; referralExemptCents: number; referralRewardsPerYear: number; exemptionValidityMonths: number };

beforeAll(async () => {
  db = createTestClient();
  // La fila global puede no existir si este archivo corre solo, sobre un esquema recién migrado.
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
  saved = await db.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' }, select: { referralProgramActive: true, referralExemptCents: true, referralRewardsPerYear: true, exemptionValidityMonths: true } });
  await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { ...PROGRAM, exemptionValidityMonths: 3 } });
  await db.globalCategory.upsert({ where: { name: 'Infraestructura y Confort' }, create: { name: 'Infraestructura y Confort', icon: '🌡️', rule: 'BRACKETS', sortOrder: 1 }, update: { rule: 'BRACKETS' } });
});

afterAll(async () => {
  await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: saved });
  await db.$disconnect();
});

const setProgram = (data: Partial<typeof PROGRAM>) => db.globalConfig.update({ where: { id: 'GLOBAL' }, data });

/** Una entidad con su Dirección (una persona propia, salvo que se le pase otra). */
async function entity(overrides: Parameters<typeof createOrganization>[1] = {}, userId?: string) {
  const organization = await createOrganization(db, overrides);
  const director = userId ?? (await createUser(db)).id;
  await db.organizationMember.create({ data: { organizationId: organization.id, userId: director, role: 'DIRECTOR' } });
  return { organization, userId: director };
}

/** La entidad que recomienda, la recomendada y la recomendación; `published` deja publicada su primera iniciativa (cupos reservados). */
async function referral(options: { referrer?: Awaited<ReturnType<typeof entity>>; referred?: Awaited<ReturnType<typeof entity>>; published?: boolean } = {}) {
  const referrer = options.referrer ?? (await entity());
  const referred = options.referred ?? (await entity());
  const row = await db.entityReferral.create({ data: { referrerOrganizationId: referrer.organization.id, referredOrganizationId: referred.organization.id, source: 'SETTINGS' } });
  if (options.published ?? true) await createInitiative(db, referred.organization.id, { status: 'FUNDRAISING', quotaReservedAt: NOW });
  return { referrer, referred, id: row.id };
}

const cacheOf = async (organizationId: string) => (await db.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { referralExemptRemainingCents: true } })).referralExemptRemainingCents;
const lotsOf = (organizationId: string) => db.exemptionLot.findMany({ where: { organizationId, kind: 'REFERRAL' }, orderBy: { id: 'asc' } });
const rowOf = (id: number) => db.entityReferral.findUniqueOrThrow({ where: { id } });
const nextPeriod = (period: string) => period.split('-').map((year) => Number(year) + 1).join('-');

describe('se concede al publicar la recomendada su primera iniciativa', () => {
  it('una parte REFERRAL de 100 € con su plazo, la caché, la auditoría y el aviso a quienes firman; una sola vez', async () => {
    const { referrer, referred, id } = await referral();
    const result = await grantReferralExemption(db, referred.organization.id, NOW);
    expect(result).toMatchObject({ outcome: 'GRANTED', referralId: id, cents: 10_000 });

    const [lot] = await lotsOf(referrer.organization.id);
    const expiresAt = referralExemptionExpiresAt(NOW, PERIOD, 3);
    expect(lot).toMatchObject({ source: 'REFERRAL', period: PERIOD, grantedCents: 10_000, remainingCents: 10_000, expiredAt: null });
    expect(lot?.expiresAt.toISOString()).toBe(expiresAt.toISOString());
    expect(await cacheOf(referrer.organization.id)).toBe(10_000);
    expect(await rowOf(id)).toMatchObject({ rewardStatus: 'GRANTED', rewardPeriod: PERIOD, rewardLotId: lot?.id, rewardReason: null });
    expect(await db.auditLog.count({ where: { action: 'referral.exemption_granted', targetId: String(id) } })).toBe(1);
    const notice = await db.outboxMessage.findFirstOrThrow({ where: { templateKey: 'referral.exemptionGranted', userId: referrer.userId } });
    expect(notice.payloadJson).toEqual({ referredName: referred.organization.name, cents: 10_000, lastDay: lastValidDayOf(expiresAt) });

    // Otra publicación, el barrido o una llamada repetida no conceden otra.
    expect(await grantReferralExemption(db, referred.organization.id, NOW)).toEqual({ outcome: 'NONE' });
    expect(await lotsOf(referrer.organization.id)).toHaveLength(1);
  });

  it('sin publicar nada (un borrador) no se decide, y el barrido diario recoge la que publicó sin decidirse', async () => {
    const { referrer, referred, id } = await referral({ published: false });
    await createInitiative(db, referred.organization.id, { status: 'BUDGETING' });
    expect(await grantReferralExemption(db, referred.organization.id, NOW)).toEqual({ outcome: 'NONE' });
    expect((await rowOf(id)).rewardStatus).toBeNull();

    await createInitiative(db, referred.organization.id, { status: 'FUNDRAISING', quotaReservedAt: NOW });
    const swept = await sweepReferralExemptions(db, NOW);
    expect(swept.failed).toBe(0);
    expect(swept.decided).toBeGreaterThanOrEqual(1);
    expect((await rowOf(id)).rewardStatus).toBe('GRANTED');
    expect(await cacheOf(referrer.organization.id)).toBe(10_000);
  });

  it('con una deuda vencida (suspendida solo por ella) sí se concede; si ya no queda ninguna vencida y la suspensión sigue, cuenta como otra cualquiera', async () => {
    const admin = await createUser(db, { isSuperadmin: true });
    const { referrer, referred } = await referral();
    const closed = await createInitiative(db, referrer.organization.id, { status: 'CLOSED', format: 'BUDGET', goalCents: 100_000, raisedCents: 100_000, title: 'Excursión a la granja escuela' });
    const { actor } = await verifiedSuperadmin(db, NOW, 'debt.breach');
    await imposeBreachDebt(db, actor, referrer.organization.id, { initiativeId: closed.id, reason: 'OTHER_BREACH', amountCents: 5_000, explanation: 'La actividad anunciada no se hizo y hubo que atender las reclamaciones.', knownDebts: 0 }, NOW);
    await db.organizationSuspension.create({ data: { organizationId: referrer.organization.id, reason: 'OVERDUE_DEBT', facts: 'Deuda vencida sin pagar', hidesPublic: false, createdById: admin.id } });
    // A los 40 días la deuda ya ha vencido (30 de plazo) y sigue sin pagar: la suspensión es solo por ella.
    expect((await grantReferralExemption(db, referred.organization.id, new Date(NOW.getTime() + 40 * 86_400_000))).outcome).toBe('GRANTED');

    const noDebt = await referral();
    await db.organizationSuspension.create({ data: { organizationId: noDebt.referrer.organization.id, reason: 'OVERDUE_DEBT', facts: 'Deuda vencida sin pagar', hidesPublic: false, createdById: admin.id } });
    expect(await grantReferralExemption(db, noDebt.referred.organization.id, NOW)).toEqual({ outcome: 'NOT_GRANTED', referralId: noDebt.id, reason: 'REFERRER_SUSPENDED' });
  });
});

describe('sin premio, con su motivo y sin volver a decidirse', () => {
  const expectNotGranted = async (referredId: string, id: number, reason: string) => {
    expect(await grantReferralExemption(db, referredId, NOW)).toEqual({ outcome: 'NOT_GRANTED', referralId: id, reason });
    expect(await rowOf(id)).toMatchObject({ rewardStatus: 'NOT_GRANTED', rewardReason: reason, rewardLotId: null });
    expect(await db.auditLog.count({ where: { action: 'referral.reward_not_granted', targetId: String(id) } })).toBe(1);
  };

  it('suspendida por otro motivo, yéndose o cerrada', async () => {
    const admin = await createUser(db, { isSuperadmin: true });
    const suspended = await referral();
    await db.organizationSuspension.create({ data: { organizationId: suspended.referrer.organization.id, reason: 'KYB_DOCUMENTS', facts: 'Falta un documento', hidesPublic: false, createdById: admin.id } });
    await expectNotGranted(suspended.referred.organization.id, suspended.id, 'REFERRER_SUSPENDED');
    expect(await cacheOf(suspended.referrer.organization.id)).toBe(0);

    const leaving = await referral();
    await db.organizationExit.create({ data: { organizationId: leaving.referrer.organization.id, origin: 'ENTITY', status: 'WINDING_DOWN', requestedById: leaving.referrer.userId, requestedAt: NOW } });
    await expectNotGranted(leaving.referred.organization.id, leaving.id, 'REFERRER_LEAVING');

    const closed = await referral({ referrer: await entity({ archivedAt: NOW }) });
    await expectNotGranted(closed.referred.organization.id, closed.id, 'REFERRER_CLOSED');

    // Cerrada con el curso pasado: la decisión no le renueva los cupos (como la tarea diaria, que se salta las archivadas).
    const previous = PERIOD.split('-').map((year) => Number(year) - 1).join('-');
    const stale = await referral({ referrer: await entity({ archivedAt: NOW, quotaPeriod: previous }) });
    await expectNotGranted(stale.referred.organization.id, stale.id, 'REFERRER_CLOSED');
    expect(await db.exemptionLot.count({ where: { organizationId: stale.referrer.organization.id } })).toBe(0);
    expect((await db.organization.findUniqueOrThrow({ where: { id: stale.referrer.organization.id }, select: { quotaPeriod: true } })).quotaPeriod).toBe(previous);
    expect(await db.auditLog.count({ where: { organizationId: stale.referrer.organization.id, action: 'quota.renewed' } })).toBe(0);
  });

  it('colegio con ánimo de lucro, las mismas personas, el mismo NIF o una recomendación de vuelta', async () => {
    const forProfit = await referral({ referrer: await entity({ legalForm: 'SCHOOL_OWNER', centerOwnership: 'PRIVATE' }) });
    await expectNotGranted(forProfit.referred.organization.id, forProfit.id, 'FOR_PROFIT_SCHOOL');

    const sharedUser = await createUser(db);
    const samePeople = await referral({ referrer: await entity({}, sharedUser.id), referred: await entity({}, sharedUser.id) });
    await expectNotGranted(samePeople.referred.organization.id, samePeople.id, 'SAME_PEOPLE');

    const nif = `G${String(Date.now()).slice(-8)}`;
    const sameNif = await referral({ referrer: await entity({ cif: nif }), referred: await entity({ cif: `${nif.slice(0, 1)}-${nif.slice(1).toLowerCase()}` }) });
    await expectNotGranted(sameNif.referred.organization.id, sameNif.id, 'SAME_NIF');

    // A recomendó a B (la primera, que sí cuenta) y después B escribe que la recomendó A: la de vuelta no se premia.
    const a = await entity();
    const b = await entity();
    const first = await referral({ referrer: a, referred: b });
    const back = await referral({ referrer: b, referred: a });
    expect((await grantReferralExemption(db, b.organization.id, NOW)).outcome).toBe('GRANTED');
    expect(first.id).toBeLessThan(back.id);
    await expectNotGranted(a.organization.id, back.id, 'RECIPROCAL');
  });

  it('con el programa apagado no se premia, y al encenderlo no se vuelve a decidir', async () => {
    const off = await referral();
    await setProgram({ referralProgramActive: false });
    try {
      await expectNotGranted(off.referred.organization.id, off.id, 'PROGRAM_OFF');
    } finally {
      await setProgram({ referralProgramActive: true });
    }
    expect(await grantReferralExemption(db, off.referred.organization.id, NOW)).toEqual({ outcome: 'NONE' });
  });

  it('tope por curso: la cuarta se queda sin premio; anular una libera su plaza', async () => {
    const referrer = await entity();
    const granted = [];
    for (let index = 0; index < 3; index += 1) {
      const row = await referral({ referrer });
      expect((await grantReferralExemption(db, row.referred.organization.id, NOW)).outcome).toBe('GRANTED');
      granted.push(row);
    }
    expect(await cacheOf(referrer.organization.id)).toBe(30_000);
    const fourth = await referral({ referrer });
    await expectNotGranted(fourth.referred.organization.id, fourth.id, 'YEAR_CAP');

    const { actor } = await verifiedSuperadmin(db, NOW, 'referral_exemption.decide');
    await decideReferralExemption(db, actor, granted[0]!.id, { action: 'CANCEL', explanation: EXPLANATION }, NOW);
    const fifth = await referral({ referrer });
    expect((await grantReferralExemption(db, fifth.referred.organization.id, NOW)).outcome).toBe('GRANTED');
    expect(await cacheOf(referrer.organization.id)).toBe(30_000);
  });

  it('en las dos horas del cambio de curso no se decide (ni con el tope del curso que acaba): ya en el curso nuevo, se concede en él', async () => {
    const referrer = await entity();
    for (let index = 0; index < 3; index += 1) {
      const row = await referral({ referrer });
      expect((await grantReferralExemption(db, row.referred.organization.id, NOW)).outcome).toBe('GRANTED');
    }
    const fourth = await referral({ referrer });
    const end = courseEndsAt(PERIOD);
    expect(await grantReferralExemption(db, fourth.referred.organization.id, new Date(end.getTime() + 60 * 60_000))).toEqual({ outcome: 'RETRY' });
    expect((await rowOf(fourth.id)).rewardStatus).toBeNull();
    expect(await grantReferralExemption(db, fourth.referred.organization.id, new Date(end.getTime() + 5 * 60 * 60_000))).toMatchObject({ outcome: 'GRANTED' });
    expect(await rowOf(fourth.id)).toMatchObject({ rewardStatus: 'GRANTED', rewardPeriod: nextPeriod(PERIOD) });
  });

  it('dos publicaciones a la vez no pasan del tope', async () => {
    await setProgram({ referralRewardsPerYear: 1 });
    try {
      const referrer = await entity();
      const one = await referral({ referrer });
      const other = await referral({ referrer });
      const results = await Promise.all([one, other].map((row) => grantReferralExemption(db, row.referred.organization.id, NOW)));
      expect(results.map((result) => result.outcome).sort()).toEqual(['GRANTED', 'NOT_GRANTED']);
      expect(await lotsOf(referrer.organization.id)).toHaveLength(1);
      expect(await cacheOf(referrer.organization.id)).toBe(10_000);
    } finally {
      await setProgram({ referralRewardsPerYear: 3 });
    }
  });
});

describe('en una campaña y al cambiar de curso', () => {
  it('se reserva al publicar, se devuelve al cancelar y no se usa más de lo que hay', async () => {
    const { referrer, referred } = await referral();
    await grantReferralExemption(db, referred.organization.id, NOW);
    const organizationId = referrer.organization.id;
    await db.organization.update({ where: { id: organizationId }, data: { exemptRemainingCents: 0, medalGrantAvailableCents: 0 } });

    const tooMuch = await createInitiative(db, organizationId, { status: 'BUDGETING', format: 'BUDGET', referralExemptAppliedCents: 12_000 });
    await expect(reserveInitiativeQuotas(db, tooMuch.id, NOW)).rejects.toBeInstanceOf(InsufficientQuotaError);
    expect(await cacheOf(organizationId)).toBe(10_000);

    const campaign = await createInitiative(db, organizationId, { status: 'BUDGETING', format: 'BUDGET', referralExemptAppliedCents: 6_000 });
    expect(await reserveInitiativeQuotas(db, campaign.id, NOW)).toEqual({ reserved: true });
    expect(await cacheOf(organizationId)).toBe(4_000);
    expect((await lotsOf(organizationId))[0]?.remainingCents).toBe(4_000);
    expect((await db.initiative.findUniqueOrThrow({ where: { id: campaign.id } })).quotaReservedReferralCents).toBe(6_000);

    // Usada en parte, la consola ya no la cambia ni la anula.
    const { actor } = await verifiedSuperadmin(db, NOW, 'referral_exemption.decide');
    const referralId = (await db.entityReferral.findFirstOrThrow({ where: { referrerOrganizationId: organizationId } })).id;
    await expect(decideReferralExemption(db, actor, referralId, { action: 'CANCEL', explanation: EXPLANATION }, NOW)).rejects.toMatchObject({ reason: 'NOT_EDITABLE' });

    await db.initiative.update({ where: { id: campaign.id }, data: { status: 'CANCELLED' } });
    expect((await releaseInitiativeQuotas(db, campaign.id, NOW)).released).toBe(true);
    expect(await cacheOf(organizationId)).toBe(10_000);
    expect((await lotsOf(organizationId))[0]?.remainingCents).toBe(10_000);
  });

  it('el curso nuevo la cierra con las demás y la caché vuelve a 0', async () => {
    const { referrer, referred } = await referral();
    await grantReferralExemption(db, referred.organization.id, NOW);
    const later = new Date(NOW.getTime() + 366 * 24 * 60 * 60 * 1000);
    expect(await renewOrganizationQuotas(db, referrer.organization.id, nextPeriod(PERIOD), later)).toEqual({ renewed: true });
    expect(await cacheOf(referrer.organization.id)).toBe(0);
    const [lot] = await lotsOf(referrer.organization.id);
    expect(lot).toMatchObject({ remainingCents: 0, expiredCents: 10_000 });
    expect(lot?.expiredAt).not.toBeNull();
  });
});

describe('la consola', () => {
  it('cambia el importe de una sin usar y la anula, con auditoría y aviso; lo demás se rechaza', async () => {
    const { referrer, referred, id } = await referral();
    await grantReferralExemption(db, referred.organization.id, NOW);
    const { actor } = await verifiedSuperadmin(db, NOW, 'referral_exemption.decide');
    const organizationId = referrer.organization.id;
    const reason = (raw: unknown, referralId = id) => decideReferralExemption(db, actor, referralId, raw, NOW).then(() => 'OK', (error: unknown) => (error instanceof ReferralExemptionError ? error.reason : Promise.reject(error)));

    expect(await reason({ action: 'CHANGE', cents: 15_000, explanation: 'corta' })).toBe('INVALID');
    expect(await reason({ action: 'CHANGE', cents: 15_000, explanation: 'Escribid a persona@ejemplo.es para cualquier duda sobre esto.' })).toBe('INVALID');
    expect(await reason({ action: 'CHANGE', cents: 2_000_000, explanation: EXPLANATION })).toBe('INVALID');
    expect(await reason({ action: 'CHANGE', cents: 10_000, explanation: EXPLANATION })).toBe('SAME_AMOUNT');
    expect(await reason({ action: 'CANCEL', explanation: EXPLANATION }, 999_999_999)).toBe('NOT_FOUND');

    expect(await decideReferralExemption(db, actor, id, { action: 'CHANGE', cents: 15_000, explanation: EXPLANATION }, NOW)).toEqual({ action: 'CHANGE', cents: 15_000 });
    expect((await lotsOf(organizationId))[0]).toMatchObject({ grantedCents: 15_000, remainingCents: 15_000 });
    expect(await cacheOf(organizationId)).toBe(15_000);
    expect(await db.auditLog.findFirstOrThrow({ where: { action: 'referral.exemption_changed', targetId: String(id) } })).toMatchObject({ actorUserId: actor.userId });
    expect(await db.outboxMessage.count({ where: { templateKey: 'referral.exemptionChanged', userId: referrer.userId } })).toBe(1);

    expect(await decideReferralExemption(db, actor, id, { action: 'CANCEL', explanation: EXPLANATION }, NOW)).toEqual({ action: 'CANCEL', cents: 0 });
    expect(await rowOf(id)).toMatchObject({ rewardStatus: 'CANCELLED' });
    expect((await lotsOf(organizationId))[0]).toMatchObject({ remainingCents: 0, expiredCents: 0 });
    expect(await cacheOf(organizationId)).toBe(0);
    expect(await db.outboxMessage.count({ where: { templateKey: 'referral.exemptionCancelled', userId: referrer.userId } })).toBe(1);
    expect(await reason({ action: 'CANCEL', explanation: EXPLANATION })).toBe('NOT_EDITABLE');

    // La ficha 360º la enseña anulada, y el panel de la entidad también.
    const superadmin: SessionActor = { kind: 'user', userId: actor.userId, isSuperadmin: true, memberships: [], secondFactor: true };
    const [row] = (await getOrganizationReferrals(db, superadmin, organizationId, NOW)).referred;
    expect(row?.reward).toMatchObject({ state: 'CANCELLED', grantedCents: 15_000, availableCents: 0, editable: false });
    const signer: SessionActor = { kind: 'user', userId: referrer.userId, isSuperadmin: false, memberships: [{ organizationId, role: 'DIRECTOR' }], secondFactor: true };
    expect((await loadReferralSettings(db, signer, organizationId)).reward.referred).toEqual([{ name: referred.organization.name, state: 'CANCELLED', reason: null, cents: 0, lastDay: null, leftCents: 0, usage: null }]);
  });

  it('la ficha 360º enseña lo concedido, lo usado y lo que queda', async () => {
    const { referrer, referred } = await referral();
    await grantReferralExemption(db, referred.organization.id, NOW);
    await db.organization.update({ where: { id: referrer.organization.id }, data: { exemptRemainingCents: 0, medalGrantAvailableCents: 0 } });
    const campaign = await createInitiative(db, referrer.organization.id, { status: 'BUDGETING', format: 'BUDGET', referralExemptAppliedCents: 2_500 });
    await reserveInitiativeQuotas(db, campaign.id, NOW);
    const admin = await createUser(db, { isSuperadmin: true });
    const superadmin: SessionActor = { kind: 'user', userId: admin.id, isSuperadmin: true, memberships: [], secondFactor: true };
    const [row] = (await getOrganizationReferrals(db, superadmin, referrer.organization.id, NOW)).referred;
    expect(row?.reward).toMatchObject({ state: 'GRANTED', grantedCents: 10_000, usedCents: 2_500, availableCents: 7_500, expiredCents: 0, editable: false });
    // El panel de la entidad dice lo que queda, no solo lo concedido.
    const signer: SessionActor = { kind: 'user', userId: referrer.userId, isSuperadmin: false, memberships: [{ organizationId: referrer.organization.id, role: 'DIRECTOR' }], secondFactor: true };
    expect((await loadReferralSettings(db, signer, referrer.organization.id)).reward.referred[0]).toMatchObject({ state: 'GRANTED', cents: 10_000, leftCents: 7_500, usage: 'PARTIAL' });
  });

  it('el panel no enseña por su nombre un alta sin verificar que aún no ha publicado: sí la verificada y las ya decididas', async () => {
    const referrer = await entity();
    const unverified = await referral({ referrer, referred: await entity({ kybStatus: 'PENDING', name: 'Alta sin verificar' }), published: false });
    const verified = await referral({ referrer, referred: await entity({ kybStatus: 'VERIFIED', name: 'Club verificado' }), published: false });
    const signer: SessionActor = { kind: 'user', userId: referrer.userId, isSuperadmin: false, memberships: [{ organizationId: referrer.organization.id, role: 'DIRECTOR' }], secondFactor: true };
    const names = (await loadReferralSettings(db, signer, referrer.organization.id)).reward.referred.map((row) => row.name);
    expect(names).toContain(verified.referred.organization.name);
    expect(names).not.toContain(unverified.referred.organization.name);
  });

  it('el programa del motor de reglas: guarda, no pisa lo guardado por otra persona y audita', async () => {
    const { actor } = await verifiedSuperadmin(db, NOW, 'rules.referral_program_update');
    const before = await loadReferralProgram(db);
    try {
      const program = { active: true, cents: 15_000, perYear: 5 };
      await expect(saveReferralProgram(db, actor, { program, expected: { ...before, cents: before.cents + 1 } }, NOW)).rejects.toMatchObject({ reason: 'STALE' });
      expect(await saveReferralProgram(db, actor, { program, expected: before }, NOW)).toBe(true);
      expect(await loadReferralProgram(db)).toEqual(program);
      expect(await saveReferralProgram(db, actor, { program, expected: program }, NOW)).toBe(false);
      expect(await db.auditLog.count({ where: { action: 'rules.referral_program_updated', actorUserId: actor.userId } })).toBe(1);
      await expect(saveReferralProgram(db, actor, { program: { ...program, perYear: 0 }, expected: program }, NOW)).rejects.toMatchObject({ reason: 'INVALID' });
    } finally {
      await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: PROGRAM });
    }
  });
});

describe('el código de recomendación y la base de datos', () => {
  it('cada entidad prueba como mucho 10 códigos por hora (N162)', async () => {
    const target = await entity();
    const signer: SessionActor = { kind: 'user', userId: target.userId, isSuperadmin: false, memberships: [{ organizationId: target.organization.id, role: 'DIRECTOR' }], secondFactor: true };
    const attempt = () => setReferrer(db, signer, target.organization.id, 'REC-ZZZZZZ', NOW).then(() => 'OK', (error: unknown) => (error instanceof ReferralError ? error.reason : Promise.reject(error)));
    for (let index = 0; index < 10; index += 1) expect(await attempt()).toBe('UNKNOWN_CODE');
    expect(await attempt()).toBe('RATE_LIMITED');
  });

  it('el premio se decide una vez, solo pasa de concedido a anulado y su parte es REFERRAL de quien recomendó', async () => {
    const { referrer, referred, id } = await referral();
    const sql = (statement: string) => db.$executeRawUnsafe(statement);
    const referralTable = `"${TEST_SCHEMA}"."EntityReferral"`;
    const lotTable = `"${TEST_SCHEMA}"."ExemptionLot"`;

    // Nace sin premio y no se le pone una parte de otra entidad ni de otro tipo.
    const foreign = await createOrganization(db);
    // Con SQL directo: Prisma traduce el error de la base como una clave foránea y pierde su mensaje.
    const other = await createOrganization(db);
    await expect(sql(`INSERT INTO ${referralTable} ("referrerOrganizationId", "referredOrganizationId", source, "rewardStatus", "rewardReason", "rewardDecidedAt") VALUES ('${foreign.id}', '${other.id}', 'SETTINGS', 'NOT_GRANTED', 'YEAR_CAP', now())`)).rejects.toThrow(/KORUM_REFERRAL_REWARD/);
    const defaultLot = await db.exemptionLot.create({ data: { organizationId: referrer.organization.id, kind: 'DEFAULT', source: 'ENTITY_SIGNUP', grantedCents: 100, remainingCents: 100, startsAt: NOW, expiresAt: new Date(NOW.getTime() + 86_400_000) } });
    await expect(sql(`UPDATE ${referralTable} SET "rewardStatus" = 'GRANTED', "rewardDecidedAt" = now(), "rewardPeriod" = '${PERIOD}', "rewardLotId" = ${defaultLot.id} WHERE id = ${id}`)).rejects.toThrow(/KORUM_REFERRAL_REWARD/);

    await grantReferralExemption(db, referred.organization.id, NOW);
    const [lot] = await lotsOf(referrer.organization.id);
    await expect(sql(`UPDATE ${referralTable} SET "rewardStatus" = 'NOT_GRANTED', "rewardReason" = 'YEAR_CAP', "rewardLotId" = NULL, "rewardPeriod" = NULL WHERE id = ${id}`)).rejects.toThrow(/KORUM_REFERRAL_REWARD/);
    await expect(sql(`UPDATE ${referralTable} SET "rewardPeriod" = '1999-2000' WHERE id = ${id}`)).rejects.toThrow(/KORUM_REFERRAL_REWARD/);

    // La parte: su tipo y su origen van juntos, no cambian y no pasa de 10.000 €.
    await expect(sql(`UPDATE ${lotTable} SET "kind" = 'DEFAULT' WHERE id = ${lot!.id}`)).rejects.toThrow(/KORUM_REFERRAL_LOT/);
    await expect(db.exemptionLot.create({ data: { organizationId: referrer.organization.id, kind: 'REFERRAL', source: 'COURSE_RENEWAL', grantedCents: 100, remainingCents: 100, startsAt: NOW, expiresAt: NOW } })).rejects.toThrow(/KORUM_REFERRAL_LOT/);
    await expect(db.exemptionLot.create({ data: { organizationId: referrer.organization.id, kind: 'REFERRAL', source: 'REFERRAL', grantedCents: 1_000_001, remainingCents: 1_000_001, startsAt: NOW, expiresAt: NOW } })).rejects.toThrow(/KORUM_REFERRAL_LOT/);
    // Y la parte de un premio no se borra mientras la recomendación la cite.
    await expect(sql(`DELETE FROM ${lotTable} WHERE id = ${lot!.id}`)).rejects.toThrow();
  });
});

describe('en el Estudio, como lo hace una entidad', () => {
  type Signer = Extract<SessionActor, { kind: 'user' }>;
  /** Entidad verificada con tarifa propia sin exento del curso (así solo cuenta la recomendación), su Dirección y una categoría al 0 % propia. */
  async function studioEntity() {
    const organization = await createOrganization(db, { kybStatus: 'VERIFIED', customRules: true, exemptRemainingCents: 0, exemptLimitCents: 0, medalGrantAvailableCents: 0 });
    const user = await createUser(db, { twoFactorEnabled: true });
    await db.organizationMember.create({ data: { organizationId: organization.id, userId: user.id, role: 'DIRECTOR' } });
    const exempt = uniqueId('Colonias');
    await db.organizationCategory.create({ data: { organizationId: organization.id, name: exempt, rule: 'EXEMPT' } });
    const director: Signer = { kind: 'user', userId: user.id, isSuperadmin: false, memberships: [{ organizationId: organization.id, role: 'DIRECTOR' }], secondFactor: true };
    return { organization, userId: user.id, director, exempt };
  }
  const budget = (overrides: Partial<StudioDraft> = {}): StudioDraft => ({
    ...blankStudioDraft('BUDGET', 'SCHOOL', defaultCloseOn(new Date(), 30)),
    title: 'Aulas más frescas',
    description: 'Ventilación para las aulas',
    category: 'Infraestructura y Confort',
    costMatCents: 250_000,
    costInstCents: 0,
    rewardText: 'Tarde de cine',
    ...overrides
  });
  async function publish(organizationId: string, director: Signer, draft: StudioDraft, extra: Record<string, unknown> = {}) {
    const context = await loadFreshStudioContext(db, organizationId, new Date());
    const board = computeStudioBoard(context, draft);
    const payload = await withAcceptedTerms(db, organizationId, { draft, expectedGoalCents: board.goalCents, ...extra });
    return { board, outcome: await publishStudioInitiative(db, director, organizationId, payload) };
  }

  it('la recomendada publica y se concede sola; la que recomendó la usa en su línea, la meta cuadra y vuelve al cancelar', async () => {
    const referrer = await studioEntity();
    const referred = await studioEntity();
    const row = await db.entityReferral.create({ data: { referrerOrganizationId: referrer.organization.id, referredOrganizationId: referred.organization.id, source: 'SETTINGS' } });

    // La recomendada publica su primera campaña: al confirmarse, la que la recomendó recibe su exención sin que nadie la pida.
    expect((await publish(referred.organization.id, referred.director, budget())).outcome).toMatchObject({ published: true });
    expect(await rowOf(row.id)).toMatchObject({ rewardStatus: 'GRANTED' });
    expect(await cacheOf(referrer.organization.id)).toBe(10_000);

    // La que recomendó publica: la pizarra enseña su línea y la publicación la reserva.
    const { board, outcome } = await publish(referrer.organization.id, referrer.director, budget({ title: 'Toldos para el patio' }));
    expect(outcome).toMatchObject({ published: true });
    if (board.kind !== 'BUDGET') throw new Error('Se esperaba una pizarra de presupuesto.');
    expect(board.referralExemptCents).toBe(10_000);
    expect(board.referralSavedCents).toBeGreaterThan(0);
    expect(board.netCents + board.bracketFeeCents + board.maintFeeCents + board.gatewayFeeCents).toBe(board.goalCents);
    const initiativeId = (outcome as { initiativeId: number }).initiativeId;
    const stored = await db.initiative.findUniqueOrThrow({ where: { id: initiativeId } });
    expect(stored).toMatchObject({ referralExemptAppliedCents: 10_000, quotaReservedReferralCents: 10_000, goalCents: board.goalCents });
    const lines = calculatePublicBreakdown4Lines(stored);
    expect(lines.line1ProviderCents + lines.line2InstallCents + lines.line3ContingencyCents + lines.line4EscrowAndGuaranteeCents).toBe(stored.goalCents);
    expect(await cacheOf(referrer.organization.id)).toBe(0);
    expect((await lotsOf(referrer.organization.id))[0]?.remainingCents).toBe(0);

    await db.initiative.update({ where: { id: initiativeId }, data: { status: 'CANCELLED' } });
    expect((await releaseInitiativeQuotas(db, initiativeId, new Date())).released).toBe(true);
    expect(await cacheOf(referrer.organization.id)).toBe(10_000);
    expect((await lotsOf(referrer.organization.id))[0]?.remainingCents).toBe(10_000);
  });

  it('también cuando la primera iniciativa de la recomendada se publica tras la revisión al 0 %', async () => {
    const referrer = await studioEntity();
    const referred = await studioEntity();
    const row = await db.entityReferral.create({ data: { referrerOrganizationId: referrer.organization.id, referredOrganizationId: referred.organization.id, source: 'SETTINGS' } });
    const draft = budget({
      category: referred.exempt,
      title: 'Colonias de cuarto',
      description: 'Tres días de colonias en la sierra con todo el curso',
      costMatCents: 120_000,
      exemptPurpose: { type: 'TRIP_OR_CAMP', payeeName: 'Albergue Sierra Azul', activityOn: madridIsoDate(new Date(Date.now() + 40 * 86_400_000)) }
    });
    const sent = await publish(referred.organization.id, referred.director, draft, { exemptCommitment: true });
    expect(sent.outcome).toMatchObject({ published: false });
    expect((await rowOf(row.id)).rewardStatus).toBeNull();

    const { actor } = await verifiedSuperadmin(db);
    const review = await db.exemptCampaignReview.findFirstOrThrow({ where: { initiativeId: (sent.outcome as { initiativeId: number }).initiativeId, status: 'PENDING' } });
    expect(await decideExemptReview(db, actor, review.id, { decision: 'APPROVE' })).toMatchObject({ decision: 'APPROVED', outcome: { published: true } });
    expect(await rowOf(row.id)).toMatchObject({ rewardStatus: 'GRANTED' });
  });
});
