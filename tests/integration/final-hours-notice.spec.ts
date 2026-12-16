import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { KorumPrismaClient } from '@/lib/prisma';
import { FINAL_HOURS_TEMPLATE, queueDueFinalHoursNotices } from '@/services/notifications/final-hours-notices';
import { runSupporterBroadcasts } from '@/services/notifications/supporter-broadcast';
import { MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { handlePaymentWebhook } from '@/services/payments/paycomet-webhook.service';
import { createInitiative, createOrganization, createTestClient, createUser, TEST_HMAC_SECRET, uniqueId } from './test-database';

/**
 * Sprint 5.25a · Aviso de las últimas 72 horas a quien ya aportó (R-07, decisión 82). La tarea diaria deja una difusión por campaña y se reparte con el
 * mecanismo de siempre: una vez por persona, solo a quien donó, nunca a quien no aportó, y sin repetirse al volver a correr. Una campaña por debajo del 50 %,
 * fuera de las 72 horas o suspendida no avisa; si al repartir ya llegó a la meta, el aviso se descarta.
 */

const secrets = { accountCode: 'KORUMOCK', terminal: '1', password: 'contraseña-de-integración-72-horas' };
const HOUR = 3_600_000;
let db: KorumPrismaClient;
let mock: MockPaycometProvider;
const created: string[] = [];
/** Campañas con lo recaudado puesto a mano (sin asientos) y suspensiones de esta prueba: se cierran al terminar para no tocar las de otros archivos. */
const fakeRaised: number[] = [];
const suspensions: number[] = [];
let lifter = '';

beforeAll(async () => {
  db = createTestClient();
  mock = new MockPaycometProvider({ secrets });
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
});

afterAll(async () => {
  await db.organizationSuspension.updateMany({ where: { id: { in: suspensions } }, data: { liftedAt: new Date(), liftedById: lifter, liftNote: 'Fin de la prueba de integración' } });
  await db.initiative.updateMany({ where: { id: { in: fakeRaised } }, data: { status: 'CANCELLED', raisedCents: 0 } });
  await db.outboxMessage.deleteMany({ where: { organizationId: { in: created }, status: 'PENDING' } });
  await db.$disconnect();
});

async function organization() {
  const row = await createOrganization(db, { paycometSplitId: uniqueId('split'), kybStatus: 'VERIFIED' });
  created.push(row.id);
  return row;
}

async function paid(organizationId: string, initiativeId: number, amountCents: number, who: { guestEmail?: string; userId?: string; locale?: 'es' | 'ca' | 'en' }) {
  const contribution = await db.contribution.create({
    data: { organizationId, initiativeId, fiscalYear: 2026, type: 'DONATION', amountCents, totalChargedCents: amountCents, paymentMethod: 'CARD', paycometOrder: uniqueId('ORD'), status: 'PENDING', guestEmail: who.guestEmail ?? null, canonicalEmail: who.guestEmail ?? null, userId: who.userId ?? null, locale: who.locale ?? 'es' }
  });
  const { rawBody, contentType } = mock.buildNotification({ kind: 'PAYMENT', order: contribution.paycometOrder!, amountCents });
  expect(await handlePaymentWebhook(db, mock, rawBody, contentType)).toEqual({ status: 200, outcome: 'PROCESSED' });
}

const broadcastOf = (initiativeId: number) => db.supporterBroadcast.findUnique({ where: { initiativeId_templateKey: { initiativeId, templateKey: FINAL_HOURS_TEMPLATE } } });
const messagesOf = (organizationId: string) => db.outboxMessage.findMany({ where: { templateKey: FINAL_HOURS_TEMPLATE, organizationId }, orderBy: { id: 'asc' } });
const run = (now: Date) => runSupporterBroadcasts(db, { now, batchSize: 2, hmacSecret: TEST_HMAC_SECRET });

describe('aviso de las últimas 72 horas (decisión 82)', () => {
  it('al 80 %: una difusión por campaña y un email por persona que donó (aunque donara dos veces), nunca a quien no aportó, sin repetirse', async () => {
    const org = await organization();
    const now = new Date();
    const campaign = await createInitiative(db, org.id, { status: 'FUNDRAISING', goalCents: 10_000, closesAt: new Date(now.getTime() + 48 * HOUR) });
    const twice = `${uniqueId('dos-veces')}@pruebas.example`;
    const account = await createUser(db, { locale: 'ca' });
    await paid(org.id, campaign.id, 3_000, { guestEmail: twice });
    await paid(org.id, campaign.id, 2_000, { guestEmail: twice });
    await paid(org.id, campaign.id, 3_000, { userId: account.id, locale: 'ca' });
    // Una entrada no es una donación: quien solo compró no recibe el aviso.
    await db.contribution.create({ data: { organizationId: org.id, initiativeId: campaign.id, fiscalYear: 2026, type: 'TICKET', amountCents: 500, totalChargedCents: 500, paymentMethod: 'CARD', status: 'COMPLETED', guestEmail: `${uniqueId('entrada')}@pruebas.example` } });
    expect((await db.initiative.findUniqueOrThrow({ where: { id: campaign.id } })).raisedCents).toBe(8_000);

    expect(await queueDueFinalHoursNotices(db, now, 2)).toBeGreaterThanOrEqual(1);
    expect(await broadcastOf(campaign.id)).not.toBeNull();
    // Volver a correr la tarea no crea otra difusión: la fila es única por campaña y plantilla.
    await queueDueFinalHoursNotices(db, now, 2);
    expect(await db.supporterBroadcast.count({ where: { initiativeId: campaign.id, templateKey: FINAL_HOURS_TEMPLATE } })).toBe(1);

    for (let pass = 0; pass < 4; pass += 1) await run(now);
    const messages = await messagesOf(org.id);
    expect(messages).toHaveLength(2);
    expect(new Set(messages.map((message) => message.idempotencyKey)).size).toBe(2);
    expect(messages.map((message) => message.locale).sort()).toEqual(['ca', 'es']);
    expect((await broadcastOf(campaign.id))?.completedAt).not.toBeNull();

    await run(now);
    await queueDueFinalHoursNotices(db, now, 2);
    expect(await messagesOf(org.id)).toHaveLength(2);
  });

  it('no avisa por debajo del 50 %, fuera de las 72 horas, en una venta de vales ni con la campaña o la entidad suspendida', async () => {
    const now = new Date();
    const soon = new Date(now.getTime() + 24 * HOUR);
    const org = await organization();
    const admin = await createUser(db);
    lifter = admin.id;
    const low = await createInitiative(db, org.id, { status: 'FUNDRAISING', goalCents: 10_000, raisedCents: 3_000, closesAt: soon });
    const far = await createInitiative(db, org.id, { status: 'FUNDRAISING', goalCents: 10_000, raisedCents: 8_000, closesAt: new Date(now.getTime() + 5 * 24 * HOUR) });
    const vouchers = await createInitiative(db, org.id, { status: 'FUNDRAISING', format: 'TICKETING', ticketSubtype: 'VOUCHER', ticketPriceCents: 500, ticketMax: 100, goalCents: 10_000, raisedCents: 8_000, closesAt: soon, voucherValidUntil: new Date(now.getTime() + 60 * 24 * HOUR) });
    const suspended = await createInitiative(db, org.id, { status: 'FUNDRAISING', goalCents: 10_000, raisedCents: 8_000, closesAt: soon });
    fakeRaised.push(low.id, far.id, vouchers.id, suspended.id);
    const one = await db.organizationSuspension.create({ data: { organizationId: org.id, initiativeId: suspended.id, reason: 'KYB_DOCUMENTS', facts: 'Falta un documento de la campaña.', hidesPublic: false, createdById: admin.id } });
    const otherOrg = await organization();
    const wholeEntity = await createInitiative(db, otherOrg.id, { status: 'FUNDRAISING', goalCents: 10_000, raisedCents: 8_000, closesAt: soon });
    fakeRaised.push(wholeEntity.id);
    const all = await db.organizationSuspension.create({ data: { organizationId: otherOrg.id, reason: 'KYB_DOCUMENTS', facts: 'Falta el certificado de la cuenta de la entidad.', hidesPublic: false, createdById: admin.id } });

    suspensions.push(one.id, all.id);

    await queueDueFinalHoursNotices(db, now, 2);
    for (const initiative of [low, far, vouchers, suspended, wholeEntity]) expect(await broadcastOf(initiative.id), `iniciativa ${initiative.id}`).toBeNull();
  });

  it('si al repartir la campaña ya llegó a su meta, el aviso se descarta y no sale a nadie', async () => {
    const org = await organization();
    const now = new Date();
    const campaign = await createInitiative(db, org.id, { status: 'FUNDRAISING', goalCents: 10_000, closesAt: new Date(now.getTime() + 48 * HOUR) });
    await paid(org.id, campaign.id, 6_000, { guestEmail: `${uniqueId('primera')}@pruebas.example` });
    await queueDueFinalHoursNotices(db, now, 2);
    expect(await broadcastOf(campaign.id)).not.toBeNull();
    await paid(org.id, campaign.id, 4_000, { guestEmail: `${uniqueId('ultima')}@pruebas.example` });

    for (let pass = 0; pass < 3; pass += 1) await run(now);
    expect(await messagesOf(org.id)).toHaveLength(0);
    expect((await broadcastOf(campaign.id))?.completedAt).not.toBeNull();
  });
});
