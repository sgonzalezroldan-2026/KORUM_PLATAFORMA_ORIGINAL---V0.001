import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildBiInitiativeRow } from '@/core/finance/bi-aggregate';
import { DEFAULT_DEBT_RULES, debtFullCollectionBaseAt, fullCollectionAt, fullCollectionShownFrom, type DebtRules } from '@/core/finance/entity-debt-rules';
import { getAccountBalance, getTrialBalance } from '@/core/finance/ledger.service';
import { bpsOf } from '@/core/finance/money';
import { reserveInitiativeQuotas } from '@/core/finance/quota-reservation';
import { campaignExpiryHandler } from '@/core/jobs/handlers/campaign-expiry';
import { checkEntityCharges } from '@/core/jobs/handlers/entity-charge-checks';
import { massRefundHandler } from '@/core/jobs/handlers/mass-refund';
import { checkRefundsPayable, flagStuckNotices } from '@/core/jobs/handlers/refund-checks';
import type { JobDeps } from '@/core/jobs/job-types';
import { computeSignatureHash, payoutDigestFor } from '@/core/security/signature-hash';
import { madridIsoDate } from '@/core/studio/studio-draft';
import { reserveTickets } from '@/core/ticketing/ticket-reservation.service';
import type { KorumPrismaClient } from '@/lib/prisma';
import { loadGatewayRates } from '@/repositories/gateway-rates.repository';
import { TenantAccessError, type SessionActor } from '@/repositories/tenant-guard';
import { loadBiFacts, loadGlobalRules } from '@/services/admin/bi-facts';
import { announceClosure, suspendEntity } from '@/services/admin/entity-standing.service';
import { adjustEntityDebt } from '@/services/admin/entity-debts-admin.service';
import { setDebtFullDeduction } from '@/services/debts/debt-full-deduction';
import { DebtRefundNotAllowedError, debtRefundRejectedKey, debtRefundStuckKey, refundPendingDebtPaymentExcesses, resolveStuckDebtRefund } from '@/services/debts/debt-payment-refunds';
import { loadDebtPaymentResult, settleSimulatedDebtPayment, startDebtPayment } from '@/services/debts/debt-payments';
import { loadGlobalDebtRules } from '@/services/debts/entity-debts';
import { loadCampaignPayouts } from '@/services/panel/campaign-payouts-data';
import { payoutFiguresWithCharge } from '@/services/payments/entity-charge';
import { formatBankDateTime, MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { handlePaymentWebhook } from '@/services/payments/paycomet-webhook.service';
import { PaymentProviderError, type PaymentProvider } from '@/services/payments/payment-provider';
import { approvePayout } from '@/services/payments/split-transfer.service';
import { cancelEvent } from '@/services/ticketing/event-schedule.service';
import { cifSequence, ensureCompanyAddress, INVOICING, QR_SECRET, restoreSettings, setIssuer, snapshotSettings, stubInvoicingEnv, type SettingsSnapshot } from './invoice-support';
import { createInitiative, createOrganization, createTestClient, createUser, table, TEST_HMAC_SECRET, testJobDeps, uniqueId, verifiedSuperadmin } from './test-database';

/**
 * QA-PAY27 · Sprint 5.20c2 contra PostgreSQL real (decisiones 188, 195 y 200 a 206): la entidad paga lo que debe desde su panel.
 *
 * - Una persona firmante, con su segundo factor, paga una deuda o todas, entera o una parte (mínimo 5 € salvo que quede menos), con la página de PAYCOMET. Lo
 *   que baja la deuda es el aviso de PAYCOMET, una sola vez, con su asiento y su movimiento; la comisión de PAYCOMET la asume KORUM.
 * - Si otra cosa bajó la deuda mientras se pagaba, lo que sobra se devuelve entero (tarea `MASS_REFUND`), con sus reintentos y, si no se sabe si se hizo, lo
 *   resuelve el Super-Admin. La conciliación de lo pendiente de devolver lo cuenta.
 * - Un contracargo deshace el pago: la deuda vuelve a como estaba, con su plazo, y la consola lo ve.
 * - Pagar toda la deuda vencida levanta sola la suspensión por esa deuda, salvo con un cierre anunciado.
 * - «Descontad toda la deuda»: cada liquidación descuenta todo lo que cabe hasta saldarla y la marca se quita sola al saldarla.
 * - Un pago y una liquidación que se cruzan nunca cobran más de lo que se debe.
 */

const secrets = { accountCode: 'KORUMOCK', terminal: '1', password: 'contraseña-de-integración-pago-de-deudas' };
const SIGNATURE_SECRET = 'secreto-de-integracion-de-las-firmas-pago-de-deudas-01';
const DAY = 86_400_000;
const HOUR = 3_600_000;
const REFUND_FEE = 30;
const CHARGEBACK_FEE = 1_500;
const ADDRESS = { fiscalAddress: 'Carrer del Mar, 9', postalCode: '08003', city: 'Barcelona' };
const EXPLANATION = 'Acordado con la Presidencia de la entidad tras revisar las devoluciones.';
const FACTS = 'La entidad no ha pagado su deuda vencida con KORUM dentro del plazo.';
const RULES: DebtRules = { ...DEFAULT_DEBT_RULES, smallCents: 0 };
const nextCif = cifSequence(5_800_000);
const startedAt = new Date();
let db: KorumPrismaClient;
let mock: MockPaycometProvider;
let refundFailure: PaymentProviderError | null = null;
let jobDeps: JobDeps;
let snapshot: SettingsSnapshot;
let previousRules: DebtRules = DEFAULT_DEBT_RULES;
let previous = { refundFeeCents: 0, chargebackFeeCents: 0 };
const created: string[] = [];

const rulesData = (rules: DebtRules) => ({ debtTermDays: rules.termDays, debtFullCollectionDays: rules.fullCollectionDays, debtSmallCents: rules.smallCents, debtInTermBps: rules.inTermBps, debtOverdueBps: rules.overdueBps });

beforeAll(async () => {
  stubInvoicingEnv();
  db = createTestClient();
  mock = new MockPaycometProvider({ secrets, failRefund: () => refundFailure });
  jobDeps = { ...testJobDeps(), paymentProvider: async () => mock, invoicingProvider: () => { throw new Error('sin facturación'); }, refundOriginalIp: async () => '10.0.0.1' };
  const config = await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
  previous = { refundFeeCents: config.refundFeeCents, chargebackFeeCents: config.chargebackFeeCents };
  previousRules = await loadGlobalDebtRules(db);
  await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { refundFeeCents: REFUND_FEE, chargebackFeeCents: CHARGEBACK_FEE, ...rulesData(RULES) } });
  snapshot = await snapshotSettings(db);
  await ensureCompanyAddress(db);
  await setIssuer(db, true);
});

afterAll(async () => {
  refundFailure = null;
  await db.outboxMessage.deleteMany({ where: { status: 'PENDING', OR: [{ organizationId: { in: created } }, { templateKey: { startsWith: 'debt.' }, createdAt: { gte: startedAt } }] } });
  await db.opsAlert.updateMany({ where: { status: 'OPEN', organizationId: { in: created } }, data: { status: 'RESOLVED', resolvedAt: new Date() } });
  await db.initiative.updateMany({ where: { organizationId: { in: created }, status: { in: ['GOAL_REACHED', 'FUNDRAISING'] } }, data: { status: 'CANCELLED' } });
  await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { ...previous, ...rulesData(previousRules) } });
  await restoreSettings(db, snapshot);
  vi.unstubAllEnvs();
  await db.$disconnect();
});

const ctx = (now: Date) => ({ db, now, batchSize: 50, deps: jobDeps });
const actorFor = (userId: string, organizationId: string, role: 'DIRECTOR' | 'COSIGNER', secondFactor = true): Extract<SessionActor, { kind: 'user' }> => ({ kind: 'user', userId, isSuperadmin: false, memberships: [{ organizationId, role }], secondFactor });
const deps = () => ({ db, provider: mock, hmacSecret: TEST_HMAC_SECRET });

/** Entidad verificada, con email general, sus dos firmantes y unos Gastos de gestión digital de 0,30 € + 5 % por entrada. */
async function team() {
  const organization = await createOrganization(db, {
    customRules: true,
    paycometSplitId: uniqueId('split'),
    kybStatus: 'VERIFIED',
    maintAnnualCapCents: 100_000,
    ticketFeeFixedCents: 30,
    ticketFeeBps: 500,
    generalEmail: `${uniqueId('general')}@pruebas.example`,
    cif: nextCif(),
    ...ADDRESS
  });
  created.push(organization.id);
  const director = await createUser(db, { twoFactorEnabled: true });
  const cosigner = await createUser(db, { twoFactorEnabled: true });
  await db.organizationMember.createMany({ data: [{ organizationId: organization.id, userId: director.id, role: 'DIRECTOR' }, { organizationId: organization.id, userId: cosigner.id, role: 'COSIGNER' }] });
  return { organization, director: actorFor(director.id, organization.id, 'DIRECTOR'), cosigner: actorFor(cosigner.id, organization.id, 'COSIGNER') };
}

async function eventIn(organizationId: string, title: string) {
  const initiative = await createInitiative(db, organizationId, { status: 'FUNDRAISING', format: 'TICKETING', category: 'Taquilla', title, ticketSubtype: 'EVENT', ticketPriceCents: 500, ticketMax: 20, ticketFeeMode: 'ADD', goalCents: 10_000, maintFeeCents: 0 });
  await reserveInitiativeQuotas(db, initiative.id);
  return initiative;
}

async function buyTicket(initiativeId: number) {
  const reservation = await reserveTickets(db, { initiativeId, quantity: 1, buyer: { guestEmail: `${uniqueId('familia')}@pruebas.example` }, paymentMethod: 'BIZUM' });
  const { rawBody, contentType } = mock.buildNotification({ kind: 'PAYMENT', order: reservation.paycometOrder, amountCents: reservation.totalChargedCents });
  expect(await handlePaymentWebhook(db, mock, rawBody, contentType, new Date(), { qrSecret: QR_SECRET })).toEqual({ status: 200, outcome: 'PROCESSED' });
  return reservation;
}

async function runMassRefund(initiativeId: number): Promise<void> {
  for (let round = 0; round < 40; round += 1) {
    await massRefundHandler(ctx(new Date()));
    const pending = await db.contribution.count({ where: { initiativeId, type: 'TICKET', OR: [{ status: 'REFUND_PENDING' }, { status: 'COMPLETED' }] } });
    if (pending === 0 && (await db.initiative.findUniqueOrThrow({ where: { id: initiativeId } })).status !== 'REFUNDING') {
      await massRefundHandler(ctx(new Date()));
      return;
    }
  }
  throw new Error(`MASS_REFUND no terminó con la iniciativa ${initiativeId}`);
}

/** Una deuda de verdad, de más de 10 €: la entidad cancela un evento con 10 entradas vendidas; todo se devuelve y el cargo entero queda como deuda. */
async function debtOf(organizationId: string, director: SessionActor) {
  const initiative = await eventIn(organizationId, 'Concierto cancelado');
  for (let index = 0; index < 10; index += 1) await buyTicket(initiative.id);
  expect(await cancelEvent(db, director, organizationId, { initiativeId: initiative.id })).toMatchObject({ status: 'REFUNDING' });
  await runMassRefund(initiative.id);
  const charge = await db.entityRefundCharge.findUniqueOrThrow({ where: { initiativeId: initiative.id } });
  const debt = await db.entityDebt.findUniqueOrThrow({ where: { entityRefundChargeId: charge.id } });
  expect(debt.outstandingCents).toBeGreaterThan(1_000);
  return debt;
}

/** Una venta de la entidad con `tickets` entradas de 5 €, llegada a su fecha y liquidable. */
async function reachedSale(organizationId: string, tickets: number) {
  const initiative = await eventIn(organizationId, 'Festival de primavera');
  for (let index = 0; index < tickets; index += 1) await buyTicket(initiative.id);
  await db.initiative.update({ where: { id: initiative.id }, data: { closesAt: new Date(Date.now() - 60_000) } });
  await campaignExpiryHandler(ctx(new Date()));
  expect((await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).status).toBe('GOAL_REACHED');
  return initiative;
}

/** Liquidación firmada por las dos personas con las cifras de `at`, como la pide y la firma el panel. */
async function signedPayout(organizationId: string, initiativeId: number, at: Date) {
  const initiative = await db.initiative.findUniqueOrThrow({ where: { id: initiativeId } });
  const { figures } = await payoutFiguresWithCharge(db, initiative, at);
  const payout = await db.escrowPayout.create({
    data: { purposeConfirmedAt: at, organizationId, initiativeId, destinationType: 'ORGANIZATION', beneficiaryName: 'Entidad', netPaidCents: figures.netPaidCents, korumFeeSettledCents: figures.korumFeeSettledCents, debtCollectedCents: figures.debt.collectedCents }
  });
  const { paycometSplitId } = await db.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { paycometSplitId: true } });
  const digest = payoutDigestFor(SIGNATURE_SECRET, { ...payout, providerInvoiceFile: null }, paycometSplitId);
  const members = await db.organizationMember.findMany({ where: { organizationId, role: { in: ['DIRECTOR', 'COSIGNER'] } } });
  for (const membership of members) {
    const role = membership.role as 'DIRECTOR' | 'COSIGNER';
    const signedAt = new Date();
    const otpVerifiedAt = new Date();
    const signatureHash = computeSignatureHash(SIGNATURE_SECRET, { organizationId, targetType: 'ESCROW_PAYOUT', targetId: payout.id, targetDigest: digest, signerUserId: membership.userId, signerRole: role, membershipId: membership.id, signedAt, otpVerifiedAt });
    await db.doubleCheckSignature.create({ data: { organizationId, targetType: 'ESCROW_PAYOUT', payoutId: payout.id, signerUserId: membership.userId, signerRole: role, signatureHash, targetDigest: digest, membershipId: membership.id, signedAt, otpVerifiedAt } });
  }
  return { payout, figures };
}

/** Las deudas vivas de la entidad, como las enseña el formulario en un pago de «todas» (obligatorias desde N110). */
const shownNow = async (organizationId: string) => (await db.entityDebt.findMany({ where: { organizationId, settledAt: null }, select: { id: true } })).map((debt) => debt.id);

/** Empieza un pago desde el panel y devuelve su pedido (la página de pago simulada lo lleva en `pedido`). En un pago de «todas», con las deudas de ahora. */
async function startPayment(actor: SessionActor, organizationId: string, payload: { debtId: number | null; amountCents: number; method?: 'CARD' | 'BIZUM' }, now = new Date()) {
  const shown = payload.debtId === null ? { shownDebtIds: await shownNow(organizationId) } : {};
  const result = await startDebtPayment(deps(), actor, organizationId, { payload: { method: 'CARD', ...shown, ...payload }, locale: 'es', ip: '10.0.0.9' }, now);
  expect(result.status).toBe('REDIRECT');
  const url = result.status === 'REDIRECT' ? result.url : '';
  expect(url).toContain('/liquidaciones/pago-deuda/simulador?');
  const order = /pedido=(KE[0-9A-F]{16})/.exec(url)?.[1];
  if (!order) throw new Error(`Sin pedido en ${url}`);
  return order;
}

/** El aviso de PAYCOMET, firmado, entregado al webhook de verdad (sin pasar por el simulador, que devuelve lo que sobra al momento). */
async function notify(kind: 'PAYMENT' | 'REFUND' | 'CHARGEBACK', order: string, amountCents: number, at = new Date(), response: 'OK' | 'KO' = 'OK') {
  const { rawBody, contentType } = mock.buildNotification({ kind, order, amountCents, response, bankDateTime: formatBankDateTime(at) });
  return handlePaymentWebhook(db, mock, rawBody, contentType, at);
}

type Entry = { account: string; direction: string; amountCents: number };
const sumOf = (entries: readonly Entry[], account: string, direction: 'DEBIT' | 'CREDIT') => entries.filter((entry) => entry.account === account && entry.direction === direction).reduce((sum, entry) => sum + entry.amountCents, 0);
const debtRow = (id: number) => db.entityDebt.findUniqueOrThrow({ where: { id } });
const paymentRow = (order: string) => db.entityDebtPayment.findUniqueOrThrow({ where: { paycometOrder: order } });
const journalOf = (order: string, kind: 'ENTITY_DEBT_PAYMENT' | 'ENTITY_DEBT_PAYMENT_REFUND' | 'ENTITY_DEBT_PAYMENT_CHARGEBACK' | 'GATEWAY_FEE' | 'CHARGEBACK_FEE') =>
  db.ledgerJournal.findMany({ where: { paycometReference: order, kind }, include: { entries: true } });
const balanceOf = async (account: 'ORG_CHARGES_RECEIVABLE' | 'REFUNDS_PAYABLE', organizationId: string) => (await getAccountBalance(db, account, { organizationId })).balanceCents;

/** Las dos conciliaciones diarias que mira un pago de deuda: lo que se debe y lo pendiente de devolver, por entidad. */
async function expectReconciled(organizationId: string) {
  await checkEntityCharges(db, new Date());
  expect(await db.opsAlert.count({ where: { dedupeKey: `RECONCILIATION_MISMATCH:ENTITY_CHARGES:${organizationId}`, status: 'OPEN' } })).toBe(0);
  const outstanding = await db.entityDebt.aggregate({ where: { organizationId, origin: 'REFUND_CHARGE' }, _sum: { outstandingCents: true } });
  expect(await balanceOf('ORG_CHARGES_RECEIVABLE', organizationId)).toBe(outstanding._sum.outstandingCents ?? 0);
  await checkRefundsPayable(db, new Date());
  expect(await db.opsAlert.count({ where: { dedupeKey: `RECONCILIATION_MISMATCH:REFUNDS:${organizationId}`, status: 'OPEN' } })).toBe(0);
}

describe('QA-PAY27 · empezar a pagar', () => {
  it('solo quien firma por la entidad, con su segundo factor; el importe lo comprueba el servidor con lo que se debe hoy', async () => {
    const { organization, director, cosigner } = await team();
    const debt = await debtOf(organization.id, director);
    const start = (actor: SessionActor, payload: unknown) => startDebtPayment(deps(), actor, organization.id, { payload, locale: 'es', ip: '10.0.0.9' });
    const shownDebtIds = await shownNow(organization.id);

    // Un pago de «todas» sin las deudas que se enseñaron no empieza (N110).
    expect(await start(director, { debtId: null, amountCents: 500, method: 'CARD' })).toEqual({ status: 'REJECTED', reason: 'INVALID_INPUT' });
    expect(await start(director, { debtId: null, amountCents: 499, method: 'CARD', shownDebtIds })).toEqual({ status: 'REJECTED', reason: 'BELOW_MINIMUM' });
    expect(await start(director, { debtId: debt.id, amountCents: debt.outstandingCents + 1, method: 'CARD' })).toEqual({ status: 'REJECTED', reason: 'ABOVE_OUTSTANDING' });
    expect(await start(director, { debtId: 2_147_483_000, amountCents: 500, method: 'CARD' })).toEqual({ status: 'REJECTED', reason: 'NOT_FOUND' });
    expect(await start(director, { debtId: null, amountCents: 500, method: 'PAYPAL' })).toEqual({ status: 'REJECTED', reason: 'INVALID_INPUT' });
    expect(await start(director, { debtId: null, amountCents: 5.5, method: 'CARD' })).toEqual({ status: 'REJECTED', reason: 'INVALID_INPUT' });
    expect(await start(director, { debtId: null, amountCents: 500, method: 'CARD', organizationId: 'otra' })).toEqual({ status: 'REJECTED', reason: 'INVALID_INPUT' });

    // La deuda de otra entidad no se puede pagar desde esta: no existe para ella.
    const other = await team();
    const otherDebt = await debtOf(other.organization.id, other.director);
    expect(await start(director, { debtId: otherDebt.id, amountCents: 500, method: 'CARD' })).toEqual({ status: 'REJECTED', reason: 'NOT_FOUND' });
    // Quien firma por otra entidad, el Super-Admin o quien no tiene el segundo factor no pueden empezar un pago aquí, y queda en la auditoría.
    await expect(start(other.director, { debtId: null, amountCents: 500, method: 'CARD' })).rejects.toBeInstanceOf(TenantAccessError);
    const { admin } = await verifiedSuperadmin(db);
    await expect(start({ kind: 'user', userId: admin.id, isSuperadmin: true, memberships: [], secondFactor: true }, { debtId: null, amountCents: 500, method: 'CARD' })).rejects.toBeInstanceOf(TenantAccessError);
    await expect(start(actorFor(cosigner.userId, organization.id, 'COSIGNER', false), { debtId: null, amountCents: 500, method: 'CARD' })).rejects.toBeInstanceOf(TenantAccessError);
    expect(await db.auditLog.count({ where: { action: 'tenant.access_denied', organizationId: organization.id, metadataJson: { path: ['reason'], equals: 'SECOND_FACTOR_REQUIRED' } } })).toBe(1);
    expect(await db.entityDebtPayment.count({ where: { organizationId: organization.id } })).toBe(0);
    await expect(loadDebtPaymentResult(db, other.director, organization.id, 'KE0123456789ABCDEF')).rejects.toBeInstanceOf(TenantAccessError);

    // Si quedan menos de 5 €, se paga lo que queda.
    await adjustEntityDebt(db, (await verifiedSuperadmin(db)).actor, debt.id, { action: 'REDUCE', reason: 'UNPAID_WRITE_OFF', amountCents: debt.outstandingCents - 320, expectedOutstandingCents: debt.outstandingCents, explanation: EXPLANATION });
    expect(await start(cosigner, { debtId: null, amountCents: 300, method: 'BIZUM', shownDebtIds: await shownNow(organization.id) })).toEqual({ status: 'REJECTED', reason: 'BELOW_MINIMUM' });
    const order = await startPayment(cosigner, organization.id, { debtId: null, amountCents: 320, method: 'BIZUM' });
    expect(await paymentRow(order)).toMatchObject({ status: 'PENDING', amountCents: 320, debtId: null, paymentMethod: 'BIZUM', payerUserId: cosigner.userId });
    expect(await db.auditLog.findFirstOrThrow({ where: { action: 'entity_debt.payment_started', organizationId: organization.id } })).toMatchObject({ actorType: 'USER', actorUserId: cosigner.userId });
  });
});

describe('QA-PAY27 · el pago, la deuda y el libro mayor', () => {
  it('un pago que el banco no autoriza no toca nada; uno cobrado baja la deuda una sola vez, con su asiento, la comisión de PAYCOMET a cargo de KORUM y el justificante a quienes firman', async () => {
    const { organization, director } = await team();
    const debt = await debtOf(organization.id, director);
    const total = debt.outstandingCents;

    // Primero, un pago que el banco no autoriza: queda fallido y se puede volver a intentar al momento.
    const failed = await startPayment(director, organization.id, { debtId: null, amountCents: 600 });
    expect(await settleSimulatedDebtPayment(db, mock, director, organization.id, { order: failed, approve: false })).toBe('SETTLED');
    expect(await paymentRow(failed)).toMatchObject({ status: 'FAILED', appliedCents: 0 });
    expect(await loadDebtPaymentResult(db, director, organization.id, failed)).toMatchObject({ status: 'FAILED', outstandingCents: total, paid: [] });
    expect(await db.auditLog.count({ where: { action: 'entity_debt.payment_failed', targetId: String((await paymentRow(failed)).id) } })).toBe(1);
    expect((await debtRow(debt.id)).outstandingCents).toBe(total);

    // Una parte. Mientras espera a PAYCOMET no se empieza otro pago (30 minutos), y el panel lo dice.
    const order = await startPayment(director, organization.id, { debtId: null, amountCents: 600 });
    expect(await startDebtPayment(deps(), director, organization.id, { payload: { debtId: null, amountCents: 600, method: 'CARD', shownDebtIds: await shownNow(organization.id) }, locale: 'es', ip: null })).toEqual({ status: 'REJECTED', reason: 'PAYMENT_IN_PROGRESS' });
    const pendingView = await loadCampaignPayouts(db, SIGNATURE_SECRET, director, organization.id);
    expect(pendingView.debts.paymentInProgress).toMatchObject({ order, status: 'PENDING', amountCents: 600 });
    expect(await loadDebtPaymentResult(db, director, organization.id, order)).toMatchObject({ status: 'PENDING' });

    const paidAt = new Date();
    expect(await notify('PAYMENT', order, 600, paidAt)).toMatchObject({ status: 200, outcome: 'PROCESSED' });
    const payment = await paymentRow(order);
    expect(payment).toMatchObject({ status: 'COMPLETED', appliedCents: 600, excessCents: 0, excessRefundedAt: null });
    expect(payment.paycometAuthCode).not.toBeNull();
    expect(await debtRow(debt.id)).toMatchObject({ outstandingCents: total - 600, settledAt: null });
    expect(await db.entityDebtMovement.findMany({ where: { debtPaymentId: payment.id }, select: { debtId: true, kind: true, amountCents: true } })).toEqual([{ debtId: debt.id, kind: 'PANEL_PAYMENT', amountCents: 600 }]);
    const [payin] = await journalOf(order, 'ENTITY_DEBT_PAYMENT');
    expect(sumOf(payin!.entries, 'PSP_CLEARING', 'DEBIT')).toBe(600);
    expect(sumOf(payin!.entries, 'ORG_CHARGES_RECEIVABLE', 'CREDIT')).toBe(600);
    expect(payin!.initiativeId).toBeNull();
    // La comisión de PAYCOMET de este cobro, a cargo de KORUM (la entidad paga lo que debe y nada más).
    const rates = await loadGatewayRates(db, organization.id);
    const gatewayCents = bpsOf(600, rates.pctBps) + rates.fixedCents;
    const gateway = await journalOf(order, 'GATEWAY_FEE');
    expect(gateway.reduce((sum, journal) => sum + sumOf(journal.entries, 'GATEWAY_FEES_EXPENSE', 'DEBIT'), 0)).toBe(gatewayCents);
    expect(await db.auditLog.findFirstOrThrow({ where: { action: 'entity_debt.payment_completed', targetId: String(payment.id) } })).toMatchObject({ actorType: 'WEBHOOK', metadataJson: expect.objectContaining({ appliedCents: 600, excessCents: 0, gatewayFeeCents: gatewayCents }) });

    // El justificante: a las dos personas firmantes y al email general, sin datos de la tarjeta.
    const notices = await db.outboxMessage.findMany({ where: { organizationId: organization.id, templateKey: 'debt.paymentReceived' } });
    expect(notices).toHaveLength(3);
    expect(notices.map((notice) => notice.toAddress)).toContain(organization.generalEmail);
    for (const notice of notices) expect(notice.payloadJson).toMatchObject({ paymentId: payment.id, order, method: 'CARD', amountCents: 600, appliedCents: 600, excessCents: 0, outstandingCents: total - 600, debts: [{ debtId: debt.id, cents: 600 }] });

    // Un aviso repetido (o el mismo aviso con otra hora) no baja la deuda dos veces; el simulador ya no lo acepta.
    expect(await notify('PAYMENT', order, 600, paidAt)).toMatchObject({ outcome: 'DUPLICATE' });
    expect(await notify('PAYMENT', order, 600, new Date(paidAt.getTime() + 60_000))).toMatchObject({ status: 200 });
    expect(await settleSimulatedDebtPayment(db, mock, director, organization.id, { order, approve: true })).toBe('NOT_PENDING');
    expect(await db.entityDebtMovement.count({ where: { debtPaymentId: payment.id } })).toBe(1);
    expect(await journalOf(order, 'ENTITY_DEBT_PAYMENT')).toHaveLength(1);
    expect((await debtRow(debt.id)).outstandingCents).toBe(total - 600);
    await expectReconciled(organization.id);

    // El resto, eligiendo la deuda y con Bizum, por el simulador: la deuda queda saldada.
    const rest = await startPayment(director, organization.id, { debtId: debt.id, amountCents: total - 600, method: 'BIZUM' });
    expect(await settleSimulatedDebtPayment(db, mock, director, organization.id, { order: rest, approve: true })).toBe('SETTLED');
    const settled = await debtRow(debt.id);
    expect(settled.outstandingCents).toBe(0);
    expect(settled.settledAt).not.toBeNull();
    expect(await loadDebtPaymentResult(db, director, organization.id, rest)).toEqual({ order: rest, status: 'COMPLETED', method: 'BIZUM', amountCents: total - 600, appliedCents: total - 600, excessCents: 0, excessRefunded: false, outstandingCents: 0, paid: ['CHARGE'], purpose: 'DEBT', serviceReference: null, invoice: null, invoiceOutside: false });
    const view = await loadCampaignPayouts(db, SIGNATURE_SECRET, director, organization.id);
    expect(view.debts).toMatchObject({ outstandingCents: 0, paymentInProgress: null });
    expect(view.debts.payments.map((row) => [row.order, row.status])).toEqual([
      [rest, 'COMPLETED'],
      [order, 'COMPLETED']
    ]);
    await expectReconciled(organization.id);
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it('contracargo de un pago que saldó la deuda: vuelve entera, con su plazo, sin saldar; KORUM asume la tasa y la consola lo ve', async () => {
    const { organization, director } = await team();
    const debt = await debtOf(organization.id, director);
    const order = await startPayment(director, organization.id, { debtId: null, amountCents: debt.outstandingCents });
    await notify('PAYMENT', order, debt.outstandingCents);
    expect((await debtRow(debt.id)).settledAt).not.toBeNull();

    // Un contracargo que no cuadra con lo cobrado no se asienta.
    expect(await notify('CHARGEBACK', order, debt.outstandingCents - 1, new Date(Date.now() - 120_000))).toMatchObject({ status: 500 });
    expect(await notify('CHARGEBACK', order, debt.outstandingCents)).toMatchObject({ status: 200, outcome: 'PROCESSED' });
    const payment = await paymentRow(order);
    expect(payment.status).toBe('CHARGEBACK');
    expect(payment.chargebackAt).not.toBeNull();
    expect(await debtRow(debt.id)).toMatchObject({ outstandingCents: debt.outstandingCents, settledAt: null, dueAt: debt.dueAt });
    expect(await db.entityDebtMovement.findMany({ where: { debtPaymentId: payment.id }, orderBy: { id: 'asc' }, select: { kind: true, amountCents: true } })).toEqual([
      { kind: 'PANEL_PAYMENT', amountCents: debt.outstandingCents },
      { kind: 'PANEL_PAYMENT_REVERSED', amountCents: debt.outstandingCents }
    ]);
    const [chargeback] = await journalOf(order, 'ENTITY_DEBT_PAYMENT_CHARGEBACK');
    expect(sumOf(chargeback!.entries, 'ORG_CHARGES_RECEIVABLE', 'DEBIT')).toBe(debt.outstandingCents);
    expect(sumOf(chargeback!.entries, 'PSP_CLEARING', 'CREDIT')).toBe(debt.outstandingCents);
    expect(sumOf(chargeback!.entries, 'CHARGEBACK_LOSSES', 'DEBIT')).toBe(0);
    const [fee] = await journalOf(order, 'CHARGEBACK_FEE');
    expect(sumOf(fee!.entries, 'CHARGEBACK_FEES_EXPENSE', 'DEBIT')).toBe(CHARGEBACK_FEE);
    expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `ENTITY_DEBT_PAYMENT_CHARGEBACK:${payment.id}` } })).toMatchObject({ status: 'OPEN', type: 'ENTITY_DEBT_PAYMENT_CHARGEBACK', organizationId: organization.id });
    const notices = await db.outboxMessage.findMany({ where: { organizationId: organization.id, templateKey: 'debt.paymentChargedBack' } });
    expect(notices).toHaveLength(3);
    for (const notice of notices) expect(notice.payloadJson).toMatchObject({ paymentId: payment.id, order, amountCents: debt.outstandingCents, reversedCents: debt.outstandingCents, outstandingCents: debt.outstandingCents });
    expect(await loadDebtPaymentResult(db, director, organization.id, order)).toMatchObject({ status: 'CHARGEBACK', outstandingCents: debt.outstandingCents });

    // Repetido, no hace nada más.
    await notify('CHARGEBACK', order, debt.outstandingCents, new Date(Date.now() + 60_000));
    expect(await db.entityDebtMovement.count({ where: { debtPaymentId: payment.id } })).toBe(2);
    expect(await journalOf(order, 'CHARGEBACK_FEE')).toHaveLength(1);
    await expectReconciled(organization.id);
    // Y se puede volver a pagar.
    await startPayment(director, organization.id, { debtId: debt.id, amountCents: 500 });
  });
});

describe('QA-PAY27 · lo que sobra se devuelve entero', () => {
  it('si la deuda bajó mientras se pagaba, baja lo que se debe y lo que sobra lo devuelve MASS_REFUND, con el coste por devolución a cargo de KORUM; la rebaja no enciende el 🚨', async () => {
    const { organization, director } = await team();
    const debt = await debtOf(organization.id, director);
    const order = await startPayment(director, organization.id, { debtId: null, amountCents: debt.outstandingCents });
    // Mientras la persona paga, el Super-Admin deja de reclamar 1 €.
    const { actor } = await verifiedSuperadmin(db);
    await adjustEntityDebt(db, actor, debt.id, { action: 'REDUCE', reason: 'UNPAID_WRITE_OFF', amountCents: 100, expectedOutstandingCents: debt.outstandingCents, explanation: EXPLANATION });
    await notify('PAYMENT', order, debt.outstandingCents);
    const payment = await paymentRow(order);
    expect(payment).toMatchObject({ status: 'COMPLETED', appliedCents: debt.outstandingCents - 100, excessCents: 100, excessRefundedAt: null });
    expect((await debtRow(debt.id)).settledAt).not.toBeNull();
    const [payin] = await journalOf(order, 'ENTITY_DEBT_PAYMENT');
    expect(sumOf(payin!.entries, 'REFUNDS_PAYABLE', 'CREDIT')).toBe(100);
    expect(await balanceOf('REFUNDS_PAYABLE', organization.id)).toBe(100);
    expect(await loadDebtPaymentResult(db, director, organization.id, order)).toMatchObject({ status: 'COMPLETED', excessCents: 100, excessRefunded: false, outstandingCents: 0 });
    // La conciliación de lo pendiente de devolver lo cuenta.
    await expectReconciled(organization.id);

    await massRefundHandler(ctx(new Date()));
    expect((await paymentRow(order)).excessRefundedAt).not.toBeNull();
    expect(mock.calls).toContainEqual(expect.objectContaining({ operation: 'refund', order, amountCents: 100 }));
    const [refund] = await journalOf(order, 'ENTITY_DEBT_PAYMENT_REFUND');
    expect(sumOf(refund!.entries, 'REFUNDS_PAYABLE', 'DEBIT')).toBe(100);
    expect(sumOf(refund!.entries, 'PSP_CLEARING', 'CREDIT')).toBe(100);
    const refundFee = await db.ledgerJournal.findUniqueOrThrow({ where: { idempotencyKey: `payment:refund-fee:debt:${payment.id}` }, include: { entries: true } });
    expect(sumOf(refundFee.entries, 'REFUND_FEES_EXPENSE', 'DEBIT')).toBe(REFUND_FEE);
    expect(await balanceOf('REFUNDS_PAYABLE', organization.id)).toBe(0);
    // El aviso de PAYCOMET de esa devolución llega después: no asienta nada más.
    expect(await notify('REFUND', order, 100)).toMatchObject({ status: 200 });
    expect(await journalOf(order, 'ENTITY_DEBT_PAYMENT_REFUND')).toHaveLength(1);
    await expectReconciled(organization.id);

    // N63: lo que KORUM deja de reclamar sale en la fila de la venta como coste, sin pedir ajustar precios.
    const facts = await loadBiFacts(db, await loadGlobalRules(db));
    const row = buildBiInitiativeRow(facts.initiatives.find((initiative) => initiative.id === debt.initiativeId)!);
    expect(row.isNegativeReturnAlert).toBe(false);
    expect(row.sunkCostsCents).toBeGreaterThanOrEqual(100);
  });

  it('una devolución rechazada se reintenta con espera; si no se sabe si se hizo, no se reintenta a ciegas y la resuelve el Super-Admin', async () => {
    const { organization, director } = await team();
    const debt = await debtOf(organization.id, director);
    const order = await startPayment(director, organization.id, { debtId: null, amountCents: debt.outstandingCents });
    const { actor } = await verifiedSuperadmin(db);
    await adjustEntityDebt(db, actor, debt.id, { action: 'REDUCE', reason: 'UNPAID_WRITE_OFF', amountCents: 200, expectedOutstandingCents: debt.outstandingCents, explanation: EXPLANATION });
    await notify('PAYMENT', order, debt.outstandingCents);
    const { id } = await paymentRow(order);
    const run = (now: Date) => refundPendingDebtPaymentExcesses(db, { provider: async () => mock, originalIp: async () => '10.0.0.1' }, { now, batchSize: 50, deadline: Date.now() + 60_000 });
    try {
      refundFailure = new PaymentProviderError('Devolución rechazada', 'MOCK_REFUND_REJECTED');
      const first = new Date();
      expect(await run(first)).toMatchObject({ rejected: 1 });
      expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: debtRefundRejectedKey(id) } })).toMatchObject({ status: 'OPEN', occurrences: 1, targetType: 'EntityDebtPayment' });
      expect((await paymentRow(order)).refundSendingAt).toBeNull();
      expect(await db.auditLog.count({ where: { action: 'entity_debt.payment_refund_rejected', targetId: String(id) } })).toBe(1);
      // Espera su turno: no se vuelve a pedir enseguida.
      expect(await run(new Date(first.getTime() + 60_000))).toMatchObject({ rejected: 0, waiting: 1 });

      // Se corta la conexión: no se sabe si PAYCOMET la hizo. Queda reservada y en la consola.
      refundFailure = new PaymentProviderError('Conexión cortada', 'MOCK_TIMEOUT', true);
      const second = new Date(first.getTime() + 11 * 60_000);
      expect(await run(second)).toMatchObject({ unknown: 1 });
      expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: debtRefundStuckKey(id) } })).toMatchObject({ status: 'OPEN', severity: 'CRITICAL' });
      expect((await paymentRow(order)).refundSendingAt).not.toBeNull();
      refundFailure = null;
      expect(await run(new Date(second.getTime() + DAY))).toMatchObject({ refunded: 0, unknown: 0 });
      expect((await paymentRow(order)).excessRefundedAt).toBeNull();
      await expectReconciled(organization.id);

      // El Super-Admin lo mira en PAYCOMET: estaba hecha.
      await resolveStuckDebtRefund(db, actor, id, true);
      expect((await paymentRow(order)).excessRefundedAt).not.toBeNull();
      expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: debtRefundStuckKey(id) } })).toMatchObject({ status: 'RESOLVED' });
      expect(await db.auditLog.findFirstOrThrow({ where: { action: 'payment.refund_resolved', targetId: String(id) } })).toMatchObject({ actorType: 'USER', metadataJson: { refunded: true, debtPayment: true } });
      await expect(resolveStuckDebtRefund(db, actor, id, true)).rejects.toBeInstanceOf(DebtRefundNotAllowedError);
      // La alerta del rechazo ya no tiene sentido: la siguiente pasada la cierra.
      await run(new Date());
      expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: debtRefundRejectedKey(id) } })).toMatchObject({ status: 'RESOLVED' });
      expect(await balanceOf('REFUNDS_PAYABLE', organization.id)).toBe(0);
      await expectReconciled(organization.id);
    } finally {
      refundFailure = null;
    }
  });

  /** Un pago de toda la deuda cobrado después de que el Super-Admin dejara de reclamar `excessCents`: lo que sobra queda por devolver. */
  async function paymentWithExcess(excessCents: number) {
    const { organization, director } = await team();
    const debt = await debtOf(organization.id, director);
    const order = await startPayment(director, organization.id, { debtId: null, amountCents: debt.outstandingCents });
    const { actor } = await verifiedSuperadmin(db);
    await adjustEntityDebt(db, actor, debt.id, { action: 'REDUCE', reason: 'UNPAID_WRITE_OFF', amountCents: excessCents, expectedOutstandingCents: debt.outstandingCents, explanation: EXPLANATION });
    await notify('PAYMENT', order, debt.outstandingCents);
    const payment = await paymentRow(order);
    expect(payment).toMatchObject({ status: 'COMPLETED', excessCents });
    return { organization, debt, order, payment, actor };
  }
  const refundCallsOf = (order: string) => mock.calls.filter((call) => call.operation === 'refund' && call.order === order).length;
  const chargebackAlert = (paymentId: number) => db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `ENTITY_DEBT_PAYMENT_CHARGEBACK:${paymentId}` } });

  it('contracargo con lo que sobra aún sin devolver: ya no se devuelve; con lo que sobra ya devuelto: lo pierde KORUM; los avisos que ya están en el libro no se dan por atascados', async () => {
    // Sin devolver todavía: el contracargo retira lo que sobraba de lo pendiente de devolver, y la tarea ya no lo pide.
    const pending = await paymentWithExcess(100);
    expect(await notify('CHARGEBACK', pending.order, pending.debt.outstandingCents)).toMatchObject({ status: 200, outcome: 'PROCESSED' });
    const cancelled = await paymentRow(pending.order);
    expect(cancelled.status).toBe('CHARGEBACK');
    expect(cancelled.excessCancelledAt).not.toBeNull();
    expect(cancelled.excessRefundedAt).toBeNull();
    const [chargeback] = await journalOf(pending.order, 'ENTITY_DEBT_PAYMENT_CHARGEBACK');
    expect(sumOf(chargeback!.entries, 'REFUNDS_PAYABLE', 'DEBIT')).toBe(100);
    expect(sumOf(chargeback!.entries, 'CHARGEBACK_LOSSES', 'DEBIT')).toBe(0);
    expect(sumOf(chargeback!.entries, 'PSP_CLEARING', 'CREDIT')).toBe(pending.debt.outstandingCents);
    expect(await balanceOf('REFUNDS_PAYABLE', pending.organization.id)).toBe(0);
    expect(await chargebackAlert(cancelled.id)).toMatchObject({ severity: 'WARNING', detailJson: expect.objectContaining({ refundInFlight: false, excessRefundedCents: 0 }) });
    await massRefundHandler(ctx(new Date()));
    expect(refundCallsOf(pending.order)).toBe(0);
    await expectReconciled(pending.organization.id);

    // Ya devuelto: ese dinero salió dos veces (la devolución y el contracargo) y lo pierde KORUM.
    const refunded = await paymentWithExcess(100);
    await massRefundHandler(ctx(new Date()));
    expect((await paymentRow(refunded.order)).excessRefundedAt).not.toBeNull();
    expect(await notify('CHARGEBACK', refunded.order, refunded.debt.outstandingCents)).toMatchObject({ status: 200, outcome: 'PROCESSED' });
    const lost = await paymentRow(refunded.order);
    expect(lost.excessCancelledAt).toBeNull();
    const [loss] = await journalOf(refunded.order, 'ENTITY_DEBT_PAYMENT_CHARGEBACK');
    expect(sumOf(loss!.entries, 'CHARGEBACK_LOSSES', 'DEBIT')).toBe(100);
    expect(sumOf(loss!.entries, 'REFUNDS_PAYABLE', 'DEBIT')).toBe(0);
    expect(await chargebackAlert(lost.id)).toMatchObject({ detailJson: expect.objectContaining({ excessRefundedCents: 100 }) });
    await expectReconciled(refunded.organization.id);

    // Un aviso de PAYCOMET que no se pudo procesar, pero cuyo efecto ya está en el libro por ese importe, no se da por atascado; por otro importe, sí.
    const now = new Date();
    const old = new Date(now.getTime() - 2 * DAY);
    const notice = (order: string, type: '2' | '106', amount: string) =>
      db.webhookEvent.create({ data: { provider: 'paycomet', externalEventId: uniqueId('evento'), signatureValid: true, status: 'FAILED', receivedAt: old, payloadJson: { Response: 'OK', TransactionType: type, Order: order, Amount: amount } } });
    const explained = [await notice(refunded.order, '2', '100'), await notice(refunded.order, '106', String(refunded.debt.outstandingCents))];
    const unexplained = await notice(refunded.order, '2', '101');
    try {
      await flagStuckNotices(db, now);
      for (const event of explained) expect(await db.opsAlert.findUnique({ where: { dedupeKey: `PAYMENT_NOTICE_STUCK:${event.id}` } })).toBeNull();
      expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `PAYMENT_NOTICE_STUCK:${unexplained.id}` } })).toMatchObject({ status: 'OPEN', organizationId: refunded.organization.id });
    } finally {
      await db.webhookEvent.updateMany({ where: { id: { in: [...explained.map((event) => event.id), unexplained.id] } }, data: { status: 'PROCESSED', processedAt: now } });
      await flagStuckNotices(db, now);
    }
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it('con lo que sobra ya devuelto, un contracargo de solo lo que quedaba deshace el pago sin pérdida; por otro importe, se revisa a mano', async () => {
    const setup = await paymentWithExcess(100);
    await massRefundHandler(ctx(new Date()));
    expect((await paymentRow(setup.order)).excessRefundedAt).not.toBeNull();
    const netCents = setup.debt.outstandingCents - 100;
    // Otro importe no cuadra con nada: no se asienta y el pago sigue cobrado.
    expect(await notify('CHARGEBACK', setup.order, netCents - 1)).toMatchObject({ status: 500, outcome: 'FAILED' });
    expect((await paymentRow(setup.order)).status).toBe('COMPLETED');

    expect(await notify('CHARGEBACK', setup.order, netCents)).toMatchObject({ status: 200, outcome: 'PROCESSED' });
    const payment = await paymentRow(setup.order);
    expect(payment).toMatchObject({ status: 'CHARGEBACK', excessCancelledAt: null });
    const [chargeback] = await journalOf(setup.order, 'ENTITY_DEBT_PAYMENT_CHARGEBACK');
    expect(sumOf(chargeback!.entries, 'PSP_CLEARING', 'CREDIT')).toBe(netCents);
    expect(sumOf(chargeback!.entries, 'CHARGEBACK_LOSSES', 'DEBIT')).toBe(0);
    expect(sumOf(chargeback!.entries, 'REFUNDS_PAYABLE', 'DEBIT')).toBe(0);
    // La deuda vuelve a como estaba antes del pago (lo que quedaba tras la rebaja).
    expect((await debtRow(setup.debt.id)).outstandingCents).toBe(netCents);
    expect(await chargebackAlert(payment.id)).toMatchObject({ detailJson: expect.objectContaining({ amountCents: setup.debt.outstandingCents, chargedBackCents: netCents, excessRefundedCents: 100, lostRefundCents: 0 }) });
    await expectReconciled(setup.organization.id);

    // Ese aviso ya está en el libro por ese importe: no se da por atascado.
    const now = new Date();
    const event = await db.webhookEvent.create({
      data: { provider: 'paycomet', externalEventId: uniqueId('evento'), signatureValid: true, status: 'FAILED', receivedAt: new Date(now.getTime() - 2 * DAY), payloadJson: { Response: 'OK', TransactionType: '106', Order: setup.order, Amount: String(netCents) } }
    });
    try {
      await flagStuckNotices(db, now);
      expect(await db.opsAlert.findUnique({ where: { dedupeKey: `PAYMENT_NOTICE_STUCK:${event.id}` } })).toBeNull();
    } finally {
      await db.webhookEvent.update({ where: { id: event.id }, data: { status: 'PROCESSED', processedAt: now } });
    }
    // La base no deja dar después por retirado por el contracargo lo que ya se devolvió.
    await expect(db.$executeRawUnsafe(`UPDATE ${table('EntityDebtPayment')} SET "excessCancelledAt" = now() WHERE "id" = ${payment.id}`)).rejects.toThrow();
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it('un rechazo atrasado de un intento anterior no suelta la devolución en curso; un fallo propio con la petición reservada va como devolución atascada, no como rechazo', async () => {
    const run = (now: Date, provider: PaymentProvider = mock) => refundPendingDebtPaymentExcesses(db, { provider: async () => provider, originalIp: async () => '10.0.0.1' }, { now, batchSize: 50, deadline: Date.now() + 60_000 });
    const stale = await paymentWithExcess(200);
    const reservedAt = new Date();
    try {
      refundFailure = new PaymentProviderError('Conexión cortada', 'MOCK_TIMEOUT', true);
      expect(await run(reservedAt)).toMatchObject({ unknown: 1 });
    } finally {
      refundFailure = null;
    }
    expect((await paymentRow(stale.order)).refundSendingAt).toEqual(reservedAt);
    // El rechazo es de antes de esta petición: la reserva sigue.
    expect(await notify('REFUND', stale.order, 200, new Date(reservedAt.getTime() - 5 * 60_000), 'KO')).toMatchObject({ status: 200 });
    expect((await paymentRow(stale.order)).refundSendingAt).toEqual(reservedAt);
    // Uno posterior sí la suelta: ya se puede volver a pedir.
    expect(await notify('REFUND', stale.order, 200, new Date(reservedAt.getTime() + 5 * 60_000), 'KO')).toMatchObject({ status: 200 });
    expect((await paymentRow(stale.order)).refundSendingAt).toBeNull();
    await massRefundHandler(ctx(new Date()));
    expect((await paymentRow(stale.order)).excessRefundedAt).not.toBeNull();

    // Un fallo que no es una respuesta de PAYCOMET, con la petición ya reservada: no se sabe si se hizo.
    const broken = await paymentWithExcess(150);
    const failing: PaymentProvider = Object.assign(Object.create(mock) as PaymentProvider, { refund: async () => { throw new TypeError('respuesta ilegible'); } });
    const result = await run(new Date(), failing);
    expect(result.failed).toBeGreaterThanOrEqual(1);
    expect(result.firstFailure).toBeInstanceOf(TypeError);
    expect((await paymentRow(broken.order)).refundSendingAt).not.toBeNull();
    expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: debtRefundStuckKey(broken.payment.id) } })).toMatchObject({ status: 'OPEN', severity: 'CRITICAL' });
    expect(await db.opsAlert.findUnique({ where: { dedupeKey: debtRefundRejectedKey(broken.payment.id) } })).toBeNull();
    // Lo resuelve el Super-Admin tras mirarlo en PAYCOMET.
    await resolveStuckDebtRefund(db, broken.actor, broken.payment.id, false);
    expect((await paymentRow(broken.order)).refundSendingAt).toBeNull();
    await massRefundHandler(ctx(new Date()));
    expect((await paymentRow(broken.order)).excessRefundedAt).not.toBeNull();
    await expectReconciled(broken.organization.id);
  });

  it('contracargo con la devolución de lo que sobra ya pedida y sin respuesta: la reserva se queda y la alerta sale en rojo; si PAYCOMET la hizo, la pierde KORUM; si no, solo se libera', async () => {
    const run = (now: Date) => refundPendingDebtPaymentExcesses(db, { provider: async () => mock, originalIp: async () => '10.0.0.1' }, { now, batchSize: 50, deadline: Date.now() + 60_000 });
    /** Lo que sobra se pide a PAYCOMET, se corta la conexión y, sin saber si se hizo, llega el contracargo del pago. */
    async function chargedBackInFlight() {
      const setup = await paymentWithExcess(200);
      try {
        refundFailure = new PaymentProviderError('Conexión cortada', 'MOCK_TIMEOUT', true);
        expect(await run(new Date())).toMatchObject({ unknown: 1 });
      } finally {
        refundFailure = null;
      }
      expect(await notify('CHARGEBACK', setup.order, setup.debt.outstandingCents)).toMatchObject({ status: 200, outcome: 'PROCESSED' });
      const payment = await paymentRow(setup.order);
      expect(payment.status).toBe('CHARGEBACK');
      expect(payment.excessCancelledAt).not.toBeNull();
      expect(payment.refundSendingAt).not.toBeNull();
      expect(await chargebackAlert(payment.id)).toMatchObject({ status: 'OPEN', severity: 'CRITICAL', detailJson: expect.objectContaining({ refundInFlight: true }) });
      expect(await balanceOf('REFUNDS_PAYABLE', setup.organization.id)).toBe(0);
      // La tarea no la vuelve a pedir (el simulador solo apunta las que hace) y la sigue viendo como devolución atascada.
      await massRefundHandler(ctx(new Date()));
      expect(refundCallsOf(setup.order)).toBe(0);
      expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: debtRefundStuckKey(payment.id) } })).toMatchObject({ status: 'OPEN' });
      await expectReconciled(setup.organization.id);
      return { ...setup, payment };
    }

    // PAYCOMET la hizo y lo avisa: ese dinero salió dos veces y lo pierde KORUM, con su coste por devolución; la alerta lo dice.
    const done = await chargedBackInFlight();
    expect(await notify('REFUND', done.order, 200)).toMatchObject({ status: 200, outcome: 'PROCESSED' });
    const refundedAfter = await paymentRow(done.order);
    expect(refundedAfter.excessRefundedAt).not.toBeNull();
    expect(refundedAfter.excessCancelledAt).not.toBeNull();
    expect(refundedAfter.refundSendingAt).toBeNull();
    const twice = await db.ledgerJournal.findUniqueOrThrow({ where: { idempotencyKey: `debt-payment:refund-after-chargeback:${done.order}` }, include: { entries: true } });
    expect(sumOf(twice.entries, 'CHARGEBACK_LOSSES', 'DEBIT')).toBe(200);
    expect(sumOf(twice.entries, 'PSP_CLEARING', 'CREDIT')).toBe(200);
    expect(sumOf(twice.entries, 'REFUNDS_PAYABLE', 'DEBIT')).toBe(0);
    const refundFee = await db.ledgerJournal.findUniqueOrThrow({ where: { idempotencyKey: `payment:refund-fee:debt:${done.payment.id}` }, include: { entries: true } });
    expect(sumOf(refundFee.entries, 'REFUND_FEES_EXPENSE', 'DEBIT')).toBe(REFUND_FEE);
    expect(await chargebackAlert(done.payment.id)).toMatchObject({ status: 'OPEN', severity: 'CRITICAL', detailJson: expect.objectContaining({ refundInFlight: false, excessRefundedAfterChargebackCents: 200 }) });
    expect(await db.auditLog.count({ where: { action: 'entity_debt.payment_excess_refunded_after_chargeback', targetId: String(done.payment.id) } })).toBe(1);
    // El aviso repetido no asienta nada más; la devolución atascada se cierra sola y ya no se puede resolver a mano.
    expect(await notify('REFUND', done.order, 200, new Date(Date.now() + 60_000))).toMatchObject({ status: 200 });
    expect(await db.ledgerJournal.count({ where: { idempotencyKey: { in: [`debt-payment:refund-after-chargeback:${done.order}`, `payment:refund-fee:debt:${done.payment.id}`] } } })).toBe(2);
    await massRefundHandler(ctx(new Date()));
    expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: debtRefundStuckKey(done.payment.id) } })).toMatchObject({ status: 'RESOLVED' });
    await expect(resolveStuckDebtRefund(db, done.actor, done.payment.id, true)).rejects.toBeInstanceOf(DebtRefundNotAllowedError);
    expect(await balanceOf('REFUNDS_PAYABLE', done.organization.id)).toBe(0);
    await expectReconciled(done.organization.id);

    // El Super-Admin lo mira en PAYCOMET y la devolución no se hizo: solo se libera la reserva; no se vuelve a pedir y la alerta deja de estar en rojo.
    const notMade = await chargedBackInFlight();
    await resolveStuckDebtRefund(db, notMade.actor, notMade.payment.id, false);
    expect((await paymentRow(notMade.order)).refundSendingAt).toBeNull();
    expect((await paymentRow(notMade.order)).excessRefundedAt).toBeNull();
    expect(await chargebackAlert(notMade.payment.id)).toMatchObject({ severity: 'WARNING', detailJson: expect.objectContaining({ refundInFlight: false }) });
    expect(await db.auditLog.findFirstOrThrow({ where: { action: 'payment.refund_resolved', targetId: String(notMade.payment.id) } })).toMatchObject({ metadataJson: { refunded: false, debtPayment: true, afterChargeback: true } });
    await massRefundHandler(ctx(new Date()));
    expect(refundCallsOf(notMade.order)).toBe(0);
    expect(await db.ledgerJournal.count({ where: { idempotencyKey: `debt-payment:refund-after-chargeback:${notMade.order}` } })).toBe(0);
    await expectReconciled(notMade.organization.id);
    // Pero si después llega el aviso de PAYCOMET de que sí la hizo, manda PAYCOMET: ese dinero salió dos veces y lo pierde KORUM.
    expect(await notify('REFUND', notMade.order, 200, new Date(Date.now() + 60_000))).toMatchObject({ status: 200, outcome: 'PROCESSED' });
    const lateLoss = await db.ledgerJournal.findUniqueOrThrow({ where: { idempotencyKey: `debt-payment:refund-after-chargeback:${notMade.order}` }, include: { entries: true } });
    expect(sumOf(lateLoss.entries, 'CHARGEBACK_LOSSES', 'DEBIT')).toBe(200);
    expect(await chargebackAlert(notMade.payment.id)).toMatchObject({ severity: 'CRITICAL', detailJson: expect.objectContaining({ excessRefundedAfterChargebackCents: 200 }) });
    await expectReconciled(notMade.organization.id);

    // Y si lo comprueba hecha: lo mismo que con el aviso de PAYCOMET.
    const resolvedDone = await chargedBackInFlight();
    await resolveStuckDebtRefund(db, resolvedDone.actor, resolvedDone.payment.id, true);
    const twiceByAdmin = await db.ledgerJournal.findUniqueOrThrow({ where: { idempotencyKey: `debt-payment:refund-after-chargeback:${resolvedDone.order}` }, include: { entries: true } });
    expect(sumOf(twiceByAdmin.entries, 'CHARGEBACK_LOSSES', 'DEBIT')).toBe(200);
    expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: debtRefundStuckKey(resolvedDone.payment.id) } })).toMatchObject({ status: 'RESOLVED' });
    await expectReconciled(resolvedDone.organization.id);
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it('una rebaja que no es por impago tampoco enciende el 🚨 en la fila de su venta (decisión 200)', async () => {
    const { organization, director } = await team();
    const debt = await debtOf(organization.id, director);
    const { actor } = await verifiedSuperadmin(db);
    // Rebajar un cargo con factura saca su rectificativa: con los datos del emisor.
    await adjustEntityDebt(db, actor, debt.id, { action: 'REDUCE', reason: 'AGREEMENT', amountCents: 300, expectedOutstandingCents: debt.outstandingCents, explanation: EXPLANATION }, new Date(), undefined, { invoicing: INVOICING });
    // El BI cuenta sin IVA: lo rebajado es la base que el asiento de la rebaja saca de los ingresos (gestión, pasarela y coste de devolver recuperados).
    const adjustment = await db.ledgerJournal.findFirstOrThrow({ where: { kind: 'ENTITY_DEBT_ADJUSTMENT', initiativeId: debt.initiativeId }, include: { entries: true } });
    const forgivenBase = ['KORUM_REVENUE_TICKET_FEE', 'GATEWAY_FEES_RECOVERED', 'REFUND_FEES_RECOVERED'].reduce((sum, account) => sum + sumOf(adjustment.entries, account, 'DEBIT'), 0);
    expect(forgivenBase).toBeGreaterThan(0);
    expect(forgivenBase).toBeLessThan(300);
    expect(forgivenBase + sumOf(adjustment.entries, 'TAX_PAYABLE_VAT', 'DEBIT')).toBe(300);
    const facts = await loadBiFacts(db, await loadGlobalRules(db));
    const sale = facts.initiatives.find((initiative) => initiative.id === debt.initiativeId)!;
    expect(sale.forgivenDebtCents).toBe(forgivenBase);
    expect(buildBiInitiativeRow(sale)).toMatchObject({ isNegativeReturnAlert: false, tariffFixApplies: false });
  });
});

describe('QA-PAY27 · suspensión por una deuda vencida (decisión 206)', () => {
  it('pagar toda la deuda vencida la levanta sola, también suspendida; una parte no; un contracargo después no la vuelve a poner sola', async () => {
    const { organization, director } = await team();
    const debt = await debtOf(organization.id, director);
    const later = new Date(debt.dueAt.getTime() + HOUR);
    const { actor } = await verifiedSuperadmin(db, later);
    await suspendEntity(db, actor, { organizationId: organization.id, reason: 'OVERDUE_DEBT', facts: FACTS }, later);
    const suspension = await db.organizationSuspension.findFirstOrThrow({ where: { organizationId: organization.id, reason: 'OVERDUE_DEBT' } });

    const part = await startPayment(director, organization.id, { debtId: null, amountCents: 500 }, later);
    expect(await settleSimulatedDebtPayment(db, mock, director, organization.id, { order: part, approve: true }, later)).toBe('SETTLED');
    expect((await db.organizationSuspension.findUniqueOrThrow({ where: { id: suspension.id } })).liftedAt).toBeNull();

    const at = new Date(later.getTime() + HOUR);
    const rest = await startPayment(director, organization.id, { debtId: null, amountCents: debt.outstandingCents - 500 }, at);
    expect(await settleSimulatedDebtPayment(db, mock, director, organization.id, { order: rest, approve: true }, at)).toBe('SETTLED');
    expect(await db.organizationSuspension.findUniqueOrThrow({ where: { id: suspension.id } })).toMatchObject({ liftedByDebtPayment: true, liftedById: null });
    expect((await db.organizationSuspension.findUniqueOrThrow({ where: { id: suspension.id } })).liftedAt).not.toBeNull();
    const restPayment = await paymentRow(rest);
    expect(await db.auditLog.findFirstOrThrow({ where: { action: 'entity_debt.payment_completed', targetId: String(restPayment.id) } })).toMatchObject({ metadataJson: expect.objectContaining({ liftedSuspensions: [suspension.id], suspensionKept: false }) });
    expect(await db.auditLog.findFirstOrThrow({ where: { action: 'organization.suspension_lifted', targetId: String(suspension.id) } })).toMatchObject({ actorType: 'SYSTEM', metadataJson: expect.objectContaining({ byDebtPayment: true }) });

    // El banco devuelve ese pago: la deuda vuelve, y la suspensión la decide el Super-Admin, que lo ve en la alerta.
    await notify('CHARGEBACK', rest, debt.outstandingCents - 500, new Date(at.getTime() + HOUR));
    expect((await db.organizationSuspension.findUniqueOrThrow({ where: { id: suspension.id } })).liftedAt).not.toBeNull();
    expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `ENTITY_DEBT_PAYMENT_CHARGEBACK:${restPayment.id}` } })).toMatchObject({ detailJson: expect.objectContaining({ liftedSuspensions: [suspension.id] }) });
    // El primer pago no levantó nada (la levantó el segundo): su contracargo no se la atribuye.
    await notify('CHARGEBACK', part, 500, new Date(at.getTime() + 2 * HOUR));
    expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `ENTITY_DEBT_PAYMENT_CHARGEBACK:${(await paymentRow(part)).id}` } })).toMatchObject({ detailJson: expect.objectContaining({ liftedSuspensions: [] }) });
    expect((await db.outboxMessage.findFirstOrThrow({ where: { organizationId: organization.id, templateKey: 'debt.paymentChargedBack' } })).payloadJson).toMatchObject({ blocked: true });
  });

  it('con el cierre de la entidad ya anunciado, pagar no levanta la suspensión: decide el Super-Admin', async () => {
    const { organization, director } = await team();
    const debt = await debtOf(organization.id, director);
    const later = new Date(debt.dueAt.getTime() + HOUR);
    const { actor } = await verifiedSuperadmin(db, later);
    await suspendEntity(db, actor, { organizationId: organization.id, reason: 'OVERDUE_DEBT', facts: FACTS }, later);
    await announceClosure(db, actor, { organizationId: organization.id, confirm: true }, later);
    const order = await startPayment(director, organization.id, { debtId: null, amountCents: debt.outstandingCents }, later);
    expect(await settleSimulatedDebtPayment(db, mock, director, organization.id, { order, approve: true }, later)).toBe('SETTLED');
    expect((await debtRow(debt.id)).settledAt).not.toBeNull();
    expect((await db.organizationSuspension.findFirstOrThrow({ where: { organizationId: organization.id, reason: 'OVERDUE_DEBT' } })).liftedAt).toBeNull();
    expect(await db.auditLog.count({ where: { action: 'entity_debt.suspension_kept', organizationId: organization.id } })).toBe(1);
  });

  it('con el cierre ya en sus 30 días de descarga, un pago que se confirma entonces tampoco levanta la suspensión', async () => {
    const { organization, director } = await team();
    const debt = await debtOf(organization.id, director);
    const later = new Date(debt.dueAt.getTime() + HOUR);
    const { actor } = await verifiedSuperadmin(db, later);
    await suspendEntity(db, actor, { organizationId: organization.id, reason: 'OVERDUE_DEBT', facts: FACTS }, later);
    await announceClosure(db, actor, { organizationId: organization.id, confirm: true }, later);
    const order = await startPayment(director, organization.id, { debtId: null, amountCents: debt.outstandingCents }, later);
    // El cierre avanza mientras PAYCOMET confirma el pago.
    const exit = await db.organizationExit.findFirstOrThrow({ where: { organizationId: organization.id, status: 'NOTICE' } });
    await db.organizationExit.update({ where: { id: exit.id }, data: { status: 'WINDING_DOWN' } });
    await db.organizationExit.update({ where: { id: exit.id }, data: { status: 'DOWNLOAD_WINDOW', downloadStartsAt: later, downloadEndsAt: new Date(later.getTime() + 30 * DAY) } });
    const lifted = () => db.outboxMessage.count({ where: { organizationId: organization.id, templateKey: 'org.standing', payloadJson: { path: ['stage'], equals: 'LIFTED' } } });
    const liftedBefore = await lifted();
    expect(await notify('PAYMENT', order, debt.outstandingCents, new Date(later.getTime() + HOUR))).toMatchObject({ status: 200, outcome: 'PROCESSED' });
    expect((await debtRow(debt.id)).settledAt).not.toBeNull();
    expect((await db.organizationSuspension.findFirstOrThrow({ where: { organizationId: organization.id, reason: 'OVERDUE_DEBT' } })).liftedAt).toBeNull();
    expect(await db.auditLog.count({ where: { action: 'entity_debt.suspension_kept', organizationId: organization.id } })).toBe(1);
    expect(await lifted()).toBe(liftedBefore);
    expect(await db.auditLog.findFirstOrThrow({ where: { action: 'entity_debt.payment_completed', targetId: String((await paymentRow(order)).id) } })).toMatchObject({ metadataJson: expect.objectContaining({ liftedSuspensions: [], suspensionKept: true }) });
  });

  it('si el Super-Admin amplía el plazo de la deuda vencida, un pago posterior no levanta la suspensión: no se ha pagado nada vencido', async () => {
    const { organization, director } = await team();
    const debt = await debtOf(organization.id, director);
    const later = new Date(debt.dueAt.getTime() + HOUR);
    const { actor } = await verifiedSuperadmin(db, later);
    await suspendEntity(db, actor, { organizationId: organization.id, reason: 'OVERDUE_DEBT', facts: FACTS }, later);
    await adjustEntityDebt(db, actor, debt.id, { action: 'EXTEND', dueOn: madridIsoDate(new Date(debt.dueAt.getTime() + 5 * DAY)), explanation: EXPLANATION }, later);
    expect((await debtRow(debt.id)).dueAt.getTime()).toBeGreaterThan(later.getTime());
    const order = await startPayment(director, organization.id, { debtId: null, amountCents: 500 }, later);
    expect(await settleSimulatedDebtPayment(db, mock, director, organization.id, { order, approve: true }, later)).toBe('SETTLED');
    expect((await db.organizationSuspension.findFirstOrThrow({ where: { organizationId: organization.id, reason: 'OVERDUE_DEBT' } })).liftedAt).toBeNull();
    expect(await db.auditLog.findFirstOrThrow({ where: { action: 'entity_debt.payment_completed', targetId: String((await paymentRow(order)).id) } })).toMatchObject({ metadataJson: expect.objectContaining({ liftedSuspensions: [], suspensionKept: false }) });
  });
});

describe('QA-PAY27 · «Descontad toda la deuda» (decisión 202)', () => {
  it('se pide sin deuda pendiente: no; con ella, cada liquidación descuenta todo lo que cabe y la marca se quita sola al saldarla; con una liquidación esperando firmas no se cambia', async () => {
    const { organization, director } = await team();
    expect(await setDebtFullDeduction(db, director, organization.id, { on: true })).toEqual({ status: 'REJECTED', reason: 'NOTHING_OWED' });
    expect(await setDebtFullDeduction(db, director, organization.id, { on: 'sí' })).toEqual({ status: 'REJECTED', reason: 'INVALID_INPUT' });
    const debt = await debtOf(organization.id, director);
    expect(await setDebtFullDeduction(db, director, organization.id, { on: true })).toEqual({ status: 'SAVED', on: true });
    expect(await setDebtFullDeduction(db, director, organization.id, { on: true })).toEqual({ status: 'REJECTED', reason: 'UNCHANGED' });
    expect(await db.organization.findUniqueOrThrow({ where: { id: organization.id } })).toMatchObject({ debtFullDeductionAt: expect.any(Date) });
    // Quién la puso queda en la auditoría (Sprint 5.11c, N45: la columna se retiró).
    expect(await db.auditLog.count({ where: { action: 'entity_debt.full_deduction_on', organizationId: organization.id, actorUserId: director.userId } })).toBe(1);

    // Una venta de 20 €: sin la marca se descontaría el 25 %; con ella, toda la deuda.
    const sale = await reachedSale(organization.id, 4);
    const { payout, figures } = await signedPayout(organization.id, sale.id, new Date());
    const available = figures.netPaidCents + figures.debt.collectedCents;
    expect(debt.outstandingCents).toBeLessThan(available);
    expect(figures.debt).toMatchObject({ collectedCents: debt.outstandingCents, fullDeduction: true });
    expect(debt.outstandingCents).toBeGreaterThan(Math.floor((available * RULES.inTermBps) / 10_000));
    expect(await setDebtFullDeduction(db, director, organization.id, { on: false })).toEqual({ status: 'REJECTED', reason: 'PAYOUT_PENDING' });

    expect(await approvePayout(db, payout.id, SIGNATURE_SECRET, new Date())).toMatchObject({ approved: true });
    expect((await debtRow(debt.id)).settledAt).not.toBeNull();
    expect((await db.organization.findUniqueOrThrow({ where: { id: organization.id } })).debtFullDeductionAt).toBeNull();
    expect(await db.auditLog.findFirstOrThrow({ where: { action: 'entity_debt.full_deduction_cleared', organizationId: organization.id } })).toMatchObject({ actorType: 'SYSTEM' });
    expect(await db.auditLog.findFirstOrThrow({ where: { action: 'entity_debt.collected', targetId: String(payout.id) } })).toMatchObject({ metadataJson: expect.objectContaining({ fullDeduction: true, collectedCents: debt.outstandingCents }) });
    await expectReconciled(organization.id);
  });

  it('se quita sola también si el Super-Admin deja de reclamar lo último que se debía; y se puede quitar a mano', async () => {
    const { organization, director } = await team();
    const debt = await debtOf(organization.id, director);
    expect(await setDebtFullDeduction(db, director, organization.id, { on: true })).toMatchObject({ status: 'SAVED' });
    expect(await setDebtFullDeduction(db, director, organization.id, { on: false })).toEqual({ status: 'SAVED', on: false });
    expect(await setDebtFullDeduction(db, director, organization.id, { on: true })).toMatchObject({ status: 'SAVED' });
    const { actor } = await verifiedSuperadmin(db);
    await adjustEntityDebt(db, actor, debt.id, { action: 'REDUCE', reason: 'UNPAID_WRITE_OFF', amountCents: debt.outstandingCents, expectedOutstandingCents: debt.outstandingCents, explanation: EXPLANATION });
    expect((await db.organization.findUniqueOrThrow({ where: { id: organization.id } })).debtFullDeductionAt).toBeNull();
    expect(await db.auditLog.count({ where: { action: 'entity_debt.full_deduction_cleared', organizationId: organization.id } })).toBe(1);
  });

  it('un pago que saldó la deuda y quitó la marca, devuelto por el banco: la marca no vuelve sola, y la alerta, el email y la auditoría lo dicen', async () => {
    const { organization, director } = await team();
    const debt = await debtOf(organization.id, director);
    expect(await setDebtFullDeduction(db, director, organization.id, { on: true })).toMatchObject({ status: 'SAVED' });
    const order = await startPayment(director, organization.id, { debtId: null, amountCents: debt.outstandingCents });
    await notify('PAYMENT', order, debt.outstandingCents);
    expect((await db.organization.findUniqueOrThrow({ where: { id: organization.id } })).debtFullDeductionAt).toBeNull();
    const payment = await paymentRow(order);
    expect(await db.auditLog.findFirstOrThrow({ where: { action: 'entity_debt.payment_completed', targetId: String(payment.id) } })).toMatchObject({ metadataJson: expect.objectContaining({ fullDeductionCleared: true }) });

    expect(await notify('CHARGEBACK', order, debt.outstandingCents)).toMatchObject({ status: 200, outcome: 'PROCESSED' });
    expect(await debtRow(debt.id)).toMatchObject({ outstandingCents: debt.outstandingCents, settledAt: null });
    expect((await db.organization.findUniqueOrThrow({ where: { id: organization.id } })).debtFullDeductionAt).toBeNull();
    expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `ENTITY_DEBT_PAYMENT_CHARGEBACK:${payment.id}` } })).toMatchObject({ detailJson: expect.objectContaining({ fullDeductionOff: true }) });
    expect(await db.auditLog.findFirstOrThrow({ where: { action: 'entity_debt.payment_charged_back', targetId: String(payment.id) } })).toMatchObject({ metadataJson: expect.objectContaining({ fullDeductionOff: true }) });
    const notices = await db.outboxMessage.findMany({ where: { organizationId: organization.id, templateKey: 'debt.paymentChargedBack' } });
    expect(notices.length).toBeGreaterThan(0);
    for (const notice of notices) expect(notice.payloadJson).toMatchObject({ paymentId: payment.id, fullDeductionOff: true });

    // Si la entidad la vuelve a pedir antes del contracargo de otro pago, ese contracargo ya no dice que esté quitada.
    expect(await setDebtFullDeduction(db, director, organization.id, { on: true })).toMatchObject({ status: 'SAVED' });
    const again = await startPayment(director, organization.id, { debtId: null, amountCents: debt.outstandingCents });
    await notify('PAYMENT', again, debt.outstandingCents);
    expect(await setDebtFullDeduction(db, director, organization.id, { on: false })).toEqual({ status: 'REJECTED', reason: 'UNCHANGED' });
    const otherDebt = await debtOf(organization.id, director);
    expect(await setDebtFullDeduction(db, director, organization.id, { on: true })).toMatchObject({ status: 'SAVED' });
    await notify('CHARGEBACK', again, debt.outstandingCents);
    const againPayment = await paymentRow(again);
    expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `ENTITY_DEBT_PAYMENT_CHARGEBACK:${againPayment.id}` } })).toMatchObject({ detailJson: expect.objectContaining({ fullDeductionOff: false }) });
    expect((await debtRow(otherDebt.id)).settledAt).toBeNull();
    await expectReconciled(organization.id);
  });
});

describe('QA-PAY27 · carreras', () => {
  it('dos pagos a la vez: solo empieza uno', async () => {
    const { organization, director, cosigner } = await team();
    await debtOf(organization.id, director);
    const payload = { debtId: null, amountCents: 500, method: 'CARD' as const, shownDebtIds: await shownNow(organization.id) };
    const results = await Promise.all([director, cosigner].map((actor) => startDebtPayment(deps(), actor, organization.id, { payload, locale: 'es', ip: null })));
    expect(results.map((result) => result.status).sort()).toEqual(['REDIRECT', 'REJECTED']);
    expect(results.find((result) => result.status === 'REJECTED')).toEqual({ status: 'REJECTED', reason: 'PAYMENT_IN_PROGRESS' });
    expect(await db.entityDebtPayment.count({ where: { organizationId: organization.id } })).toBe(1);
  });

  it('el aviso del pago que salda lo último y «Descontad toda la deuda» pedida a la vez: la marca nunca queda puesta sin nada que deber', async () => {
    for (let round = 0; round < 3; round += 1) {
      const { organization, director, cosigner } = await team();
      const debt = await debtOf(organization.id, director);
      const order = await startPayment(director, organization.id, { debtId: null, amountCents: debt.outstandingCents });
      const [webhook, flag] = await Promise.allSettled([notify('PAYMENT', order, debt.outstandingCents), setDebtFullDeduction(db, cosigner, organization.id, { on: true })]);
      expect(webhook).toMatchObject({ status: 'fulfilled', value: { status: 200 } });
      expect(flag.status).toBe('fulfilled');
      expect((await debtRow(debt.id)).settledAt).not.toBeNull();
      const { debtFullDeductionAt } = await db.organization.findUniqueOrThrow({ where: { id: organization.id } });
      expect(debtFullDeductionAt).toBeNull();
      // O la pidió antes y el pago la quitó al saldar, o llegó después y no había nada que deber.
      const saved = flag.status === 'fulfilled' && flag.value.status === 'SAVED';
      expect(flag.status === 'fulfilled' ? flag.value : null).toEqual(saved ? { status: 'SAVED', on: true } : { status: 'REJECTED', reason: 'NOTHING_OWED' });
      expect(await db.auditLog.count({ where: { action: 'entity_debt.full_deduction_cleared', organizationId: organization.id } })).toBe(saved ? 1 : 0);
    }
  });

  it('un pago que se confirma mientras se aprueba una liquidación que también descuenta: nunca se cobra más de lo que se debe y lo que sobra se devuelve', async () => {
    const { organization, director } = await team();
    const debt = await debtOf(organization.id, director);
    const sale = await reachedSale(organization.id, 4);
    const { payout, figures } = await signedPayout(organization.id, sale.id, new Date());
    expect(figures.debt.collectedCents).toBeGreaterThan(0);
    const order = await startPayment(director, organization.id, { debtId: null, amountCents: debt.outstandingCents });
    const [approval, webhook] = await Promise.allSettled([approvePayout(db, payout.id, SIGNATURE_SECRET, new Date()), notify('PAYMENT', order, debt.outstandingCents)]);
    expect(webhook).toMatchObject({ status: 'fulfilled', value: { status: 200 } });
    const payment = await paymentRow(order);
    expect(payment.status).toBe('COMPLETED');
    const collected = (await db.entityDebtMovement.aggregate({ where: { debtId: debt.id, payoutId: { not: null } }, _sum: { amountCents: true } }))._sum.amountCents ?? 0;
    if (approval.status === 'fulfilled') {
      // La liquidación fue primero: descontó su parte y el pago saldó el resto; lo que sobra, a devolver.
      expect(collected).toBe(figures.debt.collectedCents);
      expect(payment).toMatchObject({ appliedCents: debt.outstandingCents - collected, excessCents: collected });
    } else {
      // El pago fue primero: lo firmado ya no vale (descontaría de una deuda saldada).
      expect(approval.reason).toMatchObject({ code: 'FIGURES_CHANGED' });
      expect(collected).toBe(0);
      expect(payment).toMatchObject({ appliedCents: debt.outstandingCents, excessCents: 0 });
    }
    expect(await debtRow(debt.id)).toMatchObject({ outstandingCents: 0 });
    expect(payment.appliedCents + collected).toBe(debt.outstandingCents);
    await expectReconciled(organization.id);
    await massRefundHandler(ctx(new Date()));
    expect(await balanceOf('REFUNDS_PAYABLE', organization.id)).toBe(0);
    await expectReconciled(organization.id);
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });
});

describe('QA-PAY27 · el día del cobro entero se fija al nacer (decisión 199, N62)', () => {
  it('cambiar «Días hasta el cobro entero» vale solo para las deudas nuevas; ampliar el plazo lo mueve los mismos días; la base no deja cambiarlo', async () => {
    const { organization, director } = await team();
    const debt = await debtOf(organization.id, director);
    expect(debt.originalFullCollectionAt).toEqual(debtFullCollectionBaseAt(debt.noticeAt, RULES));
    const before = fullCollectionAt(debt);
    try {
      await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { debtFullCollectionDays: RULES.fullCollectionDays + 10 } });
      expect(fullCollectionAt(await debtRow(debt.id))).toEqual(before);
      const view = await loadCampaignPayouts(db, SIGNATURE_SECRET, director, organization.id);
      expect(view.debts.debts.find((row) => row.id === debt.id)?.fullCollectionFrom).toBe(fullCollectionShownFrom(before).toISOString());
    } finally {
      await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: rulesData(RULES) });
    }
    // Ampliar el plazo 5 días mueve el cobro entero 5 días.
    const { actor } = await verifiedSuperadmin(db);
    await adjustEntityDebt(db, actor, debt.id, { action: 'EXTEND', dueOn: madridIsoDate(new Date(debt.dueAt.getTime() + 5 * DAY)), explanation: EXPLANATION });
    const extended = await debtRow(debt.id);
    expect(Math.round((fullCollectionAt(extended).getTime() - before.getTime()) / DAY)).toBe(5);
    expect(extended.originalFullCollectionAt).toEqual(debt.originalFullCollectionAt);
    await expect(db.$executeRawUnsafe(`UPDATE ${table('EntityDebt')} SET "originalFullCollectionAt" = "originalFullCollectionAt" + interval '1 day' WHERE "id" = ${debt.id}`)).rejects.toThrow();
  });
});
