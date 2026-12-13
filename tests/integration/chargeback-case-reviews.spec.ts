import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getAccountBalance, getTrialBalance, postJournal } from '@/core/finance/ledger.service';
import { checkReviewReturns } from '@/core/jobs/handlers/review-return-checks';
import { SuperadminRequiredError } from '@/core/security/superadmin-guard';
import type { KorumPrismaClient } from '@/lib/prisma';
import type { SessionActor } from '@/repositories/tenant-guard';
import { chargebackReviewLines, reviewRequestDeadline, reviewReturnDueDate } from '@/core/finance/chargeback-case-review-rules';
import { chargebackReference } from '@/core/finance/chargeback-review-rules';
import { bracketConfigFor, calculateBracketFeeCents } from '@/core/finance/tco.service';
import { loadChargebackCases, resolveChargebackCase } from '@/services/admin/chargeback-cases.service';
import { loadBreachCandidates } from '@/services/admin/entity-breach-debts.service';
import { adjustEntityDebt } from '@/services/admin/entity-debts-admin.service';
import { ChargebackReviewError, loadPendingReviewReturns, markReviewReturnTransferred, reviewChargebackCase } from '@/services/admin/chargeback-case-reviews.service';
import { startDebtPayment } from '@/services/debts/debt-payments';
import { entityHasPendingMoney } from '@/services/entity/exit-balance';
import { loadCampaignPayouts } from '@/services/panel/campaign-payouts-data';
import { formatBankDateTime, MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { handlePaymentWebhook } from '@/services/payments/paycomet-webhook.service';
import { retryEntityDebtInvoiceInTx } from '@/services/invoicing/chargeback-fee-invoice';
import { createInitiative, createOrganization, createTestClient, signerOf, TEST_HMAC_SECRET, uniqueId, verifiedSuperadmin } from './test-database';
import { cifSequence, ensureCompanyAddress, INVOICING, restoreSettings, setIssuer, snapshotSettings, stubInvoicingEnv } from './invoice-support';
import { createPayout } from './payout-fixtures';

const nextCif = cifSequence(6_260_000);

/**
 * QA-PAY28c · Sprint 5.20c3c, N35 (condiciones para entidades §7.4), contra PostgreSQL real: volver a revisar un contracargo ya cerrado que se reclamó a la
 * entidad. Una sola revisión por caso, sin reabrirlo. «Se mantiene» no mueve nada; «a favor de la entidad» perdona lo que quedaba y le devuelve, por
 * transferencia de KORUM a su cuenta verificada, lo que ya pagó, con su alerta hasta que el Super-Admin la marca hecha. Si su banco le devuelve antes un pago de
 * esa deuda, la transferencia baja en lo mismo y la deuda no revive. La conciliación diaria compara lo que KORUM debe con sus revisiones.
 */

const secrets = { accountCode: 'KORUMOCK', terminal: '1', password: 'contraseña-de-integración-revisión-de-contracargos' };
const EXPLANATION = 'El evento no se celebró en la fecha anunciada y no se avisó a las familias.';
const REVIEW = 'La entidad acreditó que el evento se celebró y que avisó a las familias del cambio.';
let db: KorumPrismaClient;
let mock: MockPaycometProvider;
const created: string[] = [];

beforeAll(async () => {
  db = createTestClient();
  mock = new MockPaycometProvider({ secrets });
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: { chargebackFeeCents: 0 } });
});

afterAll(async () => {
  await db.opsAlert.updateMany({ where: { status: 'OPEN', organizationId: { in: created } }, data: { status: 'RESOLVED', resolvedAt: new Date() } });
  await db.outboxMessage.deleteMany({ where: { status: 'PENDING', organizationId: { in: created } } });
  await db.$disconnect();
});

const deliver = (kind: 'PAYMENT' | 'CHARGEBACK', order: string, amountCents: number, at = new Date()) => {
  const { rawBody, contentType } = mock.buildNotification({ kind, order, amountCents, bankDateTime: formatBankDateTime(at) });
  return handlePaymentWebhook(db, mock, rawBody, contentType, at);
};

const balance = async (account: 'CHARGEBACK_LOSSES' | 'ORG_CLAIMS_RECEIVABLE' | 'ORG_REVIEW_RETURNS_PAYABLE', organizationId: string) => (await getAccountBalance(db, account, { organizationId })).balanceCents;

/**
 * Un contracargo de 26,80 € (25 € de donación y 1,80 € de aportación voluntaria) de una campaña ya liquidada, cerrado reclamando a la entidad los 25 € que le
 * llegaron: nace su deuda.
 */
async function claimedCase(extra: Parameters<typeof createInitiative>[2] = {}, invoiced = false) {
  const organization = await createOrganization(db, {
    paycometSplitId: uniqueId('split'),
    kybStatus: 'VERIFIED',
    generalEmail: `${uniqueId('general')}@pruebas.example`,
    ...(invoiced ? { cif: nextCif(), fiscalAddress: 'Carrer del Mar, 11', postalCode: '08003', city: 'Barcelona' } : {})
  });
  created.push(organization.id);
  const director = await signerOf(db, organization.id);
  const initiative = await createInitiative(db, organization.id, { status: 'FUNDRAISING', goalCents: 100_000, ...extra });
  const contribution = await db.contribution.create({
    data: {
      organizationId: organization.id, initiativeId: initiative.id, fiscalYear: 2026, type: 'DONATION', amountCents: 2_500, guaranteeContributionCents: 180, totalChargedCents: 2_680,
      paymentMethod: 'BIZUM', paycometOrder: uniqueId('ORD'), status: 'PENDING', guestEmail: `${uniqueId('donante')}@pruebas.example`
    }
  });
  expect(await deliver('PAYMENT', contribution.paycometOrder!, 2_680)).toEqual({ status: 200, outcome: 'PROCESSED' });
  await createPayout(db, { purposeConfirmedAt: new Date(), organizationId: organization.id, initiativeId: initiative.id, destinationType: 'ORGANIZATION', beneficiaryName: 'AMPA', netPaidCents: 2_500, korumFeeSettledCents: 0, status: 'EXECUTED' });
  expect(await deliver('CHARGEBACK', contribution.paycometOrder!, 2_680)).toMatchObject({ status: 200 });
  const opened = await db.chargebackCase.findUniqueOrThrow({ where: { contributionId: contribution.id } });
  const { actor } = await verifiedSuperadmin(db);
  expect(await resolveChargebackCase(db, actor, opened.id, { outcome: 'CLAIMED_FROM_ENTITY', reason: 'EVENT_NOT_HELD', explanation: EXPLANATION }, new Date(), undefined, invoiced ? { invoicing: INVOICING } : {})).toMatchObject({ claimedCents: 2_500 });
  const debt = await db.entityDebt.findFirstOrThrow({ where: { chargebackCaseId: opened.id, origin: 'CHARGEBACK_CLAIM' } });
  requests.set(opened.id, await askReview(organization.id, opened.id));
  return { organization, director, initiative, caseId: opened.id, debt };
}

/** Mensajes del buzón prioritario con los que cada entidad pidió revisar su caso (decisión 226). */
const requests = new Map<number, number>();

/** La entidad escribe a KORUM desde su panel pidiendo revisar el caso, citando su referencia. */
async function askReview(organizationId: string, caseId: number, overrides: { createdAt?: Date; subject?: string; message?: string; organizationId?: string } = {}) {
  const ticket = await db.supportTicket.create({
    data: {
      ticketCode: uniqueId('TCK'),
      organizationId: overrides.organizationId ?? organizationId,
      originLabel: 'Panel de la entidad',
      senderEmail: `${uniqueId('firmante')}@pruebas.example`,
      target: 'SUPERADMIN',
      topic: 'PAYMENT',
      fromOrganization: true,
      subject: overrides.subject ?? `Revisión del contracargo ${chargebackReference(caseId)}`,
      message: overrides.message ?? 'Pedimos revisar el caso: adjuntamos las lecturas del QR en la puerta y el aviso a las familias.',
      ...(overrides.createdAt ? { createdAt: overrides.createdAt } : {})
    },
    select: { id: true }
  });
  return ticket.id;
}

/** Lo que se envía al revisar: el resultado, la explicación y el mensaje con el que se pidió. */
const ask = (caseId: number, outcome: string, explanation = REVIEW) => ({ outcome, explanation, requestTicketId: requests.get(caseId) ?? 1 });

/** La entidad paga `amountCents` de esa deuda desde su panel, con tarjeta, y PAYCOMET lo confirma: devuelve el pedido `KE`. */
async function payFromPanel(director: SessionActor, organizationId: string, debtId: number, amountCents: number) {
  const result = await startDebtPayment({ db, provider: mock, hmacSecret: TEST_HMAC_SECRET }, director, organizationId, { payload: { method: 'CARD', debtId, amountCents }, locale: 'es', ip: '10.0.0.9' });
  if (result.status !== 'REDIRECT') throw new Error(`No empezó el pago: ${JSON.stringify(result)}`);
  const order = /pedido=(KE[0-9A-F]{16})/.exec(result.url)?.[1];
  if (!order) throw new Error(`Sin pedido en ${result.url}`);
  expect(await deliver('PAYMENT', order, amountCents)).toEqual({ status: 200, outcome: 'PROCESSED' });
  return order;
}

describe('QA-PAY28c · quién y qué se puede revisar', () => {
  it('solo el Super-Admin con su segundo factor reciente, solo un caso reclamado a la entidad y una sola vez', async () => {
    const { organization, caseId, debt } = await claimedCase();
    const { actor } = await verifiedSuperadmin(db);
    const { actor: stale } = await verifiedSuperadmin(db, new Date(Date.now() - 3 * 3_600_000));
    await expect(reviewChargebackCase(db, stale, caseId, ask(caseId, 'UPHELD'))).rejects.toBeInstanceOf(SuperadminRequiredError);
    await expect(reviewChargebackCase(db, actor, caseId, ask(caseId, 'REOPEN'))).rejects.toMatchObject({ reason: 'INVALID', fields: ['outcome'] });
    await expect(reviewChargebackCase(db, actor, 2_147_483_000, ask(2_147_483_000, 'UPHELD'))).rejects.toMatchObject({ reason: 'NOT_FOUND' });

    // Se mantiene: no se mueve dinero, la deuda sigue igual y la entidad lo recibe con la explicación.
    const before = await db.ledgerJournal.count({ where: { organizationId: organization.id } });
    expect(await reviewChargebackCase(db, actor, caseId, ask(caseId, 'UPHELD'))).toMatchObject({ outcome: 'UPHELD', forgivenCents: 0, returnCents: 0, entityNotified: true });
    expect(await db.ledgerJournal.count({ where: { organizationId: organization.id } })).toBe(before);
    expect(await db.entityDebt.findUniqueOrThrow({ where: { id: debt.id } })).toMatchObject({ outstandingCents: 2_500, settledAt: null });
    expect(await db.chargebackCase.findUniqueOrThrow({ where: { id: caseId } })).toMatchObject({ status: 'RESOLVED', outcome: 'CLAIMED_FROM_ENTITY' });
    const notices = await db.outboxMessage.findMany({ where: { organizationId: organization.id, templateKey: 'chargeback.caseReviewed' }, select: { payloadJson: true } });
    expect(notices.length).toBeGreaterThan(0);
    expect(JSON.stringify(notices)).not.toContain('donante');
    expect(await db.auditLog.count({ where: { action: 'chargeback.case_reviewed', targetId: String(caseId) } })).toBe(1);

    // Una sola revisión por caso: la segunda se rechaza, también en la base.
    await expect(reviewChargebackCase(db, actor, caseId, ask(caseId, 'IN_FAVOR'))).rejects.toMatchObject({ reason: 'ALREADY_REVIEWED' });
    await expect(
      db.chargebackCaseReview.create({ data: { caseId, organizationId: organization.id, debtId: debt.id, outcome: 'IN_FAVOR', explanation: REVIEW, reviewedById: actor.userId, reviewedAt: new Date(), forgivenCents: 0, returnCents: 0 } })
    ).rejects.toThrow();
  });

  it('un caso que no se reclamó a la entidad no se revisa, ni el de una entidad ya cerrada', async () => {
    const { actor } = await verifiedSuperadmin(db);
    const closed = await claimedCase();
    await db.organization.update({ where: { id: closed.organization.id }, data: { archivedAt: new Date() } });
    await expect(reviewChargebackCase(db, actor, closed.caseId, ask(closed.caseId, 'IN_FAVOR'))).rejects.toBeInstanceOf(ChargebackReviewError);
    await expect(reviewChargebackCase(db, actor, closed.caseId, ask(closed.caseId, 'IN_FAVOR'))).rejects.toMatchObject({ reason: 'ENTITY_CLOSED' });
    // La base tampoco deja escribir la revisión de una entidad cerrada (se revisa fuera de la plataforma, con su copia bloqueada).
    await expect(
      db.chargebackCaseReview.create({ data: { caseId: closed.caseId, organizationId: closed.organization.id, debtId: closed.debt.id, outcome: 'UPHELD', explanation: REVIEW, reviewedById: actor.userId, reviewedAt: new Date(), forgivenCents: 0, returnCents: 0 } })
    ).rejects.toThrow();
  });
});

describe('QA-PAY28d · la revisión se pide con un mensaje del buzón prioritario en 15 días naturales (decisión 226)', () => {
  it('solo con un mensaje de la propia entidad a KORUM que cite el caso y llegue a tiempo; la consola lo enseña para elegirlo', async () => {
    const { organization, caseId } = await claimedCase();
    const other = await claimedCase();
    const { actor } = await verifiedSuperadmin(db);
    const resolvedAt = (await db.chargebackCase.findUniqueOrThrow({ where: { id: caseId } })).resolvedAt!;
    // La consola lista los mensajes que lo piden y el plazo.
    const row = (await loadChargebackCases(db)).resolved.find((item) => item.id === caseId);
    expect(row?.reviewRequests.map((request) => request.id)).toEqual([requests.get(caseId)]);
    expect(row?.reviewDeadline).toBe(reviewRequestDeadline(resolvedAt));

    // El mensaje de otra entidad, uno que no cita este caso o uno que no existe: no vale.
    await expect(reviewChargebackCase(db, actor, caseId, { outcome: 'UPHELD', explanation: REVIEW, requestTicketId: requests.get(other.caseId)! })).rejects.toMatchObject({ reason: 'REQUEST_NOT_FOUND' });
    const uncited = await askReview(organization.id, caseId, { subject: 'Una duda sobre la liquidación', message: 'No sabemos cuándo llega el dinero de la excursión.' });
    await expect(reviewChargebackCase(db, actor, caseId, { outcome: 'UPHELD', explanation: REVIEW, requestTicketId: uncited })).rejects.toMatchObject({ reason: 'REQUEST_NOT_FOUND' });
    // Citar otro caso que empieza igual (CB-12 no es CB-123) tampoco.
    const prefix = await askReview(organization.id, caseId, { subject: `Revisión del contracargo ${chargebackReference(caseId)}0`, message: 'Pedimos revisar el caso.' });
    await expect(reviewChargebackCase(db, actor, caseId, { outcome: 'UPHELD', explanation: REVIEW, requestTicketId: prefix })).rejects.toMatchObject({ reason: 'REQUEST_NOT_FOUND' });
    // Fuera de plazo: escrito 17 días después del cierre.
    const late = await askReview(organization.id, caseId, { createdAt: new Date(resolvedAt.getTime() + 17 * 86_400_000) });
    await expect(reviewChargebackCase(db, actor, caseId, { outcome: 'UPHELD', explanation: REVIEW, requestTicketId: late })).rejects.toMatchObject({ reason: 'REQUEST_LATE' });
    // Sin mensaje no se revisa; la base tampoco deja escribirla con un mensaje que no vale.
    await expect(reviewChargebackCase(db, actor, caseId, { outcome: 'UPHELD', explanation: REVIEW })).rejects.toMatchObject({ reason: 'INVALID', fields: ['requestTicketId'] });
    const debt = await db.entityDebt.findFirstOrThrow({ where: { chargebackCaseId: caseId } });
    await expect(
      db.chargebackCaseReview.create({ data: { caseId, organizationId: organization.id, debtId: debt.id, outcome: 'UPHELD', explanation: REVIEW, reviewedById: actor.userId, reviewedAt: new Date(), forgivenCents: 0, returnCents: 0, requestTicketId: late } })
    ).rejects.toThrow(/KORUM_REVIEW_REQUEST/);
    // Con el mensaje bueno, sí.
    expect(await reviewChargebackCase(db, actor, caseId, ask(caseId, 'UPHELD'))).toMatchObject({ outcome: 'UPHELD' });
  });
});

describe('QA-PAY28c · a favor de la entidad', () => {
  it('perdona lo que quedaba, debe a la entidad lo que pagó y la transferencia se marca hecha una vez, con su referencia', async () => {
    const { organization, director, caseId, debt } = await claimedCase();
    const lossesBefore = await balance('CHARGEBACK_LOSSES', organization.id);
    await payFromPanel(director, organization.id, debt.id, 1_000);
    expect(await db.entityDebt.findUniqueOrThrow({ where: { id: debt.id } })).toMatchObject({ outstandingCents: 1_500 });

    const { actor } = await verifiedSuperadmin(db);
    expect(await reviewChargebackCase(db, actor, caseId, ask(caseId, 'IN_FAVOR'))).toMatchObject({ outcome: 'IN_FAVOR', forgivenCents: 1_500, returnCents: 1_000, entityNotified: true });
    const settled = await db.entityDebt.findUniqueOrThrow({ where: { id: debt.id }, include: { movements: true } });
    expect(settled.outstandingCents).toBe(0);
    expect(settled.settledAt).not.toBeNull();
    expect(settled.movements).toContainEqual(expect.objectContaining({ kind: 'FORGIVEN', amountCents: 1_500, reason: 'CASE_REVIEW' }));
    // KORUM pierde lo perdonado y lo que devuelve; ya no se reclama nada y KORUM debe 10 € a la entidad.
    expect(await balance('CHARGEBACK_LOSSES', organization.id)).toBe(lossesBefore + 2_500);
    expect(await balance('ORG_CLAIMS_RECEIVABLE', organization.id)).toBe(0);
    expect(await balance('ORG_REVIEW_RETURNS_PAYABLE', organization.id)).toBe(1_000);
    expect((await getTrialBalance(db)).balanced).toBe(true);
    const review = await db.chargebackCaseReview.findUniqueOrThrow({ where: { caseId } });
    expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `CHARGEBACK_REVIEW_RETURN_PENDING:review:${review.id}` } })).toMatchObject({ status: 'OPEN', organizationId: organization.id });
    // La transferencia, en 5 a 10 días hábiles (decisión 227): la consola enseña el último día y el aviso a la entidad, la fecha.
    const dueDate = reviewReturnDueDate(review.reviewedAt);
    expect((await loadPendingReviewReturns(db)).find((row) => row.reviewId === review.id)).toMatchObject({ pendingCents: 1_000, returnCents: 1_000, accountVerified: true, dueDate, urgent: false });
    const reviewed = await db.outboxMessage.findMany({ where: { organizationId: organization.id, templateKey: 'chargeback.caseReviewed' }, select: { payloadJson: true } });
    expect(reviewed.map((row) => row.payloadJson)).toContainEqual(expect.objectContaining({ outcome: 'IN_FAVOR', returnCents: 1_000, returnDueDate: dueDate }));
    expect(review.requestTicketId).toBe(requests.get(caseId));
    // Si la entidad vuelve a enviar sus documentos (quizá con otra cuenta), no se transfiere hasta verificarlos, y la consola lo dice.
    await db.organization.update({ where: { id: organization.id }, data: { kybStatus: 'SUBMITTED' } });
    expect((await loadPendingReviewReturns(db)).find((row) => row.reviewId === review.id)).toMatchObject({ accountVerified: false });
    await expect(markReviewReturnTransferred(db, actor, review.id, { reference: 'TRF-2026-0042', expectedPendingCents: 1_000 })).rejects.toMatchObject({ reason: 'ACCOUNT_NOT_VERIFIED' });
    await db.organization.update({ where: { id: organization.id }, data: { kybStatus: 'VERIFIED' } });
    // La conciliación diaria cuadra lo que KORUM debe con la revisión.
    await checkReviewReturns(db, new Date());
    expect(await db.opsAlert.count({ where: { dedupeKey: `RECONCILIATION_MISMATCH:REVIEW_RETURNS:${organization.id}`, status: 'OPEN' } })).toBe(0);

    // La transferencia: con lo que quedaba al hacerla y una referencia sencilla (nunca un enlace).
    await expect(markReviewReturnTransferred(db, actor, review.id, { reference: 'https://banco.example/trf', expectedPendingCents: 1_000 })).rejects.toMatchObject({ reason: 'INVALID', fields: ['reference'] });
    await expect(markReviewReturnTransferred(db, actor, review.id, { reference: 'TRF-2026-0042', expectedPendingCents: 900 })).rejects.toMatchObject({ reason: 'STALE' });
    expect(await markReviewReturnTransferred(db, actor, review.id, { reference: 'TRF-2026-0042', expectedPendingCents: 1_000 })).toMatchObject({ transferredCents: 1_000, entityNotified: true });
    expect(await balance('ORG_REVIEW_RETURNS_PAYABLE', organization.id)).toBe(0);
    expect(await db.chargebackCaseReview.findUniqueOrThrow({ where: { id: review.id } })).toMatchObject({ returnReference: 'TRF-2026-0042', returnedById: actor.userId });
    expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `CHARGEBACK_REVIEW_RETURN_PENDING:review:${review.id}` } })).toMatchObject({ status: 'RESOLVED' });
    expect(await db.outboxMessage.count({ where: { organizationId: organization.id, templateKey: 'chargeback.reviewReturnSent' } })).toBeGreaterThan(0);
    expect(await db.auditLog.count({ where: { action: 'chargeback.review_return_sent', targetId: String(review.id) } })).toBe(1);
    await expect(markReviewReturnTransferred(db, actor, review.id, { reference: 'TRF-2026-0043', expectedPendingCents: 1_000 })).rejects.toMatchObject({ reason: 'ALREADY_RETURNED' });
    // Ya hecha, la base no deja cambiarla.
    await expect(db.chargebackCaseReview.update({ where: { id: review.id }, data: { returnReference: 'OTRA' } })).rejects.toThrow();
    await checkReviewReturns(db, new Date());
    expect(await db.opsAlert.count({ where: { dedupeKey: `RECONCILIATION_MISMATCH:REVIEW_RETURNS:${organization.id}`, status: 'OPEN' } })).toBe(0);
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it('con la tasa de PAYCOMET reclamada, la deshace con su rectificativa y solo el resto es pérdida de KORUM (decisión 225)', async () => {
    const snapshot = await snapshotSettings(db);
    stubInvoicingEnv();
    await ensureCompanyAddress(db);
    await setIssuer(db, true);
    await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { chargebackFeeCents: 1_500 } });
    try {
      const { organization, caseId, debt } = await claimedCase({}, true);
      // 25,00 € del pago + 15,00 € de tasa + 3,15 € de IVA.
      expect(debt.originalCents).toBe(4_315);
      const invoice = await db.invoice.findFirstOrThrow({ where: { entityDebtId: debt.id, rectifiesInvoiceId: null } });
      expect(invoice).toMatchObject({ baseAmountCents: 1_500, taxAmountCents: 315, totalAmountCents: 1_815 });
      const lossesBefore = await balance('CHARGEBACK_LOSSES', organization.id);
      const { actor } = await verifiedSuperadmin(db);
      // Sin los datos del emisor no se puede rectificar: no se revisa a medias.
      await expect(reviewChargebackCase(db, actor, caseId, ask(caseId, 'IN_FAVOR'))).rejects.toMatchObject({ reason: 'INVOICE_UNAVAILABLE' });
      expect(await reviewChargebackCase(db, actor, caseId, ask(caseId, 'IN_FAVOR'), new Date(), undefined, { invoicing: INVOICING })).toMatchObject({ forgivenCents: 4_315, returnCents: 0 });
      const rectification = await db.invoice.findFirstOrThrow({ where: { rectifiesInvoiceId: invoice.id } });
      expect(rectification).toMatchObject({ baseAmountCents: -1_500, taxAmountCents: -315, totalAmountCents: -1_815 });
      // KORUM deja de ingresar la tasa (y su IVA): pierde solo los 25,00 € del pago.
      expect(await balance('CHARGEBACK_LOSSES', organization.id)).toBe(lossesBefore + 2_500);
      expect(await balance('ORG_CLAIMS_RECEIVABLE', organization.id)).toBe(0);
      expect((await getAccountBalance(db, 'CHARGEBACK_FEES_RECOVERED', { organizationId: organization.id })).balanceCents).toBe(0);
      const reviewed = await db.outboxMessage.findMany({ where: { organizationId: organization.id, templateKey: 'chargeback.caseReviewed' }, select: { payloadJson: true } });
      expect(reviewed.map((row) => row.payloadJson)).toContainEqual(expect.objectContaining({ outcome: 'IN_FAVOR', feeReversedCents: 1_815 }));
      expect((await getTrialBalance(db)).balanced).toBe(true);
    } finally {
      await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { chargebackFeeCents: 0 } });
      await restoreSettings(db, snapshot);
    }
  });

  it('con la tasa ya rectificada entera, rebajar el resto y revisar a favor no necesitan la factura: no queda nada de ella que rectificar', async () => {
    const snapshot = await snapshotSettings(db);
    stubInvoicingEnv();
    await ensureCompanyAddress(db);
    await setIssuer(db, true);
    await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { chargebackFeeCents: 1_500 } });
    try {
      const { organization, caseId, debt } = await claimedCase({}, true);
      const { actor } = await verifiedSuperadmin(db);
      // La rebaja de la tasa entera, con su rectificativa.
      await adjustEntityDebt(db, actor, debt.id, { action: 'REDUCE', reason: 'CASE_REVIEW', amountCents: 1_815, expectedOutstandingCents: 4_315, explanation: REVIEW }, new Date(), undefined, { invoicing: INVOICING });
      const rectifications = () => db.invoice.count({ where: { entityDebtId: debt.id, rectifiesInvoiceId: { not: null } } });
      expect(await rectifications()).toBe(1);
      // Sin los datos del emisor: lo que queda es lo reclamado del pago, sin IVA ni factura, y se rebaja igual.
      expect(await adjustEntityDebt(db, actor, debt.id, { action: 'REDUCE', reason: 'CASE_REVIEW', amountCents: 1_000, expectedOutstandingCents: 2_500, explanation: REVIEW }, new Date())).toMatchObject({ outstandingCents: 1_500, rectificationNumber: null });
      expect(await reviewChargebackCase(db, actor, caseId, ask(caseId, 'IN_FAVOR'))).toMatchObject({ forgivenCents: 1_500, returnCents: 0 });
      expect(await rectifications()).toBe(1);
      expect(await balance('ORG_CLAIMS_RECEIVABLE', organization.id)).toBe(0);
      expect((await getAccountBalance(db, 'CHARGEBACK_FEES_RECOVERED', { organizationId: organization.id })).balanceCents).toBe(0);
      expect((await getTrialBalance(db)).balanced).toBe(true);
    } finally {
      await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { chargebackFeeCents: 0 } });
      await restoreSettings(db, snapshot);
    }
  });

  it('con la factura de la tasa aún sin emitir, rebajar y revisar a favor no esperan a la factura: el libro deshace la tasa y el reintento factura solo lo que queda', async () => {
    const snapshot = await snapshotSettings(db);
    stubInvoicingEnv();
    await ensureCompanyAddress(db);
    await setIssuer(db, true);
    await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { chargebackFeeCents: 1_500 } });
    try {
      const { actor } = await verifiedSuperadmin(db);
      // Sin el CIF de la entidad, la factura de la tasa (18,15 € con IVA) queda pendiente.
      const rebated = await claimedCase();
      expect(rebated.debt.originalCents).toBe(4_315);
      expect(await db.invoice.count({ where: { entityDebtId: rebated.debt.id } })).toBe(0);
      // Rebajar 10 € perdona primero la tasa, sin rectificativa (no hay factura que rectificar), y el libro la deshace.
      await adjustEntityDebt(db, actor, rebated.debt.id, { action: 'REDUCE', reason: 'CASE_REVIEW', amountCents: 1_000, expectedOutstandingCents: 4_315, explanation: REVIEW }, new Date());
      expect(await db.invoice.count({ where: { entityDebtId: rebated.debt.id } })).toBe(0);
      const feeLeft = async (organizationId: string) =>
        (await getAccountBalance(db, 'CHARGEBACK_FEES_RECOVERED', { organizationId })).balanceCents + (await getAccountBalance(db, 'TAX_PAYABLE_VAT', { organizationId })).balanceCents;
      expect(await feeLeft(rebated.organization.id)).toBe(815);
      // Con el CIF ya puesto, el reintento factura solo los 8,15 € que quedan de la tasa.
      await db.organization.update({ where: { id: rebated.organization.id }, data: { cif: nextCif(), fiscalAddress: 'Carrer del Mar, 11', postalCode: '08003', city: 'Barcelona' } });
      expect(await retryEntityDebtInvoiceInTx(db, rebated.debt.id, INVOICING, new Date())).toBe('ISSUED');
      expect(await db.invoice.findFirstOrThrow({ where: { entityDebtId: rebated.debt.id, invoiceType: 'F1' } })).toMatchObject({ totalAmountCents: 815 });

      // A favor con la factura aún pendiente: se revisa sin los datos del emisor, la tasa entera deja de ser ingreso y el reintento ya no factura nada.
      const reviewed = await claimedCase();
      const lossesBefore = await balance('CHARGEBACK_LOSSES', reviewed.organization.id);
      expect(await reviewChargebackCase(db, actor, reviewed.caseId, ask(reviewed.caseId, 'IN_FAVOR'))).toMatchObject({ forgivenCents: 4_315, returnCents: 0 });
      expect(await feeLeft(reviewed.organization.id)).toBe(0);
      expect(await balance('CHARGEBACK_LOSSES', reviewed.organization.id)).toBe(lossesBefore + 2_500);
      await db.organization.update({ where: { id: reviewed.organization.id }, data: { cif: nextCif(), fiscalAddress: 'Carrer del Mar, 11', postalCode: '08003', city: 'Barcelona' } });
      expect(await retryEntityDebtInvoiceInTx(db, reviewed.debt.id, INVOICING, new Date())).toBe('NONE');
      expect(await db.invoice.count({ where: { entityDebtId: reviewed.debt.id } })).toBe(0);
      expect((await getTrialBalance(db)).balanced).toBe(true);
    } finally {
      await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { chargebackFeeCents: 0 } });
      await restoreSettings(db, snapshot);
    }
  });

  it('dejada de reclamar la deuda, la revisión a favor aún deshace la tasa entera con su rectificativa y devuelve esa parte de la pérdida (decisión 225)', async () => {
    const snapshot = await snapshotSettings(db);
    stubInvoicingEnv();
    await ensureCompanyAddress(db);
    await setIssuer(db, true);
    await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { chargebackFeeCents: 1_500 } });
    try {
      const { organization, caseId, debt } = await claimedCase({}, true);
      const invoice = await db.invoice.findFirstOrThrow({ where: { entityDebtId: debt.id, rectifiesInvoiceId: null } });
      const lossesBefore = await balance('CHARGEBACK_LOSSES', organization.id);
      const { actor } = await verifiedSuperadmin(db);
      // KORUM deja de reclamarla entera porque no se paga: pérdida de KORUM, y la factura no se toca.
      await adjustEntityDebt(db, actor, debt.id, { action: 'REDUCE', reason: 'UNPAID_WRITE_OFF', amountCents: 4_315, expectedOutstandingCents: 4_315, explanation: 'La entidad no paga y KORUM deja de reclamarla.' }, new Date(), undefined, { invoicing: INVOICING });
      expect(await balance('CHARGEBACK_LOSSES', organization.id)).toBe(lossesBefore + 4_315);
      expect(await db.invoice.count({ where: { rectifiesInvoiceId: invoice.id } })).toBe(0);
      // A favor: nada que perdonar ni devolver, pero la tasa no se debía: deja de ser ingreso con su rectificativa y la pérdida baja en lo mismo.
      expect(await reviewChargebackCase(db, actor, caseId, ask(caseId, 'IN_FAVOR'), new Date(), undefined, { invoicing: INVOICING })).toMatchObject({ forgivenCents: 0, returnCents: 0 });
      expect(await db.invoice.findFirstOrThrow({ where: { rectifiesInvoiceId: invoice.id } })).toMatchObject({ totalAmountCents: -1_815 });
      expect(await balance('CHARGEBACK_LOSSES', organization.id)).toBe(lossesBefore + 2_500);
      expect((await getAccountBalance(db, 'CHARGEBACK_FEES_RECOVERED', { organizationId: organization.id })).balanceCents).toBe(0);
      expect((await getTrialBalance(db)).balanced).toBe(true);
    } finally {
      await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { chargebackFeeCents: 0 } });
      await restoreSettings(db, snapshot);
    }
  });

  it('sin nada pagado solo perdona: no hay transferencia ni alerta', async () => {
    const { organization, caseId, debt } = await claimedCase();
    // La entidad había pedido «Descontad toda la deuda»: con lo perdonado ya no debe nada, se quita sola y el aviso lo dice (decisión 202).
    await db.organization.update({ where: { id: organization.id }, data: { debtFullDeductionAt: new Date() } });
    const { actor } = await verifiedSuperadmin(db);
    expect(await reviewChargebackCase(db, actor, caseId, ask(caseId, 'IN_FAVOR'))).toMatchObject({ forgivenCents: 2_500, returnCents: 0 });
    expect(await db.entityDebt.findUniqueOrThrow({ where: { id: debt.id } })).toMatchObject({ outstandingCents: 0 });
    expect(await db.organization.findUniqueOrThrow({ where: { id: organization.id }, select: { debtFullDeductionAt: true } })).toMatchObject({ debtFullDeductionAt: null });
    expect((await db.outboxMessage.findFirstOrThrow({ where: { organizationId: organization.id, templateKey: 'chargeback.caseReviewed' } })).payloadJson).toMatchObject({ returnCents: 0, fullDeductionOff: true });
    const review = await db.chargebackCaseReview.findUniqueOrThrow({ where: { caseId } });
    expect(await db.opsAlert.count({ where: { dedupeKey: `CHARGEBACK_REVIEW_RETURN_PENDING:review:${review.id}` } })).toBe(0);
    await expect(markReviewReturnTransferred(db, actor, review.id, { reference: 'TRF-1', expectedPendingCents: 100 })).rejects.toMatchObject({ reason: 'NOTHING_TO_RETURN' });
    expect(await balance('ORG_REVIEW_RETURNS_PAYABLE', organization.id)).toBe(0);
  });

  it('si el banco de la entidad le devuelve un pago de esa deuda antes de la transferencia, la transferencia baja en lo mismo y la deuda no revive', async () => {
    const { organization, director, caseId, debt } = await claimedCase();
    const first = await payFromPanel(director, organization.id, debt.id, 1_000);
    const second = await payFromPanel(director, organization.id, debt.id, 600);
    const { actor } = await verifiedSuperadmin(db);
    expect(await reviewChargebackCase(db, actor, caseId, ask(caseId, 'IN_FAVOR'))).toMatchObject({ forgivenCents: 900, returnCents: 1_600 });
    const review = await db.chargebackCaseReview.findUniqueOrThrow({ where: { caseId } });

    // El banco le devuelve el pago de 6 €: KORUM ya solo le debe 10 €, y la deuda sigue saldada.
    expect(await deliver('CHARGEBACK', second, 600)).toMatchObject({ status: 200 });
    expect(await db.chargebackCaseReview.findUniqueOrThrow({ where: { id: review.id } })).toMatchObject({ returnOffsetCents: 600 });
    // Liquidaciones, en «Vuestros pagos», sabe que ese pago no volvió a deberse (dice que baja la transferencia).
    const panelPayment = async (order: string) => (await loadCampaignPayouts(db, TEST_HMAC_SECRET, director, organization.id)).debts.payments.find((row) => row.order === order);
    expect(await panelPayment(second)).toMatchObject({ status: 'CHARGEBACK', appliedCents: 600, revivedCents: 0 });
    // El aviso del contracargo dice que no vuelve a deberse y lo que aún queda por transferir.
    expect((await db.outboxMessage.findFirstOrThrow({ where: { organizationId: organization.id, templateKey: 'debt.paymentChargedBack' } })).payloadJson).toMatchObject({ reversedCents: 0, reviewOffsetCents: 600, reviewPendingCents: 1_000 });
    expect(await db.entityDebt.findUniqueOrThrow({ where: { id: debt.id } })).toMatchObject({ outstandingCents: 0 });
    expect(await balance('ORG_REVIEW_RETURNS_PAYABLE', organization.id)).toBe(1_000);
    expect((await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `CHARGEBACK_REVIEW_RETURN_PENDING:review:${review.id}` } })).detailJson).toMatchObject({ pendingCents: 1_000 });
    await checkReviewReturns(db, new Date());
    expect(await db.opsAlert.count({ where: { dedupeKey: `RECONCILIATION_MISMATCH:REVIEW_RETURNS:${organization.id}`, status: 'OPEN' } })).toBe(0);
    await expect(markReviewReturnTransferred(db, actor, review.id, { reference: 'TRF-2026-0044', expectedPendingCents: 1_600 })).rejects.toMatchObject({ reason: 'STALE' });
    expect(await markReviewReturnTransferred(db, actor, review.id, { reference: 'TRF-2026-0044', expectedPendingCents: 1_000 })).toMatchObject({ transferredCents: 1_000 });
    // El aviso de la transferencia cuadra con lo anunciado: 16 € anunciados, 6 € ya devueltos por su banco, 10 € transferidos.
    expect((await db.outboxMessage.findFirstOrThrow({ where: { organizationId: organization.id, templateKey: 'chargeback.reviewReturnSent' } })).payloadJson).toMatchObject({ amountCents: 1_000, returnCents: 1_600, offsetCents: 600, reference: 'TRF-2026-0044' });
    expect(await balance('ORG_REVIEW_RETURNS_PAYABLE', organization.id)).toBe(0);
    expect((await getTrialBalance(db)).balanced).toBe(true);

    // Si su banco le devuelve después el otro pago, la entidad lo tendría dos veces (la transferencia y la devolución): esos 10 € vuelven a deberse.
    expect(await deliver('CHARGEBACK', first, 1_000)).toMatchObject({ status: 200 });
    expect(await db.entityDebt.findUniqueOrThrow({ where: { id: debt.id } })).toMatchObject({ outstandingCents: 1_000, settledAt: null });
    expect(await panelPayment(first)).toMatchObject({ status: 'CHARGEBACK', appliedCents: 1_000, revivedCents: 1_000 });
    expect(await balance('ORG_CLAIMS_RECEIVABLE', organization.id)).toBe(1_000);
    expect(await balance('ORG_REVIEW_RETURNS_PAYABLE', organization.id)).toBe(0);
    expect(await db.chargebackCaseReview.findUniqueOrThrow({ where: { id: review.id } })).toMatchObject({ returnOffsetCents: 600 });
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it('si el banco le devuelve todo lo pagado antes de la transferencia, ya no queda nada que transferir y la alerta se cierra', async () => {
    const { organization, director, caseId, debt } = await claimedCase();
    const order = await payFromPanel(director, organization.id, debt.id, 1_000);
    const { actor } = await verifiedSuperadmin(db);
    await reviewChargebackCase(db, actor, caseId, ask(caseId, 'IN_FAVOR'));
    const review = await db.chargebackCaseReview.findUniqueOrThrow({ where: { caseId } });
    expect(await deliver('CHARGEBACK', order, 1_000)).toMatchObject({ status: 200 });
    expect(await db.entityDebt.findUniqueOrThrow({ where: { id: debt.id } })).toMatchObject({ outstandingCents: 0 });
    expect((await db.outboxMessage.findFirstOrThrow({ where: { organizationId: organization.id, templateKey: 'debt.paymentChargedBack' } })).payloadJson).toMatchObject({ reversedCents: 0, reviewOffsetCents: 1_000, reviewPendingCents: 0 });
    expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `CHARGEBACK_REVIEW_RETURN_PENDING:review:${review.id}` } })).toMatchObject({ status: 'RESOLVED' });
    await expect(markReviewReturnTransferred(db, actor, review.id, { reference: 'TRF-1', expectedPendingCents: 1_000 })).rejects.toMatchObject({ reason: 'NOTHING_TO_RETURN' });
    expect(await balance('ORG_REVIEW_RETURNS_PAYABLE', organization.id)).toBe(0);
    await checkReviewReturns(db, new Date());
    expect(await db.opsAlert.count({ where: { dedupeKey: `RECONCILIATION_MISMATCH:REVIEW_RETURNS:${organization.id}`, status: 'OPEN' } })).toBe(0);
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });
});

describe('QA-PAY28c · la baja espera la transferencia de una revisión', () => {
  it('lo que KORUM aún debe a la entidad tras revisar un contracargo cuenta como dinero por mover a su nombre', async () => {
    const organization = await createOrganization(db, { kybStatus: 'VERIFIED' });
    created.push(organization.id);
    expect(await entityHasPendingMoney(db, organization.id)).toBe(false);
    await postJournal(db, {
      idempotencyKey: `test:review-return:${organization.id}`,
      kind: 'CHARGEBACK_REVIEW',
      description: 'Revisión a favor de la entidad (prueba)',
      organizationId: organization.id,
      lines: chargebackReviewLines({ organizationId: organization.id, forgivenCents: 0, returnCents: 700 })
    });
    // Mientras KORUM no le transfiera esos 7 €, la baja no empieza los 30 días ni se cierra la entidad.
    expect(await entityHasPendingMoney(db, organization.id)).toBe(true);
  });
});

describe('N80 · el tope de una campaña al 0 % no cuenta lo que KORUM reclama tras un contracargo (decisión 213)', () => {
  it('reclamado, la comisión que correspondía se calcula sin ese cobro, también después de pagarlo; revisado a favor de la entidad, vuelve a contar', async () => {
    const EXEMPT = { category: 'Solidaridad y Becas', bracketFeeCents: 0, exemptPurposeType: 'NGO_DONATION', exemptPayeeName: 'Banco de Alimentos' } as const;
    const { organization, director, initiative, caseId, debt: claimedDebt } = await claimedCase(EXEMPT);
    await db.initiative.update({ where: { id: initiative.id }, data: { status: 'CLOSED', raisedCents: 50_000 } });
    const global = await db.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' } });
    const bracket = bracketConfigFor(global);
    const commissionOf = (cents: number) => calculateBracketFeeCents(cents, 0, bracket).feeCents;
    expect(commissionOf(50_000)).toBeGreaterThan(commissionOf(47_500));
    const candidate = async () => (await loadBreachCandidates(db, organization.id)).find((row) => row.initiativeId === initiative.id)?.exemptMisuse;
    // Lo reclamado (25 €) la entidad ya lo devuelve: el tope es la comisión de 475 €, no la de 500 €.
    expect(await candidate()).toEqual({ commissionCents: commissionOf(47_500), imposedCents: 0, capCents: commissionOf(47_500) });
    // Pagado en parte desde el panel (5 €), sigue reclamado (KORUM lo cobró): el tope no cambia (validación del promotor, 2026-12-09).
    await payFromPanel(director, organization.id, claimedDebt.id, 500);
    expect((await db.entityDebt.findUniqueOrThrow({ where: { id: claimedDebt.id } })).outstandingCents).toBe(2_000);
    expect(await candidate()).toEqual({ commissionCents: commissionOf(47_500), imposedCents: 0, capCents: commissionOf(47_500) });
    // Rebajado en parte desde «Deudas» (10 €), KORUM solo sigue reclamando 15 €: el tope es la comisión de 485 €.
    const { actor } = await verifiedSuperadmin(db);
    const debt = await db.entityDebt.findFirstOrThrow({ where: { chargebackCaseId: caseId } });
    await adjustEntityDebt(db, actor, debt.id, { action: 'REDUCE', reason: 'CASE_REVIEW', amountCents: 1_000, expectedOutstandingCents: debt.outstandingCents, explanation: REVIEW });
    expect(await candidate()).toEqual({ commissionCents: commissionOf(48_500), imposedCents: 0, capCents: commissionOf(48_500) });
    // Revisado a favor de la entidad, KORUM ya no se lo reclama: vuelve a contar entero.
    await reviewChargebackCase(db, actor, caseId, ask(caseId, 'IN_FAVOR'));
    expect(await candidate()).toEqual({ commissionCents: commissionOf(50_000), imposedCents: 0, capCents: commissionOf(50_000) });
  });
  it('con la tasa de PAYCOMET reclamada (decisión 225), el tope solo resta lo que llegó a la campaña; rebajar primero baja la tasa', async () => {
    const snapshot = await snapshotSettings(db);
    stubInvoicingEnv();
    await ensureCompanyAddress(db);
    await setIssuer(db, true);
    await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { chargebackFeeCents: 1_500 } });
    try {
      const EXEMPT = { category: 'Solidaridad y Becas', bracketFeeCents: 0, exemptPurposeType: 'NGO_DONATION', exemptPayeeName: 'Banco de Alimentos' } as const;
      const { organization, initiative, debt } = await claimedCase(EXEMPT, true);
      expect(debt.originalCents).toBe(4_315);
      await db.initiative.update({ where: { id: initiative.id }, data: { status: 'CLOSED', raisedCents: 50_000 } });
      const bracket = bracketConfigFor(await db.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' } }));
      const commissionOf = (cents: number) => calculateBracketFeeCents(cents, 0, bracket).feeCents;
      const candidate = async () => (await loadBreachCandidates(db, organization.id)).find((row) => row.initiativeId === initiative.id)?.exemptMisuse;
      // La tasa (18,15 € con IVA) no es dinero de la campaña: el tope resta solo los 25 €.
      expect(await candidate()).toMatchObject({ commissionCents: commissionOf(47_500) });
      // Rebajar 10 € se lleva primero la tasa: lo reclamado de la campaña sigue siendo 25 €.
      const { actor } = await verifiedSuperadmin(db);
      await adjustEntityDebt(db, actor, debt.id, { action: 'REDUCE', reason: 'CASE_REVIEW', amountCents: 1_000, expectedOutstandingCents: 4_315, explanation: REVIEW }, new Date(), undefined, { invoicing: INVOICING });
      expect(await candidate()).toMatchObject({ commissionCents: commissionOf(47_500) });
    } finally {
      await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { chargebackFeeCents: 0 } });
      await restoreSettings(db, snapshot);
    }
  });
});
