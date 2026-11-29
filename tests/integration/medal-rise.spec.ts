import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { academicYearFor } from '@/core/finance/academic-year';
import { releaseInitiativeQuotas, reserveInitiativeQuotas } from '@/core/finance/quota-reservation';
import { countCampaignForMedal } from '@/core/medals/medal-count';
import { inTransaction } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { shiftCourse } from '@/seed/seed-clock';
import { closeInitiativeAfterPayout } from '@/services/payments/campaign-close';
import { createInitiative, createOrganization, createTestClient, createUser, currentCourse } from './test-database';

/**
 * Sprint 5.18a · Medallas que suben solas (QA-FIN12, decisiones 132 a 134) contra PostgreSQL real: una campaña con presupuesto cuenta al terminar de liquidarse,
 * una sola vez y en el curso vigente; la entidad sube de nivel con la diferencia de beca, aviso y auditoría; el nivel no baja; las entradas no cuentan; «beca
 * usada en …» sigue a las reservas; y una reserva de beca a la vez que una subida no pierde ni gasta dos veces ningún céntimo.
 */

const TIERS = [
  { key: 'bronze', name: 'Bronce', icon: '🥉', rank: 1, campaignsRequired: 1, grantCents: 50_000 },
  { key: 'silver', name: 'Plata', icon: '🥈', rank: 2, campaignsRequired: 2, grantCents: 100_000 },
  { key: 'gold', name: 'Oro', icon: '🥇', rank: 3, campaignsRequired: 3, grantCents: 200_000 }
];

let db: KorumPrismaClient;
const created: string[] = [];

beforeAll(async () => {
  db = createTestClient();
  for (const tier of TIERS) await db.medalTierConfig.upsert({ where: { key: tier.key }, create: tier, update: tier });
});

afterAll(async () => {
  await db.outboxMessage.deleteMany({ where: { organizationId: { in: created }, status: 'PENDING' } });
  await db.$disconnect();
});

async function entity(overrides: Parameters<typeof createOrganization>[1] = {}) {
  const organization = await createOrganization(db, { quotaPeriod: currentCourse(), ...overrides });
  created.push(organization.id);
  const director = await createUser(db);
  await db.organizationMember.create({ data: { organizationId: organization.id, userId: director.id, role: 'DIRECTOR' } });
  return { organization, director };
}

/** Una campaña lista para cerrarse al terminar de enviarse su liquidación (`GOAL_REACHED`). */
const reachedCampaign = (organizationId: string, overrides: Parameters<typeof createInitiative>[2] = {}) =>
  createInitiative(db, organizationId, { status: 'GOAL_REACHED', format: 'BUDGET', goalCents: 300_000, raisedCents: 300_000, ...overrides });

/** Lo que hace la liquidación al terminar de enviarse, en su propia transacción. */
const payoutSent = (initiative: { id: number; organizationId: string }, now = new Date()) =>
  inTransaction(db, (tx) => closeInitiativeAfterPayout(tx, { payoutId: 1, initiativeId: initiative.id, organizationId: initiative.organizationId, netPaidCents: 250_000, destinationType: 'ORGANIZATION' }, now));

const medalOf = (id: string) =>
  db.organization.findUniqueOrThrow({
    where: { id },
    select: { medalRank: true, completedThisYear: true, completedHistorical: true, medalGrantAvailableCents: true, medalGrantCourseCents: true, medalGrantUsedInTitle: true, medalRankReachedAt: true, quotaPeriod: true }
  });
const auditsOf = (organizationId: string, action: string) => db.auditLog.findMany({ where: { organizationId, action }, orderBy: { id: 'asc' } });

describe('QA-FIN12 · una campaña cuenta al liquidarse y la medalla sube sola', () => {
  it('la primera campaña liquidada da Bronce con su beca entera, aviso a quienes firman y auditoría; repetir el cierre no cuenta dos veces', async () => {
    const { organization, director } = await entity();
    const initiative = await reachedCampaign(organization.id);
    const now = new Date();

    expect(await payoutSent(initiative, now)).toBe(true);
    const after = await medalOf(organization.id);
    expect(after).toMatchObject({ medalRank: 1, completedThisYear: 1, completedHistorical: 1, medalGrantAvailableCents: 50_000, medalGrantCourseCents: 50_000 });
    expect(after.medalRankReachedAt?.getTime()).toBe(now.getTime());
    expect(await db.initiative.findUniqueOrThrow({ where: { id: initiative.id }, select: { status: true, medalCountedAt: true, medalCountedPeriod: true } })).toEqual({
      status: 'CLOSED',
      medalCountedAt: now,
      medalCountedPeriod: currentCourse(now)
    });

    const [counted] = await auditsOf(organization.id, 'medal.campaign_counted');
    expect(counted?.metadataJson).toEqual({ initiativeId: initiative.id, period: currentCourse(now), completedThisYear: 1 });
    const [levelUp] = await auditsOf(organization.id, 'medal.level_up');
    // Desde el Sprint 5.18a2 la subida anota también la parte de la beca nueva, con su plazo.
    expect(levelUp?.metadataJson).toEqual({ fromRank: 0, toRank: 1, grantCents: 50_000, period: currentCourse(now), completedThisYear: 1, initiativeId: initiative.id, lotId: expect.any(Number), expiresAt: expect.any(String) });
    const notice = await db.outboxMessage.findFirstOrThrow({ where: { organizationId: organization.id, templateKey: 'medal.levelUp' } });
    expect(notice.userId).toBe(director.id);
    expect(notice.payloadJson).toEqual({ rank: 1, grantCents: 50_000, availableCents: 50_000, campaigns: 1, period: currentCourse(now), grantLastDay: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });

    // Otra vuelta del mismo cierre (o del recuento) no cambia nada.
    expect(await payoutSent(initiative)).toBe(false);
    expect(await countCampaignForMedal(db, initiative, new Date())).toEqual({ counted: false });
    expect(await medalOf(organization.id)).toMatchObject({ medalRank: 1, completedThisYear: 1, completedHistorical: 1, medalGrantAvailableCents: 50_000, medalGrantCourseCents: 50_000 });
    expect(await auditsOf(organization.id, 'medal.campaign_counted')).toHaveLength(1);
  });

  it('al subir a Plata con beca ya usada en parte, suma solo la diferencia y conserva la reserva (decisión 134)', async () => {
    const { organization } = await entity({ medalRank: 1, completedThisYear: 1, completedHistorical: 4, medalGrantAvailableCents: 50_000, medalGrantCourseCents: 50_000 });
    // Una campaña publicada se queda 30.000 € de la beca de Bronce: quedan 20.000 €.
    const holder = await createInitiative(db, organization.id, { title: 'Pizarras digitales', medalExemptAppliedCents: 30_000, medalRankApplied: 1 });
    await reserveInitiativeQuotas(db, holder.id);
    expect(await medalOf(organization.id)).toMatchObject({ medalGrantAvailableCents: 20_000, medalGrantUsedInTitle: 'Pizarras digitales' });

    await payoutSent(await reachedCampaign(organization.id));
    // 20.000 € que quedaban + 50.000 € de diferencia (1.000 − 500): en el curso, 1.000 € como mucho, la beca de Plata.
    expect(await medalOf(organization.id)).toMatchObject({ medalRank: 2, completedThisYear: 2, completedHistorical: 5, medalGrantAvailableCents: 70_000, medalGrantCourseCents: 100_000, medalGrantUsedInTitle: 'Pizarras digitales' });

    // Si la campaña que usaba la beca se cancela, su parte vuelve y la cabecera deja de decir que está usada.
    expect(await releaseInitiativeQuotas(db, holder.id)).toEqual({ released: true, credited: true });
    expect(await medalOf(organization.id)).toMatchObject({ medalGrantAvailableCents: 100_000, medalGrantUsedInTitle: null });
  });

  it('una campaña que no sube de nivel suma a los contadores sin aviso de medalla, y el nivel nunca baja (decisión 133)', async () => {
    const { organization } = await entity({ medalRank: 3, completedThisYear: 0, completedHistorical: 14, medalGrantAvailableCents: 200_000, medalGrantCourseCents: 200_000 });
    await payoutSent(await reachedCampaign(organization.id));
    expect(await medalOf(organization.id)).toMatchObject({ medalRank: 3, completedThisYear: 1, completedHistorical: 15, medalGrantAvailableCents: 200_000, medalRankReachedAt: null });
    expect(await auditsOf(organization.id, 'medal.level_up')).toHaveLength(0);
    expect(await db.outboxMessage.count({ where: { organizationId: organization.id, templateKey: 'medal.levelUp' } })).toBe(0);
  });

  it('las entradas y los vales no cuentan para la medalla (la beca solo sirve en campañas)', async () => {
    const { organization } = await entity();
    const event = await reachedCampaign(organization.id, { format: 'TICKETING', ticketSubtype: 'EVENT' });
    expect(await payoutSent(event)).toBe(true);
    expect(await medalOf(organization.id)).toMatchObject({ medalRank: 0, completedThisYear: 0, completedHistorical: 0 });
    expect((await db.initiative.findUniqueOrThrow({ where: { id: event.id }, select: { medalCountedAt: true } })).medalCountedAt).toBeNull();
  });

  it('una campaña liquidada al empezar el curso cuenta en el curso nuevo: primero se renuevan los cupos', async () => {
    const now = new Date();
    const previous = shiftCourse(academicYearFor(now), -1);
    const { organization } = await entity({ quotaPeriod: previous, medalRank: 1, completedThisYear: 5, completedHistorical: 5, medalGrantAvailableCents: 0, medalGrantCourseCents: 50_000 });
    const initiative = await reachedCampaign(organization.id, { academicYear: previous });
    await payoutSent(initiative, now);

    // La renovación repone la beca de Bronce (500 €) y pone el curso a 0; la campaña es la primera del curso nuevo y no basta para Plata.
    expect(await medalOf(organization.id)).toMatchObject({ quotaPeriod: academicYearFor(now), medalRank: 1, completedThisYear: 1, completedHistorical: 6, medalGrantAvailableCents: 50_000, medalGrantCourseCents: 50_000 });
    expect((await db.initiative.findUniqueOrThrow({ where: { id: initiative.id }, select: { medalCountedPeriod: true } })).medalCountedPeriod).toBe(academicYearFor(now));
  });

  it('si la consola cambia la beca del nivel anterior a mitad de curso, la subida da lo que falta sobre lo recibido de verdad (auditoría financiera del 5.18a)', async () => {
    const bronze = TIERS[0]!;
    for (const grantCents of [20_000, 80_000]) {
      await db.medalTierConfig.update({ where: { key: 'bronze' }, data: { grantCents } });
      try {
        // Recibió 500 € de Bronce en la renovación y los gastó; después la consola pone Bronce a 200 € (o a 800 €) y deja Plata en 1.000 €.
        const { organization } = await entity({ medalRank: 1, completedThisYear: 1, completedHistorical: 1, medalGrantAvailableCents: 0, medalGrantCourseCents: 50_000 });
        await payoutSent(await reachedCampaign(organization.id));
        // En los dos casos, 500 € más: en el curso, la beca de Plata y ni un céntimo más ni menos.
        expect(await medalOf(organization.id)).toMatchObject({ medalRank: 2, medalGrantAvailableCents: 50_000, medalGrantCourseCents: 100_000 });
      } finally {
        await db.medalTierConfig.update({ where: { key: 'bronze' }, data: { grantCents: bronze.grantCents } });
      }
    }
  });

  it('una entidad que salta dos niveles de golpe recibe la diferencia con el que tenía, no las dos becas', async () => {
    await db.medalTierConfig.update({ where: { key: 'gold' }, data: { campaignsRequired: 2 } });
    try {
      const { organization } = await entity({ medalRank: 1, completedThisYear: 1, completedHistorical: 1, medalGrantAvailableCents: 0, medalGrantCourseCents: 50_000 });
      await payoutSent(await reachedCampaign(organization.id));
      expect(await medalOf(organization.id)).toMatchObject({ medalRank: 3, completedThisYear: 2, medalGrantAvailableCents: 150_000 });
    } finally {
      await db.medalTierConfig.update({ where: { key: 'gold' }, data: { campaignsRequired: 3 } });
    }
  });

  it('una reserva de beca a la vez que la subida de nivel: ningún céntimo se pierde ni se gasta dos veces', async () => {
    const { organization } = await entity({ medalRank: 1, completedThisYear: 1, completedHistorical: 1, medalGrantAvailableCents: 50_000, medalGrantCourseCents: 50_000 });
    const publishing = await createInitiative(db, organization.id, { title: 'Material de música', medalExemptAppliedCents: 50_000, medalRankApplied: 1 });
    const closing = await reachedCampaign(organization.id);

    const [reservation, closed] = await Promise.allSettled([reserveInitiativeQuotas(db, publishing.id), payoutSent(closing)]);
    expect(closed).toEqual({ status: 'fulfilled', value: true });
    expect(reservation).toEqual({ status: 'fulfilled', value: { reserved: true } });
    // 500 € de Bronce − 500 € reservados + 500 € de diferencia por subir a Plata.
    expect(await medalOf(organization.id)).toMatchObject({ medalRank: 2, completedThisYear: 2, medalGrantAvailableCents: 50_000, medalGrantUsedInTitle: 'Material de música' });
  });
});
