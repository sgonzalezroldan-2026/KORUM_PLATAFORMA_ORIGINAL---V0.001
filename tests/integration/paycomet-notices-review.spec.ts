import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getTrialBalance } from '@/core/finance/ledger.service';
import { massRefundHandler } from '@/core/jobs/handlers/mass-refund';
import { flagStuckNotices } from '@/core/jobs/handlers/refund-checks';
import type { JobDeps } from '@/core/jobs/job-types';
import type { KorumPrismaClient } from '@/lib/prisma';
import type { SessionActor } from '@/repositories/tenant-guard';
import { resolveChargebackCase } from '@/services/admin/chargeback-cases.service';
import { adjustEntityDebt } from '@/services/admin/entity-debts-admin.service';
import { loadReviewedNotices, reviewStuckNotice, undoStuckNoticeReview } from '@/services/admin/stuck-notices.service';
import { startDebtPayment } from '@/services/debts/debt-payments';
import { formatBankDateTime, MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { handlePaymentWebhook } from '@/services/payments/paycomet-webhook.service';
import { refundContribution } from '@/services/payments/payment-reversals';
import { createInitiative, createOrganization, createTestClient, signerOf, table, TEST_HMAC_SECRET, testJobDeps, uniqueId, verifiedSuperadmin } from './test-database';
import { createPayout } from './payout-fixtures';

/**
 * Sprint 5.20c3c contra PostgreSQL real: los avisos de PAYCOMET que no se pueden asentar solos.
 *
 * - **N48:** un aviso atascado se da por revisado desde la consola, con el segundo factor reciente, la nota y la casilla «comprobado en PAYCOMET»; ya revisado,
 *   no se vuelve a procesar, no se cuenta como atascado y la base no deja cambiarlo.
 * - **N67:** un segundo aviso de devolución, distinto del primero (otro identificador), por el mismo importe de un pedido ya devuelto no se asienta: abre una
 *   alerta para revisarlo a mano (suposición hasta que PAYCOMET confirme cómo identifica sus avisos; bloquea los cobros reales). El mismo aviso repetido sigue
 *   sin hacer nada. Y el contracargo de un pago de deuda que llega antes de devolver lo que sobró de él se asienta solo en cuanto esa devolución se hace.
 */

const secrets = { accountCode: 'KORUMOCK', terminal: '1', password: 'contraseña-de-integración-avisos-revisados' };
const IP = '10.0.0.1';
const DAY = 86_400_000;
const EXPLANATION = 'El evento no se celebró en la fecha anunciada y no se avisó a las familias.';
const NOTE = 'Comprobado en el panel de PAYCOMET: el cobro se anuló allí y no hay dinero que mover.';
let db: KorumPrismaClient;
let mock: MockPaycometProvider;
let jobDeps: JobDeps;
const created: string[] = [];

beforeAll(async () => {
  db = createTestClient();
  mock = new MockPaycometProvider({ secrets });
  jobDeps = { ...testJobDeps(), paymentProvider: async () => mock, invoicingProvider: () => { throw new Error('sin facturación'); }, refundOriginalIp: async () => IP };
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: { chargebackFeeCents: 0 } });
});

afterAll(async () => {
  await db.opsAlert.updateMany({ where: { status: 'OPEN', OR: [{ organizationId: { in: created } }, { type: { in: ['PAYMENT_NOTICE_STUCK', 'REFUND_NOTICE_REPEATED'] } }] }, data: { status: 'RESOLVED', resolvedAt: new Date() } });
  await db.outboxMessage.deleteMany({ where: { status: 'PENDING', organizationId: { in: created } } });
  await db.$disconnect();
});

const deliver = (kind: 'PAYMENT' | 'REFUND' | 'CHARGEBACK', order: string, amountCents: number, at = new Date()) => {
  const { rawBody, contentType } = mock.buildNotification({ kind, order, amountCents, bankDateTime: formatBankDateTime(at) });
  return handlePaymentWebhook(db, mock, rawBody, contentType, at);
};
const ctx = (now: Date) => ({ db, now, batchSize: 50, deps: jobDeps });

async function organizationWithCampaign() {
  const organization = await createOrganization(db, { paycometSplitId: uniqueId('split'), kybStatus: 'VERIFIED', generalEmail: `${uniqueId('general')}@pruebas.example` });
  created.push(organization.id);
  const initiative = await createInitiative(db, organization.id, { status: 'FUNDRAISING', goalCents: 100_000 });
  return { organization, initiative };
}

async function paidDonation(organizationId: string, initiativeId: number, amountCents = 2_500) {
  const contribution = await db.contribution.create({
    data: {
      organizationId, initiativeId, fiscalYear: 2026, type: 'DONATION', amountCents, guaranteeContributionCents: 0, totalChargedCents: amountCents,
      paymentMethod: 'BIZUM', paycometOrder: uniqueId('ORD'), status: 'PENDING', guestEmail: `${uniqueId('donante')}@pruebas.example`
    }
  });
  expect(await deliver('PAYMENT', contribution.paycometOrder!, amountCents)).toEqual({ status: 200, outcome: 'PROCESSED' });
  return contribution;
}

/**
 * Una deuda de 25 € (un contracargo reclamado a la entidad) y un pago de 25 € desde el panel que se cruza con una rebaja de 10 € del Super-Admin: el pago se
 * cobra con 10 € de más, que la plataforma tiene que devolver.
 */
async function paymentWithExcess() {
  const { organization, initiative } = await organizationWithCampaign();
  const director: SessionActor = await signerOf(db, organization.id);
  const contribution = await paidDonation(organization.id, initiative.id);
  await createPayout(db, { purposeConfirmedAt: new Date(), organizationId: organization.id, initiativeId: initiative.id, destinationType: 'ORGANIZATION', beneficiaryName: 'AMPA', netPaidCents: 2_500, korumFeeSettledCents: 0, status: 'EXECUTED' });
  expect(await deliver('CHARGEBACK', contribution.paycometOrder!, 2_500)).toMatchObject({ status: 200 });
  const opened = await db.chargebackCase.findUniqueOrThrow({ where: { contributionId: contribution.id } });
  const { actor } = await verifiedSuperadmin(db);
  await resolveChargebackCase(db, actor, opened.id, { outcome: 'CLAIMED_FROM_ENTITY', reason: 'EVENT_NOT_HELD', explanation: EXPLANATION });
  const debt = await db.entityDebt.findFirstOrThrow({ where: { chargebackCaseId: opened.id } });
  const started = await startDebtPayment({ db, provider: mock, hmacSecret: TEST_HMAC_SECRET }, director, organization.id, { payload: { method: 'CARD', debtId: debt.id, amountCents: 2_500 }, locale: 'es', ip: '10.0.0.9' });
  if (started.status !== 'REDIRECT') throw new Error(`No empezó el pago: ${JSON.stringify(started)}`);
  const order = /pedido=(KE[0-9A-F]{16})/.exec(started.url)?.[1];
  if (!order) throw new Error('Sin pedido');
  await adjustEntityDebt(db, actor, debt.id, { action: 'REDUCE', reason: 'CASE_REVIEW', amountCents: 1_000, expectedOutstandingCents: 2_500, explanation: EXPLANATION });
  expect(await deliver('PAYMENT', order, 2_500)).toEqual({ status: 200, outcome: 'PROCESSED' });
  const payment = await db.entityDebtPayment.findUniqueOrThrow({ where: { paycometOrder: order } });
  expect(payment).toMatchObject({ status: 'COMPLETED', excessCents: 1_000, excessRefundedAt: null });
  return { organization, debt, order };
}

describe('N48 · un aviso atascado se da por revisado a mano', () => {
  it('con el segundo factor, la nota y la casilla; ya revisado no cuenta como atascado, no se vuelve a procesar y la base no deja cambiarlo', async () => {
    const now = new Date();
    const order = uniqueId('ORD');
    const event = await db.webhookEvent.create({
      data: { provider: 'paycomet', externalEventId: uniqueId('evento'), paycometOrder: order, signatureValid: true, status: 'FAILED', receivedAt: new Date(now.getTime() - 2 * DAY), payloadJson: { Response: 'OK', TransactionType: '2', Order: order, Amount: '1234' } }
    });
    const processed = await db.webhookEvent.create({
      data: { provider: 'paycomet', externalEventId: uniqueId('evento'), paycometOrder: order, signatureValid: true, status: 'PROCESSED', processedAt: now, receivedAt: new Date(now.getTime() - 2 * DAY), payloadJson: { Response: 'OK', TransactionType: '2', Order: order, Amount: '99' } }
    });
    await flagStuckNotices(db, now);
    expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `PAYMENT_NOTICE_STUCK:${event.id}` } })).toMatchObject({ status: 'OPEN' });

    const { actor } = await verifiedSuperadmin(db);
    await expect(reviewStuckNotice(db, actor, event.id, { note: NOTE })).rejects.toMatchObject({ reason: 'INVALID', fields: ['checkedInPaycomet'] });
    await expect(reviewStuckNotice(db, actor, event.id, { note: 'corta', checkedInPaycomet: true })).rejects.toMatchObject({ reason: 'INVALID', fields: ['note'] });
    await expect(reviewStuckNotice(db, actor, processed.id, { note: NOTE, checkedInPaycomet: true })).rejects.toMatchObject({ reason: 'NOT_STUCK' });
    // Un aviso recién llegado (aún sin alerta, quizá en vuelo) no se puede dar por revisado: se perdería para siempre.
    const fresh = await db.webhookEvent.create({
      data: { provider: 'paycomet', externalEventId: uniqueId('evento'), paycometOrder: order, signatureValid: true, status: 'RECEIVED', receivedAt: now, payloadJson: { Response: 'OK', TransactionType: '1', Order: order, Amount: '1234' } }
    });
    await expect(reviewStuckNotice(db, actor, fresh.id, { note: NOTE, checkedInPaycomet: true })).rejects.toMatchObject({ reason: 'NOT_STUCK' });
    expect(await db.webhookEvent.findUniqueOrThrow({ where: { id: fresh.id } })).toMatchObject({ status: 'RECEIVED' });
    const { actor: stale } = await verifiedSuperadmin(db, new Date(now.getTime() - 3 * 3_600_000));
    await expect(reviewStuckNotice(db, stale, event.id, { note: NOTE, checkedInPaycomet: true })).rejects.toThrow();

    expect(await reviewStuckNotice(db, actor, event.id, { note: NOTE, checkedInPaycomet: true })).toEqual({ order });
    expect(await db.webhookEvent.findUniqueOrThrow({ where: { id: event.id } })).toMatchObject({ status: 'REVIEWED', reviewNote: NOTE, reviewedById: actor.userId });
    expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `PAYMENT_NOTICE_STUCK:${event.id}` } })).toMatchObject({ status: 'RESOLVED' });
    expect(await db.auditLog.count({ where: { action: 'payment.notice_reviewed', targetId: String(event.id) } })).toBe(1);
    await expect(reviewStuckNotice(db, actor, event.id, { note: NOTE, checkedInPaycomet: true })).rejects.toMatchObject({ reason: 'NOT_STUCK' });

    // Revisado, la tarea diaria ya no lo cuenta como atascado ni reabre su alerta.
    await flagStuckNotices(db, new Date());
    expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `PAYMENT_NOTICE_STUCK:${event.id}` } })).toMatchObject({ status: 'RESOLVED' });
    // Y la base no deja volver a procesarlo ni retocar la revisión.
    await expect(db.$executeRawUnsafe(`UPDATE ${table('WebhookEvent')} SET "status" = 'PROCESSED' WHERE "id" = ${event.id}`)).rejects.toThrow();
    await expect(db.$executeRawUnsafe(`UPDATE ${table('WebhookEvent')} SET "reviewNote" = 'otra' WHERE "id" = ${event.id}`)).rejects.toThrow();
  });
});

describe('Decisión 228 · deshacer la revisión de un aviso dado por revisado por error', () => {
  /** Un aviso de contracargo de PAYCOMET que lleva dos días sin asentarse (su alerta abierta) y que el Super-Admin da por revisado sin que lo estuviera. */
  async function wronglyReviewed(payload?: (order: string) => Record<string, string>) {
    const now = new Date();
    const { organization, initiative } = await organizationWithCampaign();
    const contribution = await paidDonation(organization.id, initiative.id);
    const order = contribution.paycometOrder!;
    const { rawBody, contentType } = mock.buildNotification({ kind: 'CHARGEBACK', order, amountCents: 2_500, bankDateTime: formatBankDateTime(now) });
    const check = mock.verifyNotification(rawBody, contentType);
    if (!check.valid) throw new Error('Aviso de prueba sin firma válida');
    const event = await db.webhookEvent.create({
      data: { provider: 'paycomet', externalEventId: check.notification.externalEventId, paycometOrder: order, signatureValid: true, status: 'FAILED', receivedAt: new Date(now.getTime() - 2 * DAY), payloadJson: payload ? payload(order) : check.notification.payload }
    });
    await flagStuckNotices(db, now);
    const { actor } = await verifiedSuperadmin(db);
    await reviewStuckNotice(db, actor, event.id, { note: NOTE, checkedInPaycomet: true });
    return { organization, initiative, contribution, event, actor, order };
  }

  const UNDO = 'Revisado por error: el contracargo sí está en PAYCOMET y hay que asentarlo.';

  it('con el segundo factor y una nota, vuelve a asentarse como si acabara de llegar; deja de estar entre los revisados y queda en la auditoría', async () => {
    const { organization, initiative, contribution, event, actor, order } = await wronglyReviewed();
    expect((await loadReviewedNotices(db, 500)).map((row) => row.eventId)).toContain(event.id);
    const raisedBefore = (await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).raisedCents;

    await expect(undoStuckNoticeReview(db, actor, event.id, { note: 'corta' })).rejects.toMatchObject({ reason: 'INVALID', fields: ['note'] });
    await expect(undoStuckNoticeReview(db, actor, event.id, { note: UNDO, extra: true })).rejects.toMatchObject({ reason: 'INVALID' });
    const { actor: stale } = await verifiedSuperadmin(db, new Date(Date.now() - 3 * 3_600_000));
    await expect(undoStuckNoticeReview(db, stale, event.id, { note: UNDO })).rejects.toThrow();
    // La base no deja quitar la revisión sin dejar constancia de quién, cuándo y por qué.
    await expect(db.$executeRawUnsafe(`UPDATE ${table('WebhookEvent')} SET "status" = 'FAILED', "reviewedAt" = NULL, "reviewedById" = NULL, "reviewNote" = NULL WHERE "id" = ${event.id}`)).rejects.toThrow();

    expect(await undoStuckNoticeReview(db, actor, event.id, { note: UNDO })).toEqual({ order, replay: 'APPLIED' });
    expect(await db.webhookEvent.findUniqueOrThrow({ where: { id: event.id } })).toMatchObject({ status: 'PROCESSED', reviewedAt: null, reviewNote: null, reviewUndoNote: UNDO, reviewUndoneById: actor.userId });
    // El contracargo se asienta: sale de la hucha de la campaña, que aún recauda.
    expect(await db.ledgerJournal.count({ where: { contributionId: contribution.id, kind: 'CHARGEBACK' } })).toBe(1);
    expect((await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).raisedCents).toBe(raisedBefore - 2_500);
    expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `PAYMENT_NOTICE_STUCK:${event.id}` } })).toMatchObject({ status: 'RESOLVED' });
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: 'payment.notice_review_undone', targetId: String(event.id) } });
    expect(audit).toMatchObject({ actorUserId: actor.userId, organizationId: organization.id });
    expect(JSON.stringify(audit.metadataJson)).toContain(NOTE);
    expect((await loadReviewedNotices(db, 500)).map((row) => row.eventId)).not.toContain(event.id);
    // Ya no está revisado: no se deshace otra vez.
    await expect(undoStuckNoticeReview(db, actor, event.id, { note: UNDO })).rejects.toMatchObject({ reason: 'NOT_REVIEWED' });
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it('si al volver a asentarlo no se puede leer, queda sin asentar con su alerta crítica abierta, y se puede revisar otra vez', async () => {
    const { organization, event, actor, order } = await wronglyReviewed((order) => ({ Response: 'OK', TransactionType: '2', Order: order, Amount: 'ilegible' }));
    // La alerta cerrada se borra a los 12 meses y la revisión se puede deshacer después: la entidad sale del pedido del aviso, no de la alerta (N103).
    await db.opsAlert.deleteMany({ where: { dedupeKey: `PAYMENT_NOTICE_STUCK:${event.id}` } });
    expect(await undoStuckNoticeReview(db, actor, event.id, { note: UNDO })).toEqual({ order, replay: 'UNREADABLE' });
    expect(await db.webhookEvent.findUniqueOrThrow({ where: { id: event.id } })).toMatchObject({ status: 'FAILED', reviewedAt: null, reviewUndoNote: UNDO });
    expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `PAYMENT_NOTICE_STUCK:${event.id}` } })).toMatchObject({ status: 'OPEN', severity: 'CRITICAL', organizationId: organization.id });
    expect(await db.auditLog.findFirstOrThrow({ where: { action: 'payment.notice_review_undone', targetId: String(event.id) } })).toMatchObject({ organizationId: organization.id });
    expect(await reviewStuckNotice(db, actor, event.id, { note: NOTE, checkedInPaycomet: true })).toEqual({ order });
  });
});

describe('N67 · un segundo aviso de devolución del mismo importe', () => {
  it('en una donación ya devuelta no se asienta: abre la alerta para revisarlo a mano; el mismo aviso repetido sigue sin hacer nada', async () => {
    const { organization, initiative } = await organizationWithCampaign();
    const contribution = await paidDonation(organization.id, initiative.id);
    await db.initiative.update({ where: { id: initiative.id }, data: { status: 'CANCELLED' } });
    expect(await refundContribution(db, mock, contribution.id, IP)).toMatchObject({ refunded: true });
    const journals = () => db.ledgerJournal.count({ where: { contributionId: contribution.id } });
    const before = await journals();

    // El aviso de la devolución que se acaba de hacer: ya está en el libro, no se asienta otra vez ni avisa.
    const first = new Date(Date.now() - 60_000);
    expect(await deliver('REFUND', contribution.paycometOrder!, 2_500, first)).toMatchObject({ status: 200 });
    expect(await deliver('REFUND', contribution.paycometOrder!, 2_500, first)).toMatchObject({ status: 200, outcome: 'DUPLICATE' });
    expect(await db.opsAlert.count({ where: { type: 'REFUND_NOTICE_REPEATED', organizationId: organization.id } })).toBe(0);

    // Otro aviso, con otra fecha del banco, por el mismo importe: puede ser una segunda devolución de verdad. No se asienta; se revisa a mano.
    expect(await deliver('REFUND', contribution.paycometOrder!, 2_500, new Date())).toMatchObject({ status: 200 });
    expect(await journals()).toBe(before);
    const alert = await db.opsAlert.findFirstOrThrow({ where: { type: 'REFUND_NOTICE_REPEATED', organizationId: organization.id } });
    expect(alert).toMatchObject({ status: 'OPEN', severity: 'CRITICAL', targetType: 'WebhookEvent' });
    expect(alert.detailJson).toMatchObject({ order: contribution.paycometOrder, amountCents: 2_500 });
    expect(await db.auditLog.count({ where: { action: 'payment.refund_notice_repeated', organizationId: organization.id } })).toBe(1);
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it('en lo que sobró de un pago de deuda, igual: el segundo aviso no devuelve dos veces en el libro', async () => {
    const { organization, order } = await paymentWithExcess();
    await massRefundHandler(ctx(new Date()));
    expect((await db.entityDebtPayment.findUniqueOrThrow({ where: { paycometOrder: order } })).excessRefundedAt).not.toBeNull();
    const refunds = () => db.ledgerJournal.count({ where: { paycometReference: order, kind: 'ENTITY_DEBT_PAYMENT_REFUND' } });
    expect(await refunds()).toBe(1);
    expect(await deliver('REFUND', order, 1_000, new Date(Date.now() - 60_000))).toMatchObject({ status: 200 });
    expect(await db.opsAlert.count({ where: { type: 'REFUND_NOTICE_REPEATED', organizationId: organization.id } })).toBe(0);
    expect(await deliver('REFUND', order, 1_000, new Date())).toMatchObject({ status: 200 });
    expect(await refunds()).toBe(1);
    expect(await db.opsAlert.findFirstOrThrow({ where: { type: 'REFUND_NOTICE_REPEATED', organizationId: organization.id } })).toMatchObject({ status: 'OPEN' });
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });
});

describe('N67 y decisión 228 · deshacer la revisión de un aviso de devolución cuando ha llegado otro', () => {
  const UNDO = 'Revisado por error: la devolución sí está en PAYCOMET y hay que asentarla.';

  /** Un aviso de devolución de PAYCOMET (hecha desde su panel) que se atascó hace dos días y que el Super-Admin dio por revisado sin que lo estuviera. */
  async function reviewedRefundNotice(order: string, beforeReview: () => Promise<void> = async () => {}) {
    const at = new Date(Date.now() - 2 * DAY);
    const { rawBody, contentType } = mock.buildNotification({ kind: 'REFUND', order, amountCents: 2_500, bankDateTime: formatBankDateTime(at) });
    const check = mock.verifyNotification(rawBody, contentType);
    if (!check.valid) throw new Error('Aviso de prueba sin firma válida');
    const event = await db.webhookEvent.create({
      data: { provider: 'paycomet', externalEventId: check.notification.externalEventId, paycometOrder: order, signatureValid: true, status: 'FAILED', receivedAt: at, payloadJson: check.notification.payload }
    });
    await flagStuckNotices(db, new Date());
    await beforeReview();
    const { actor } = await verifiedSuperadmin(db);
    await reviewStuckNotice(db, actor, event.id, { note: NOTE, checkedInPaycomet: true });
    return { event, actor };
  }

  it('el segundo aviso que llegó entre medias solo se marcó como repetido: al deshacer la revisión, el primero se asienta y no se marca', async () => {
    const { organization, initiative } = await organizationWithCampaign();
    const contribution = await paidDonation(organization.id, initiative.id);
    const order = contribution.paycometOrder!;
    const { event, actor } = await reviewedRefundNotice(order);
    // Con el primero revisado, otro aviso por el mismo importe no se asienta: se marca como repetido.
    expect(await deliver('REFUND', order, 2_500, new Date(Date.now() - 60_000))).toMatchObject({ status: 200 });
    const journals = () => db.ledgerJournal.count({ where: { contributionId: contribution.id } });
    const before = await journals();
    expect(await db.opsAlert.count({ where: { type: 'REFUND_NOTICE_REPEATED', organizationId: organization.id, status: 'OPEN' } })).toBe(1);

    // La marca va en el propio aviso: aunque su alerta se cierre y, a los 12 meses, se borre, sigue sin contar como devolución hecha.
    const repeated = await db.opsAlert.findFirstOrThrow({ where: { type: 'REFUND_NOTICE_REPEATED', organizationId: organization.id } });
    expect(await db.webhookEvent.findUniqueOrThrow({ where: { id: Number(repeated.targetId) } })).toMatchObject({ status: 'PROCESSED', repeatedRefundAt: expect.any(Date) });
    await db.opsAlert.delete({ where: { id: repeated.id } });
    // El repetido no asentó nada: no cuenta como devolución ya hecha. Deshecha la revisión, el primero se asienta.
    expect(await undoStuckNoticeReview(db, actor, event.id, { note: UNDO })).toEqual({ order, replay: 'APPLIED' });
    expect(await db.opsAlert.findUnique({ where: { dedupeKey: `REFUND_NOTICE_REPEATED:${event.id}` } })).toBeNull();
    expect((await db.contribution.findUniqueOrThrow({ where: { id: contribution.id } })).status).toBe('REFUNDED');
    expect(await journals()).toBeGreaterThan(before);
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it('si la devolución ya se asentó por otro aviso, el primero no se asienta otra vez: se marca como repetido y la consola no dice «asentado»', async () => {
    const { organization, initiative } = await organizationWithCampaign();
    const contribution = await paidDonation(organization.id, initiative.id);
    const order = contribution.paycometOrder!;
    // Un aviso de devolución se atasca; mientras su alerta está abierta, la plataforma devuelve el cobro y el aviso de esa devolución se procesa como siempre
    // (el atascado no cuenta: no asentó nada). Después, el atascado se da por revisado sin estarlo.
    const { event, actor } = await reviewedRefundNotice(order, async () => {
      await db.initiative.update({ where: { id: initiative.id }, data: { status: 'CANCELLED' } });
      expect(await refundContribution(db, mock, contribution.id, IP)).toMatchObject({ refunded: true });
      expect(await deliver('REFUND', order, 2_500, new Date(Date.now() - 60_000))).toMatchObject({ status: 200 });
    });
    expect(await db.opsAlert.count({ where: { type: 'REFUND_NOTICE_REPEATED', organizationId: organization.id } })).toBe(0);
    const journals = () => db.ledgerJournal.count({ where: { contributionId: contribution.id } });
    const before = await journals();

    expect(await undoStuckNoticeReview(db, actor, event.id, { note: UNDO })).toEqual({ order, replay: 'FLAGGED' });
    expect(await journals()).toBe(before);
    expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `REFUND_NOTICE_REPEATED:${event.id}` } })).toMatchObject({ status: 'OPEN', severity: 'CRITICAL' });
    expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `PAYMENT_NOTICE_STUCK:${event.id}` } })).toMatchObject({ status: 'RESOLVED' });
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });
});

describe('N67 · el contracargo de un pago de deuda que llega antes de devolver lo que sobró', () => {
  it('queda esperando y se asienta solo en cuanto la plataforma devuelve lo que sobró', async () => {
    const { debt, order } = await paymentWithExcess();
    // El banco retira lo que quedaba del pago (15 €) antes de que la plataforma devuelva los 10 € de más: aún no cuadra con nada y espera.
    expect(await deliver('CHARGEBACK', order, 1_500)).toMatchObject({ status: 500 });
    const waiting = await db.webhookEvent.findFirstOrThrow({ where: { paycometOrder: order, status: 'FAILED' } });
    expect(await db.ledgerJournal.count({ where: { paycometReference: order, kind: 'ENTITY_DEBT_PAYMENT_CHARGEBACK' } })).toBe(0);

    // La tarea de devoluciones devuelve lo que sobró y, con eso, asienta el contracargo que esperaba.
    await massRefundHandler(ctx(new Date()));
    expect(await db.webhookEvent.findUniqueOrThrow({ where: { id: waiting.id } })).toMatchObject({ status: 'PROCESSED' });
    expect(await db.ledgerJournal.count({ where: { paycometReference: order, kind: 'ENTITY_DEBT_PAYMENT_CHARGEBACK' } })).toBe(1);
    // La deuda vuelve a como estaba antes del pago (15 €, tras la rebaja de 10 €).
    expect(await db.entityDebt.findUniqueOrThrow({ where: { id: debt.id } })).toMatchObject({ outstandingCents: 1_500, settledAt: null });
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });
});
