import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildBiInitiativeRow } from '@/core/finance/bi-aggregate';
import { EntityDebtOverdueError, publishInitiative } from '@/core/finance/campaign-window';
import { calculateRealRevenueFromLedger } from '@/core/finance/bi-analytics.service';
import { DEFAULT_DEBT_RULES, debtDueAt, fullCollectionAt, type DebtRules } from '@/core/finance/entity-debt-rules';
import { getAccountBalance, getTrialBalance } from '@/core/finance/ledger.service';
import { reserveInitiativeQuotas } from '@/core/finance/quota-reservation';
import { campaignExpiryHandler } from '@/core/jobs/handlers/campaign-expiry';
import { checkEntityCharges } from '@/core/jobs/handlers/entity-charge-checks';
import { massRefundHandler } from '@/core/jobs/handlers/mass-refund';
import type { JobDeps } from '@/core/jobs/job-types';
import { AUTO_DELIVERY_DAY } from '@/core/payouts/auto-delivery-rules';
import { computeSignatureHash, payoutDigestFor } from '@/core/security/signature-hash';
import { madridIsoDate } from '@/core/studio/studio-draft';
import { signEventRefundToken } from '@/core/ticketing/event-schedule-rules';
import { reserveTickets } from '@/core/ticketing/ticket-reservation.service';
import type { KorumPrismaClient } from '@/lib/prisma';
import { getConsoleDebts } from '@/repositories/console.repository';
import { TenantAccessError, type SessionActor } from '@/repositories/tenant-guard';
import { loadBiFacts, loadGlobalRules } from '@/services/admin/bi-facts';
import { saveDebtRules } from '@/services/admin/debt-rules.service';
import { adjustEntityDebt } from '@/services/admin/entity-debts-admin.service';
import { runDebtSweep } from '@/services/debts/debt-sweep';
import { hasOverdueDebt, loadGlobalDebtRules } from '@/services/debts/entity-debts';
import { loadCampaignPayouts } from '@/services/panel/campaign-payouts-data';
import { submitExemptReview } from '@/services/panel/exempt-review.service';
import { payoutFiguresWithCharge } from '@/services/payments/entity-charge';
import { MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { handlePaymentWebhook } from '@/services/payments/paycomet-webhook.service';
import { approvePayout } from '@/services/payments/split-transfer.service';
import { deliverCampaignAutomatically } from '@/services/payouts/auto-delivery';
import { requestCampaignPayout } from '@/services/payouts/campaign-payout.service';
import { closeTakenWhole } from '@/services/payouts/charge-settlement';
import { claimEventRefund } from '@/services/ticketing/event-refund-link.service';
import { cancelEvent, rescheduleEvent } from '@/services/ticketing/event-schedule.service';
import { cifSequence, ensureCompanyAddress, INVOICING, QR_SECRET, restoreSettings, setIssuer, snapshotSettings, stubInvoicingEnv, type SettingsSnapshot } from './invoice-support';
import { closeReachedNow, createInitiative, createOrganization, createTestClient, createUser, table, TEST_HMAC_SECRET, testJobDeps, uniqueId, verifiedSuperadmin } from './test-database';

/**
 * QA-PAY20 · Sprint 5.20c contra PostgreSQL real (decisiones 190 a 194): las deudas de la entidad con KORUM.
 *
 * - Nace una deuda cuando el cargo por las devoluciones no lo cubre la venta (aquí, un evento cancelado), con su plazo, su aviso y su auditoría.
 * - Cada liquidación de la entidad descuenta una parte: en plazo, el porcentaje del motor de reglas; vencida, más; si la deuda cambia de etapa entre la firma y la
 *   aprobación, las firmas ya no valen. Si se lo lleva todo, la plataforma cierra la liquidación sola, sin firmas.
 * - El repaso diario avisa una sola vez de cada cosa (a los 15 días, 7 y 1 día antes, al vencer y en el cobro entero) y abre la alerta del cobro entero.
 * - El Super-Admin rebaja (con su rectificativa), deja de reclamar (pérdida de KORUM, la factura no se toca), amplía el plazo o levanta el bloqueo.
 * - Con una deuda vencida no se publica nada nuevo ni se envía a revisión una campaña al 0 %.
 * - La base no deja tocar lo pendiente a mano, acortar el plazo, borrar una deuda ni descontar de una liquidación más de lo que dice.
 *
 * Los umbrales se ponen sin «importe pequeño» (0 €), para ver el porcentaje con deudas de pocos euros; se restauran al terminar.
 */

const secrets = { accountCode: 'KORUMOCK', terminal: '1', password: 'contraseña-de-integración-deudas-de-la-entidad' };
const SIGNATURE_SECRET = 'secreto-de-integracion-de-las-firmas-deudas-entidad-01';
const DAY = 86_400_000;
const HOUR = 3_600_000;
const REFUND_FEE = 30;
const ADDRESS = { fiscalAddress: 'Carrer del Mar, 7', postalCode: '08003', city: 'Barcelona' };
const EXPLANATION = 'Acordado con la Presidencia de la entidad tras revisar las devoluciones.';
const RULES: DebtRules = { ...DEFAULT_DEBT_RULES, smallCents: 0 };
const DEBT_TEMPLATES = ['debt.created', 'debt.reminder', 'debt.overdue', 'debt.fullCollection', 'debt.collected', 'debt.adjusted'];
const nextCif = cifSequence(5_700_000);
const startedAt = new Date();
let db: KorumPrismaClient;
let mock: MockPaycometProvider;
let jobDeps: JobDeps;
let snapshot: SettingsSnapshot;
let previousRules: DebtRules = DEFAULT_DEBT_RULES;
let previousRefundFee = 0;
const created: string[] = [];

const rulesData = (rules: DebtRules) => ({ debtTermDays: rules.termDays, debtFullCollectionDays: rules.fullCollectionDays, debtSmallCents: rules.smallCents, debtInTermBps: rules.inTermBps, debtOverdueBps: rules.overdueBps });

beforeAll(async () => {
  stubInvoicingEnv();
  db = createTestClient();
  mock = new MockPaycometProvider({ secrets });
  jobDeps = { ...testJobDeps(), paymentProvider: async () => mock, invoicingProvider: () => { throw new Error('sin facturación'); }, refundOriginalIp: async () => '10.0.0.1' };
  const config = await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
  previousRefundFee = config.refundFeeCents;
  previousRules = await loadGlobalDebtRules(db);
  await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { refundFeeCents: REFUND_FEE, ...rulesData(RULES) } });
  snapshot = await snapshotSettings(db);
  await ensureCompanyAddress(db);
  await setIssuer(db, true);
});

afterAll(async () => {
  // El repaso de las deudas mira todas las de la base: lo que haya escrito para otras entidades con fechas futuras no debe quedar por enviar.
  await db.outboxMessage.deleteMany({ where: { status: 'PENDING', OR: [{ organizationId: { in: created } }, { templateKey: { in: DEBT_TEMPLATES }, createdAt: { gte: startedAt } }] } });
  await db.opsAlert.updateMany({ where: { status: 'OPEN', OR: [{ organizationId: { in: created } }, { type: 'ENTITY_DEBT_FULL_COLLECTION' }] }, data: { status: 'RESOLVED', resolvedAt: new Date() } });
  await db.initiative.updateMany({ where: { organizationId: { in: created }, status: { in: ['GOAL_REACHED', 'FUNDRAISING'] } }, data: { status: 'CANCELLED' } });
  await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { refundFeeCents: previousRefundFee, ...rulesData(previousRules) } });
  await restoreSettings(db, snapshot);
  vi.unstubAllEnvs();
  await db.$disconnect();
});

const ctx = (now: Date) => ({ db, now, batchSize: 50, deps: jobDeps });
const actorFor = (userId: string, organizationId: string, role: 'DIRECTOR' | 'COSIGNER'): Extract<SessionActor, { kind: 'user' }> => ({ kind: 'user', userId, isSuperadmin: false, memberships: [{ organizationId, role }], secondFactor: true });

/** Entidad verificada, con CIF, domicilio fiscal y email general, sus dos firmantes y unos Gastos de gestión digital de 0,30 € + 5 % por entrada. */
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
  return { organization, director: actorFor(director.id, organization.id, 'DIRECTOR') };
}

async function eventIn(organizationId: string, ticketPriceCents = 500, title = 'Festival de fin de curso') {
  const initiative = await createInitiative(db, organizationId, {
    status: 'FUNDRAISING',
    format: 'TICKETING',
    category: 'Taquilla',
    title,
    ticketSubtype: 'EVENT',
    ticketPriceCents,
    ticketMax: 20,
    ticketFeeMode: 'ADD',
    goalCents: ticketPriceCents * 20,
    maintFeeCents: 0
  });
  await reserveInitiativeQuotas(db, initiative.id);
  return initiative;
}

async function buyTicket(initiativeId: number) {
  const reservation = await reserveTickets(db, { initiativeId, quantity: 1, buyer: { guestEmail: `${uniqueId('familia')}@pruebas.example` }, paymentMethod: 'BIZUM' });
  const { rawBody, contentType } = mock.buildNotification({ kind: 'PAYMENT', order: reservation.paycometOrder, amountCents: reservation.totalChargedCents });
  expect(await handlePaymentWebhook(db, mock, rawBody, contentType, new Date(), { qrSecret: QR_SECRET })).toEqual({ status: 200, outcome: 'PROCESSED' });
  return reservation;
}

/** `MASS_REFUND` hasta que no queda nada por devolver y una pasada más (el cargo de una venta sin dinero nace cuando ya no queda ninguna devolución por hacer). */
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

/** Una deuda de verdad: la entidad cancela un evento con `buyers` compras de una entrada; todo se devuelve y el cargo entero queda como deuda. */
async function debtFromCancellation(organizationId: string, director: SessionActor, buyers: number) {
  const initiative = await eventIn(organizationId, 500, 'Concierto cancelado');
  for (let index = 0; index < buyers; index += 1) await buyTicket(initiative.id);
  expect(await cancelEvent(db, director, organizationId, { initiativeId: initiative.id })).toMatchObject({ status: 'REFUNDING' });
  await runMassRefund(initiative.id);
  const charge = await db.entityRefundCharge.findUniqueOrThrow({ where: { initiativeId: initiative.id } });
  const debt = await db.entityDebt.findUniqueOrThrow({ where: { entityRefundChargeId: charge.id } });
  return { initiative, charge, debt };
}

let chargeSequence = 0;
/** Campaña con presupuesto conseguida y cerrada, con una donación de 10 € cobrada hace cada uno de `ages` días (la entrega automática cuenta desde el cobro). */
async function reachedCampaign(organizationId: string, ages: number[]) {
  const initiative = await createInitiative(db, organizationId, { status: 'FUNDRAISING', format: 'BUDGET', goalCents: ages.length * 1_000, bracketFeeCents: 200, gatewayFeeCents: 100 });
  for (const age of ages) {
    chargeSequence += 1;
    const contribution = await db.contribution.create({
      data: {
        organizationId,
        initiativeId: initiative.id,
        fiscalYear: 2026,
        type: 'DONATION',
        amountCents: 1_000,
        totalChargedCents: 1_000,
        paymentMethod: 'BIZUM',
        paycometOrder: uniqueId('ORD'),
        status: 'PENDING',
        guestEmail: `${uniqueId('familia')}@pruebas.example`,
        createdAt: new Date(Date.now() - age * DAY + chargeSequence * 1_000)
      }
    });
    const { rawBody, contentType } = mock.buildNotification({ kind: 'PAYMENT', order: contribution.paycometOrder!, amountCents: 1_000 });
    expect(await handlePaymentWebhook(db, mock, rawBody, contentType, new Date(), { qrSecret: QR_SECRET })).toEqual({ status: 200, outcome: 'PROCESSED' });
  }
  await closeReachedNow(db, initiative.id);
  const reached = await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } });
  expect(reached.status).toBe('GOAL_REACHED');
  return reached;
}

/** Lleva el evento a su fecha (un minuto antes de ahora) con la tarea diaria: liquidable por lo vendido. */
async function reachDate(initiativeId: number) {
  await db.initiative.update({ where: { id: initiativeId }, data: { closesAt: new Date(Date.now() - 60_000) } });
  await campaignExpiryHandler(ctx(new Date()));
  expect((await db.initiative.findUniqueOrThrow({ where: { id: initiativeId } })).status).toBe('GOAL_REACHED');
}

/** Liquidación firmada por las dos personas con las cifras de `at` (con lo que se descuenta de la deuda ese día), como la pide y la firma el panel. */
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

type Entry = { account: string; direction: string; amountCents: number };
const sumOf = (entries: readonly Entry[], account: string, direction: 'DEBIT' | 'CREDIT') => entries.filter((entry) => entry.account === account && entry.direction === direction).reduce((sum, entry) => sum + entry.amountCents, 0);
const debtOf = (id: number) => db.entityDebt.findUniqueOrThrow({ where: { id } });
const receivable = async (organizationId: string) => (await getAccountBalance(db, 'ORG_CHARGES_RECEIVABLE', { organizationId })).balanceCents;
const generalOutbox = (organizationId: string, generalEmail: string) =>
  db.outboxMessage.findMany({ where: { organizationId, toAddress: generalEmail, templateKey: { in: DEBT_TEMPLATES } }, orderBy: { id: 'asc' }, select: { templateKey: true, idempotencyKey: true, payloadJson: true } });

/** La conciliación diaria: lo que dice el libro mayor de la entidad cuadra con lo pendiente de sus deudas y con sus cargos. */
async function expectReconciled(organizationId: string) {
  await checkEntityCharges(db, new Date());
  expect(await db.opsAlert.count({ where: { dedupeKey: `RECONCILIATION_MISMATCH:ENTITY_CHARGES:${organizationId}`, status: 'OPEN' } })).toBe(0);
  const outstanding = await db.entityDebt.aggregate({ where: { organizationId, origin: 'REFUND_CHARGE' }, _sum: { outstandingCents: true } });
  expect(await receivable(organizationId)).toBe(outstanding._sum.outstandingCents ?? 0);
}

describe('QA-PAY20 · nace la deuda', () => {
  it('el cargo que la venta no cubre queda como deuda, con su plazo de 30 días, su aviso a quienes firman y al email general, su auditoría y a la vista en el panel y en la consola', async () => {
    const { organization, director } = await team();
    const { initiative, charge, debt } = await debtFromCancellation(organization.id, director, 2);
    expect(charge.debtCents).toBeGreaterThan(0);
    expect(debt).toMatchObject({ organizationId: organization.id, initiativeId: initiative.id, origin: 'REFUND_CHARGE', originalCents: charge.debtCents, outstandingCents: charge.debtCents, settledAt: null, publishBlockLiftedAt: null });
    expect(debt.dueAt).toEqual(debtDueAt(debt.noticeAt, RULES));
    expect(Math.abs(debt.noticeAt.getTime() - Date.now())).toBeLessThan(10 * 60_000);

    // A las dos personas firmantes y al email general, una sola vez, sin datos de quien pagó.
    const notices = await db.outboxMessage.findMany({ where: { organizationId: organization.id, templateKey: 'debt.created' } });
    expect(notices).toHaveLength(3);
    expect(notices.map((notice) => notice.toAddress)).toContain(organization.generalEmail);
    for (const notice of notices) {
      expect(notice.payloadJson).toEqual({ debtId: debt.id, initiativeId: initiative.id, origin: 'REFUND_CHARGE', amountCents: charge.debtCents, dueAt: debt.dueAt.toISOString(), ...(notice.toAddress === organization.generalEmail ? { general: true } : {}) });
    }
    expect(await db.auditLog.findFirstOrThrow({ where: { action: 'entity_debt.created', targetId: String(debt.id) } })).toMatchObject({ actorType: 'SYSTEM', organizationId: organization.id });
    await expectReconciled(organization.id);

    // En Liquidaciones: lo que queda, su plazo y su etapa; no bloquea mientras está en plazo.
    const view = await loadCampaignPayouts(db, SIGNATURE_SECRET, director, organization.id, new Date());
    expect(view.debts).toMatchObject({ outstandingCents: charge.debtCents, publishBlocked: false });
    expect(view.debts.debts).toEqual([expect.objectContaining({ id: debt.id, reference: `DE-${debt.id}`, sourceReference: `CD-${charge.id}`, outstandingCents: charge.debtCents, stage: 'IN_TERM', blocksPublishing: false })]);

    // En la consola, solo el Super-Admin verificado.
    await expect(getConsoleDebts(db, director)).rejects.toBeInstanceOf(TenantAccessError);
    const { admin } = await verifiedSuperadmin(db);
    await expect(getConsoleDebts(db, { kind: 'user', userId: admin.id, isSuperadmin: true, memberships: [], secondFactor: false })).rejects.toBeInstanceOf(TenantAccessError);
    const consoleView = await getConsoleDebts(db, { kind: 'user', userId: admin.id, isSuperadmin: true, memberships: [], secondFactor: true });
    const row = consoleView.open.find((item) => item.id === debt.id);
    expect(row).toMatchObject({ organizationId: organization.id, origin: 'REFUND_CHARGE', outstandingCents: charge.debtCents, stage: 'IN_TERM', blocksPublishing: false, invoiceNumber: expect.stringMatching(/^FAC-/) });
    expect(JSON.stringify(row)).not.toContain('@');

    // La base no deja tocar lo pendiente a mano, acortar el plazo ni borrar la deuda.
    await db.entityDebt.update({ where: { id: debt.id }, data: { outstandingCents: 1 } });
    expect((await debtOf(debt.id)).outstandingCents).toBe(charge.debtCents);
    await expect(db.$executeRawUnsafe(`UPDATE ${table('EntityDebt')} SET "dueAt" = "dueAt" - interval '1 day' WHERE "id" = ${debt.id}`)).rejects.toThrow(/solo se puede ampliar/);
    await expect(db.$executeRawUnsafe(`UPDATE ${table('EntityDebt')} SET "originalCents" = "originalCents" + 1 WHERE "id" = ${debt.id}`)).rejects.toThrow(/no se edita/);
    await expect(db.$executeRawUnsafe(`DELETE FROM ${table('EntityDebt')} WHERE "id" = ${debt.id}`)).rejects.toThrow(/no se borra/);
  });
});

describe('QA-PAY20 · se descuenta de las liquidaciones (decisión 191)', () => {
  it('en plazo, el 25 % de lo que recibiría la entidad; si vence entre la firma y la aprobación, las firmas ya no valen; vencida, el 50 %; en el cobro entero, la plataforma cierra la liquidación sola', async () => {
    const { organization, director } = await team();
    const { debt } = await debtFromCancellation(organization.id, director, 6);

    // Una venta de la misma entidad: 1 entrada de 5 €. La deuda pasa del 25 % de lo que recibiría, así que solo se descuenta esa parte.
    const second = await eventIn(organization.id, 500, 'Festival de primavera');
    await buyTicket(second.id);
    await reachDate(second.id);
    const signedAt = new Date();
    const { payout, figures } = await signedPayout(organization.id, second.id, signedAt);
    const available = figures.netPaidCents + figures.debt.collectedCents;
    const inTerm = Math.floor((available * RULES.inTermBps) / 10_000);
    expect(inTerm).toBeLessThan(debt.outstandingCents);
    expect(figures.debt).toMatchObject({ stage: 'IN_TERM', collectedCents: inTerm });

    // Si, cuando se aprueba, la deuda ya ha vencido, se descontaría más: lo firmado ya no vale.
    const overdueAt = new Date(debt.dueAt.getTime() + HOUR);
    await expect(approvePayout(db, payout.id, SIGNATURE_SECRET, overdueAt)).rejects.toMatchObject({ code: 'FIGURES_CHANGED' });
    expect((await debtOf(debt.id)).outstandingCents).toBe(debt.outstandingCents);

    expect(await approvePayout(db, payout.id, SIGNATURE_SECRET, new Date())).toMatchObject({ approved: true });
    const afterFirst = await debtOf(debt.id);
    expect(afterFirst.outstandingCents).toBe(debt.outstandingCents - inTerm);
    expect(await db.escrowPayout.findUniqueOrThrow({ where: { id: payout.id } })).toMatchObject({ debtCollectedCents: inTerm, netPaidCents: available - inTerm });
    const approval = await db.ledgerJournal.findFirstOrThrow({ where: { payoutId: payout.id, kind: 'PAYOUT_APPROVAL' }, include: { entries: true } });
    expect(sumOf(approval.entries, 'ORG_CHARGES_RECEIVABLE', 'CREDIT')).toBe(inTerm);
    expect(sumOf(approval.entries, 'ORG_PAYABLE', 'CREDIT')).toBe(available - inTerm);
    const movement = await db.entityDebtMovement.findFirstOrThrow({ where: { debtId: debt.id, payoutId: payout.id } });
    expect(movement).toMatchObject({ kind: 'PAYOUT_COLLECTION', amountCents: inTerm, journalId: approval.id });
    const collected = await db.outboxMessage.findMany({ where: { organizationId: organization.id, templateKey: 'debt.collected' } });
    expect(collected).toHaveLength(3);
    expect(collected[0]?.payloadJson).toMatchObject({ payoutId: payout.id, collectedCents: inTerm, netPaidCents: available - inTerm, outstandingCents: afterFirst.outstandingCents });
    expect((await db.auditLog.findFirstOrThrow({ where: { action: 'entity_debt.collected', targetId: String(payout.id) } })).metadataJson).toMatchObject({ collectedCents: inTerm, stage: 'IN_TERM', debts: [debt.id] });
    await expectReconciled(organization.id);
    // La base no deja descontar de esa liquidación más de lo que dice.
    await expect(db.entityDebtMovement.create({ data: { debtId: debt.id, organizationId: organization.id, kind: 'PAYOUT_COLLECTION', amountCents: 1, payoutId: payout.id, journalId: approval.id } })).rejects.toThrow(/descontaría más deuda/);

    // Vencida: el 50 % de la siguiente.
    const third = await eventIn(organization.id, 500, 'Fiesta de verano');
    await buyTicket(third.id);
    await reachDate(third.id);
    const overdue = await signedPayout(organization.id, third.id, overdueAt);
    const availableThird = overdue.figures.netPaidCents + overdue.figures.debt.collectedCents;
    const half = Math.min(afterFirst.outstandingCents, Math.floor((availableThird * RULES.overdueBps) / 10_000));
    expect(overdue.figures.debt).toMatchObject({ stage: 'OVERDUE', collectedCents: half });
    expect(await approvePayout(db, overdue.payout.id, SIGNATURE_SECRET, overdueAt)).toMatchObject({ approved: true });
    const afterSecond = await debtOf(debt.id);
    expect(afterSecond.outstandingCents).toBe(afterFirst.outstandingCents - half);
    expect(afterSecond.outstandingCents).toBeGreaterThan(100);

    // En el cobro entero, una venta de 1 € se la lleva la deuda entera: la plataforma la cierra sin firmas y sin dinero para la entidad.
    const fullAt = new Date(fullCollectionAt(debt).getTime() + HOUR);
    const fourth = await eventIn(organization.id, 100, 'Mercadillo solidario');
    await buyTicket(fourth.id);
    await reachDate(fourth.id);
    const view = await loadCampaignPayouts(db, SIGNATURE_SECRET, director, organization.id, fullAt);
    expect(view.ready.find((row) => row.id === fourth.id)).toMatchObject({ blockers: ['DEBT_TAKES_ALL'], netPaidCents: 0 });
    const closed = await closeTakenWhole(db, fourth.id, fullAt);
    expect(closed).toMatchObject({ by: 'DEBT', payoutId: expect.any(Number) });
    const closedPayout = await db.escrowPayout.findUniqueOrThrow({ where: { id: (closed as { payoutId: number }).payoutId } });
    expect(closedPayout).toMatchObject({ status: 'EXECUTED', netPaidCents: 0, debtCollectedCents: 100, closedByDebtAt: fullAt, closedByChargeAt: null });
    expect(await db.doubleCheckSignature.count({ where: { payoutId: closedPayout.id } })).toBe(0);
    expect((await db.initiative.findUniqueOrThrow({ where: { id: fourth.id } })).status).toBe('CLOSED');
    expect((await debtOf(debt.id)).outstandingCents).toBe(afterSecond.outstandingCents - 100);
    expect(await db.auditLog.count({ where: { action: 'payout.closed_by_debt', targetId: String(closedPayout.id) } })).toBe(1);
    expect(await db.auditLog.count({ where: { action: 'initiative.status_changed', targetId: String(fourth.id), metadataJson: { path: ['reason'], equals: 'CLOSED_BY_DEBT' } } })).toBe(1);
    expect(await closeTakenWhole(db, fourth.id, fullAt)).toBeNull();
    await expectReconciled(organization.id);
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it('la entrega automática del día 85 también la descuenta: entrega el neto menos lo que toca; si reutiliza una liquidación ya pedida, descuenta lo que se debe hoy y no lo que se pidió', async () => {
    const { organization, director } = await team();
    const { debt } = await debtFromCancellation(organization.id, director, 10);

    // Una campaña conseguida cuyo cobro más antiguo llegó al día 85: sale sola, sin firmas, con la parte de la deuda que toca en plazo.
    const fresh = await reachedCampaign(organization.id, [AUTO_DELIVERY_DAY + 1, 40, 10]);
    const { figures } = await payoutFiguresWithCharge(db, fresh, new Date());
    const available = figures.netPaidCents + figures.debt.collectedCents;
    const inTerm = Math.floor((available * RULES.inTermBps) / 10_000);
    expect(debt.outstandingCents).toBeGreaterThan(inTerm + 100);
    expect(await deliverCampaignAutomatically(db, mock, fresh.id, { secret: SIGNATURE_SECRET })).toMatchObject({ status: 'EXECUTED', reused: false, automatic: true });
    const payout = await db.escrowPayout.findUniqueOrThrow({ where: { initiativeId: fresh.id }, include: { splits: true } });
    expect(payout).toMatchObject({ status: 'EXECUTED', netPaidCents: available - inTerm, debtCollectedCents: inTerm, closedByDebtAt: null, purposeConfirmedAt: null });
    expect(payout.autoDeliveredAt).not.toBeNull();
    expect(payout.splits.reduce((sum, split) => sum + split.amountCents, 0)).toBe(available - inTerm);
    const approval = await db.ledgerJournal.findFirstOrThrow({ where: { payoutId: payout.id, kind: 'PAYOUT_APPROVAL' }, include: { entries: true } });
    expect(sumOf(approval.entries, 'ORG_CHARGES_RECEIVABLE', 'CREDIT')).toBe(inTerm);
    expect(sumOf(approval.entries, 'ORG_PAYABLE', 'CREDIT')).toBe(available - inTerm);
    expect(await db.entityDebtMovement.findFirstOrThrow({ where: { debtId: debt.id, payoutId: payout.id } })).toMatchObject({ kind: 'PAYOUT_COLLECTION', amountCents: inTerm, journalId: approval.id });
    const afterFresh = await debtOf(debt.id);
    expect(afterFresh.outstandingCents).toBe(debt.outstandingCents - inTerm);
    expect(await db.outboxMessage.count({ where: { organizationId: organization.id, templateKey: 'debt.collected' } })).toBe(3);

    // Otra campaña con su liquidación ya pedida, con lo que se debía entonces. Antes de que salga, KORUM rebaja la deuda y queda menos de lo pedido: la entrega
    // automática reutiliza esa liquidación y descuenta lo que se debe hoy (que cabe en el porcentaje: la deuda entera), y la deuda queda saldada.
    const second = await reachedCampaign(organization.id, [AUTO_DELIVERY_DAY + 2, 20, 20]);
    const requested = await requestCampaignPayout(db, { secret: SIGNATURE_SECRET }, director, organization.id, { initiativeId: second.id, invoiceFileId: null, purposeConfirmed: true });
    expect((await db.escrowPayout.findUniqueOrThrow({ where: { id: requested.payoutId } })).debtCollectedCents).toBe(Math.min(afterFresh.outstandingCents, inTerm));
    const { actor } = await verifiedSuperadmin(db);
    const left = 100;
    await adjustEntityDebt(db, actor, debt.id, { action: 'REDUCE', reason: 'AGREEMENT', amountCents: afterFresh.outstandingCents - left, expectedOutstandingCents: afterFresh.outstandingCents, explanation: EXPLANATION }, new Date(), undefined, { invoicing: INVOICING });
    expect(await deliverCampaignAutomatically(db, mock, second.id, { secret: SIGNATURE_SECRET })).toMatchObject({ status: 'EXECUTED', payoutId: requested.payoutId, reused: true, automatic: true });
    expect(await db.escrowPayout.findUniqueOrThrow({ where: { id: requested.payoutId } })).toMatchObject({ status: 'EXECUTED', netPaidCents: available - left, debtCollectedCents: left });
    const settled = await debtOf(debt.id);
    expect(settled.outstandingCents).toBe(0);
    expect(settled.settledAt).not.toBeNull();
    await expectReconciled(organization.id);
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });
});

describe('QA-PAY20 · avisos y alerta del cobro entero (decisión 190)', () => {
  it('el repaso diario avisa una sola vez a los 15 días, 7 y 1 día antes, al vencer y en el cobro entero; la alerta se abre en el cobro entero y se cierra al saldarla', async () => {
    const { organization, director } = await team();
    const { debt } = await debtFromCancellation(organization.id, director, 2);
    const general = organization.generalEmail!;
    const at = {
      after15: new Date(debt.noticeAt.getTime() + 16 * DAY),
      before7: new Date(debt.dueAt.getTime() - 6 * DAY - 12 * HOUR),
      before1: new Date(debt.dueAt.getTime() - 12 * HOUR),
      overdue: new Date(debt.dueAt.getTime() + HOUR),
      full: new Date(fullCollectionAt(debt).getTime() + HOUR)
    };
    // Antes de los 15 días no hay nada nuevo que decir.
    await runDebtSweep(db, new Date(debt.noticeAt.getTime() + 3 * DAY), 50);
    expect(await generalOutbox(organization.id, general)).toHaveLength(1);
    for (const moment of Object.values(at)) {
      await runDebtSweep(db, moment, 50);
      await runDebtSweep(db, moment, 50);
    }
    const sent = await generalOutbox(organization.id, general);
    const dueDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(debt.dueAt);
    expect(sent.map((message) => message.idempotencyKey)).toEqual([
      `debt.created:general:debt:${debt.id}:created`,
      `debt.reminder:general:debt:${debt.id}:after-15`,
      `debt.reminder:general:debt:${debt.id}:before-7:${dueDay}`,
      `debt.reminder:general:debt:${debt.id}:before-1:${dueDay}`,
      `debt.overdue:general:debt:${debt.id}:overdue:${dueDay}`,
      `debt.fullCollection:general:debt:${debt.id}:full:${dueDay}`
    ]);
    expect((sent[3]?.payloadJson as { daysLeft: number }).daysLeft).toBeLessThanOrEqual(1);
    // Y a las dos personas firmantes, lo mismo.
    expect(await db.outboxMessage.count({ where: { organizationId: organization.id, templateKey: { in: DEBT_TEMPLATES }, userId: { not: null } } })).toBe(12);
    const alert = await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `ENTITY_DEBT_FULL_COLLECTION:${organization.id}` } });
    expect(alert).toMatchObject({ status: 'OPEN', type: 'ENTITY_DEBT_FULL_COLLECTION', organizationId: organization.id });
    expect(alert.detailJson).toMatchObject({ debts: 1, outstandingCents: debt.outstandingCents });

    // El Super-Admin deja de reclamarla entera: queda saldada, la alerta se cierra en el repaso siguiente y la deuda ya no admite cambios.
    const { actor } = await verifiedSuperadmin(db, at.full);
    expect(await adjustEntityDebt(db, actor, debt.id, { action: 'REDUCE', reason: 'UNPAID_WRITE_OFF', amountCents: debt.outstandingCents, expectedOutstandingCents: debt.outstandingCents, explanation: EXPLANATION }, at.full)).toMatchObject({ outstandingCents: 0, rectificationNumber: null });
    expect((await debtOf(debt.id)).settledAt).not.toBeNull();
    await runDebtSweep(db, new Date(at.full.getTime() + DAY), 50);
    expect((await db.opsAlert.findUniqueOrThrow({ where: { id: alert.id } })).status).toBe('RESOLVED');
    expect((await generalOutbox(organization.id, general)).filter((message) => message.templateKey !== 'debt.adjusted')).toHaveLength(6);
    await expect(adjustEntityDebt(db, actor, debt.id, { action: 'LIFT_BLOCK', explanation: EXPLANATION }, at.full)).rejects.toMatchObject({ reason: 'SETTLED' });
    await expectReconciled(organization.id);
  });
});

describe('QA-PAY20 · el Super-Admin la rebaja, deja de reclamarla, amplía el plazo o levanta el bloqueo (decisiones 193 y 194)', () => {
  it('rebajar lleva su rectificativa y deshace el ingreso con su IVA; dejar de reclamar es pérdida de KORUM y no toca la factura; nunca más de lo que queda', async () => {
    const { organization, director } = await team();
    const { charge, debt } = await debtFromCancellation(organization.id, director, 3);
    const { actor, admin } = await verifiedSuperadmin(db);
    const invoice = await db.invoice.findFirstOrThrow({ where: { entityRefundChargeId: charge.id, invoiceType: 'F1' }, include: { lines: true } });

    await expect(adjustEntityDebt(db, actor, debt.id, { action: 'REDUCE', reason: 'AGREEMENT', amountCents: debt.outstandingCents + 1, expectedOutstandingCents: debt.outstandingCents, explanation: EXPLANATION })).rejects.toMatchObject({ reason: 'AMOUNT_TOO_HIGH' });
    // Se decide sobre lo que se veía: si lo pendiente ha cambiado (una liquidación lo ha descontado), no se rebaja.
    await expect(adjustEntityDebt(db, actor, debt.id, { action: 'REDUCE', reason: 'AGREEMENT', amountCents: 50, expectedOutstandingCents: debt.outstandingCents + 7, explanation: EXPLANATION }, new Date(), undefined, { invoicing: INVOICING })).rejects.toMatchObject({ reason: 'STALE' });
    await expect(adjustEntityDebt(db, actor, debt.id, { action: 'REDUCE', reason: 'AGREEMENT', amountCents: 50, explanation: EXPLANATION }, new Date(), undefined, { invoicing: INVOICING })).rejects.toMatchObject({ reason: 'INVALID' });
    // Sin los datos del emisor no hay rectificativa: no se rebaja (sí se puede dejar de reclamar).
    await expect(adjustEntityDebt(db, actor, debt.id, { action: 'REDUCE', reason: 'AGREEMENT', amountCents: 50, expectedOutstandingCents: debt.outstandingCents, explanation: EXPLANATION })).rejects.toMatchObject({ reason: 'INVOICE_UNAVAILABLE' });
    await expect(adjustEntityDebt(db, actor, debt.id, { action: 'REDUCE', reason: 'AGREEMENT', amountCents: 50, expectedOutstandingCents: debt.outstandingCents, explanation: 'corta' }, new Date(), undefined, { invoicing: INVOICING })).rejects.toMatchObject({ reason: 'INVALID' });

    const revenueBefore = (await getAccountBalance(db, 'REFUND_FEES_RECOVERED', { organizationId: organization.id })).balanceCents;
    const reduced = await adjustEntityDebt(db, actor, debt.id, { action: 'REDUCE', reason: 'AGREEMENT', amountCents: 50, expectedOutstandingCents: debt.outstandingCents, explanation: EXPLANATION }, new Date(), undefined, { invoicing: INVOICING });
    expect(reduced).toMatchObject({ action: 'REDUCE', outstandingCents: debt.outstandingCents - 50, rectificationNumber: expect.stringMatching(/^REC-/) });
    const rectification = await db.invoice.findFirstOrThrow({ where: { rectifiesInvoiceId: invoice.id }, include: { lines: true } });
    expect(rectification).toMatchObject({ invoiceType: 'R1', organizationId: organization.id, totalAmountCents: -50 });
    const adjustment = await db.ledgerJournal.findFirstOrThrow({ where: { organizationId: organization.id, kind: 'ENTITY_DEBT_ADJUSTMENT' }, include: { entries: true } });
    expect(sumOf(adjustment.entries, 'ORG_CHARGES_RECEIVABLE', 'CREDIT')).toBe(50);
    // Lo rebajado sale primero del coste de devolver: su base y su cuota, como en la rectificativa.
    const refundCostLine = rectification.lines.find((line) => line.kind === 'REFUND_COST');
    expect(sumOf(adjustment.entries, 'REFUND_FEES_RECOVERED', 'DEBIT')).toBe(-(refundCostLine?.baseAmountCents ?? 0));
    expect(sumOf(adjustment.entries, 'TAX_PAYABLE_VAT', 'DEBIT')).toBe(-rectification.lines.reduce((sum, line) => sum + line.taxAmountCents, 0));
    expect((await getAccountBalance(db, 'REFUND_FEES_RECOVERED', { organizationId: organization.id })).balanceCents).toBe(revenueBefore + (refundCostLine?.baseAmountCents ?? 0));
    expect(await db.entityDebtMovement.findFirstOrThrow({ where: { debtId: debt.id, kind: 'FORGIVEN' } })).toMatchObject({ amountCents: 50, reason: 'AGREEMENT', actorUserId: admin.id, invoiceId: rectification.id, journalId: adjustment.id });
    expect(await db.auditLog.findFirstOrThrow({ where: { action: 'entity_debt.forgiven', targetId: String(debt.id) } })).toMatchObject({ actorType: 'USER', actorUserId: admin.id });
    expect((await db.outboxMessage.findMany({ where: { organizationId: organization.id, templateKey: 'debt.adjusted' } })).map((message) => message.payloadJson)).toContainEqual({ debtId: debt.id, initiativeId: debt.initiativeId, change: 'REDUCED', explanation: EXPLANATION, amountCents: 50, outstandingCents: debt.outstandingCents - 50, writtenOff: false });
    await expectReconciled(organization.id);

    // Dejar de reclamar el resto: pérdida de KORUM, sin rectificativa y la factura sigue igual.
    const rest = debt.outstandingCents - 50;
    const realRevenue = async () => {
      const facts = await loadBiFacts(db, await loadGlobalRules(db));
      const row = facts.initiatives.find((initiative) => initiative.id === debt.initiativeId);
      return { ...calculateRealRevenueFromLedger(facts.ledgerBalancesByOrganization.get(organization.id) ?? []), initiativeSunkCents: row?.settled.sunkCostsCents ?? 0 };
    };
    const revenueBeforeWriteOff = await realRevenue();
    expect(revenueBeforeWriteOff.debtWriteOffsCents).toBe(0);
    const writeOff = await adjustEntityDebt(db, actor, debt.id, { action: 'REDUCE', reason: 'UNPAID_WRITE_OFF', amountCents: rest, expectedOutstandingCents: rest, explanation: EXPLANATION });
    expect(writeOff).toMatchObject({ outstandingCents: 0, rectificationNumber: null });
    expect(await db.invoice.count({ where: { rectifiesInvoiceId: invoice.id } })).toBe(1);
    expect((await getAccountBalance(db, 'ORG_DEBT_WRITE_OFFS', { organizationId: organization.id })).balanceCents).toBe(rest);
    // El BI de la consola la cuenta como pérdida: el neto real de la entidad baja justo eso.
    const revenueAfterWriteOff = await realRevenue();
    expect(revenueAfterWriteOff.debtWriteOffsCents).toBe(rest);
    expect(revenueAfterWriteOff.netRevenueCents).toBe(revenueBeforeWriteOff.netRevenueCents - rest);
    // Y en la fila de su venta, como un coste ya ocurrido (igual que un contracargo asumido): las filas siguen sumando el neto de la entidad.
    expect(revenueAfterWriteOff.initiativeSunkCents).toBe(revenueBeforeWriteOff.initiativeSunkCents + rest);
    expect(await receivable(organization.id)).toBe(0);
    expect((await debtOf(debt.id)).settledAt).not.toBeNull();
    await expectReconciled(organization.id);
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it('una venta cancelada sin nada vendido, con su cargo como deuda: tiene su fila en el BI, y lo que KORUM deja de reclamar sale en ella sin pedir ajustar precios', async () => {
    const { organization, director } = await team();
    const initiative = await eventIn(organization.id, 500, 'Concierto aplazado y cancelado');
    const buyer = await buyTicket(initiative.id);
    // Cambia la fecha y quien compró pide su dinero en sus 14 días (esa devolución la paga la entidad); ya sin ventas, la entidad cancela: la venta queda cancelada.
    await rescheduleEvent(db, director, organization.id, { initiativeId: initiative.id, newDay: madridIsoDate(new Date(Date.now() + 12 * DAY)) });
    const reschedule = await db.eventReschedule.findFirstOrThrow({ where: { initiativeId: initiative.id }, orderBy: { id: 'desc' } });
    await claimEventRefund(db, TEST_HMAC_SECRET, { orgSlug: organization.slug, token: signEventRefundToken(TEST_HMAC_SECRET, reschedule.id, buyer.contributionId) }, { ip: '10.9.8.7' });
    await runMassRefund(initiative.id);
    expect(await cancelEvent(db, director, organization.id, { initiativeId: initiative.id })).toMatchObject({ status: 'CANCELLED' });
    await runMassRefund(initiative.id);
    const charge = await db.entityRefundCharge.findUniqueOrThrow({ where: { initiativeId: initiative.id } });
    const debt = await db.entityDebt.findUniqueOrThrow({ where: { entityRefundChargeId: charge.id } });
    expect(debt).toMatchObject({ originalCents: charge.debtCents, outstandingCents: charge.debtCents });

    const bi = async () => {
      const facts = await loadBiFacts(db, await loadGlobalRules(db));
      const initiativeFacts = facts.initiatives.find((row) => row.id === initiative.id);
      return { row: initiativeFacts ? buildBiInitiativeRow(initiativeFacts) : undefined, entity: calculateRealRevenueFromLedger(facts.ledgerBalancesByOrganization.get(organization.id) ?? []) };
    };
    const before = await bi();
    // La fila existe aunque esté cancelada: es la única de la entidad y suma su neto real.
    expect(before.row).toMatchObject({ status: 'CANCELLED', sunkCostsCents: 0, isNegativeReturnAlert: false });
    expect(before.row?.netRevenueCents).toBe(before.entity.netRevenueCents);

    const { actor } = await verifiedSuperadmin(db);
    await adjustEntityDebt(db, actor, debt.id, { action: 'REDUCE', reason: 'UNPAID_WRITE_OFF', amountCents: debt.outstandingCents, expectedOutstandingCents: debt.outstandingCents, explanation: EXPLANATION });
    const after = await bi();
    expect(after.entity.debtWriteOffsCents).toBe(debt.outstandingCents);
    expect(after.entity.netRevenueCents).toBe(before.entity.netRevenueCents - debt.outstandingCents);
    // La pérdida está en su fila, que sigue sumando el neto real de la entidad; avisa como pérdida, pero no es un precio mal puesto.
    expect(after.row).toMatchObject({ status: 'CANCELLED', sunkCostsCents: debt.outstandingCents, isNegativeReturnAlert: true, tariffFixApplies: false });
    expect(after.row?.netRevenueCents).toBe(after.entity.netRevenueCents);
    await expectReconciled(organization.id);
  });

  it('con una deuda vencida no se publica nada nuevo ni se envía a revisión; ampliar el plazo o levantar el bloqueo lo deja publicar, y el bloqueo solo se levanta si bloquea', async () => {
    const { organization, director } = await team();
    const { debt } = await debtFromCancellation(organization.id, director, 2);
    const overdueAt = new Date(debt.dueAt.getTime() + HOUR);
    const { actor } = await verifiedSuperadmin(db, overdueAt);
    expect(await hasOverdueDebt(db, organization.id, new Date())).toBe(false);
    expect(await hasOverdueDebt(db, organization.id, overdueAt)).toBe(true);
    const beforeDue = new Date(debt.dueAt.getTime() - HOUR);
    const { actor: early } = await verifiedSuperadmin(db, beforeDue);
    await expect(adjustEntityDebt(db, early, debt.id, { action: 'LIFT_BLOCK', explanation: EXPLANATION }, beforeDue)).rejects.toMatchObject({ reason: 'NOT_BLOCKING' });

    const draft = await createInitiative(db, organization.id, { stage: 'Toda la escuela', goalCents: 100_000, closesAt: new Date(overdueAt.getTime() + 20 * DAY) });
    await expect(publishInitiative(db, draft.id, overdueAt)).rejects.toBeInstanceOf(EntityDebtOverdueError);
    expect((await db.initiative.findUniqueOrThrow({ where: { id: draft.id } })).status).toBe('BUDGETING');
    const signer = actorFor((await db.organizationMember.findFirstOrThrow({ where: { organizationId: organization.id, role: 'DIRECTOR' } })).userId, organization.id, 'DIRECTOR');
    await expect(submitExemptReview(db, signer, organization.id, draft.id, overdueAt, { fingerprint: 'sin-cambios', goalCents: 100_000, terms: {} as never })).rejects.toMatchObject({ reason: 'DEBT_OVERDUE' });
    expect((await db.initiative.findUniqueOrThrow({ where: { id: draft.id } })).exemptReviewDeadlineAt).toBeNull();
    // En el panel, el aviso de que no se puede publicar.
    expect((await loadCampaignPayouts(db, SIGNATURE_SECRET, director, organization.id, overdueAt)).debts).toMatchObject({ publishBlocked: true });

    // Ampliar el plazo: nunca hacia atrás ni más allá de un año; con el plazo nuevo, ya no bloquea.
    const dueDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(debt.dueAt);
    await expect(adjustEntityDebt(db, actor, debt.id, { action: 'EXTEND', dueOn: dueDay, explanation: EXPLANATION }, overdueAt)).rejects.toMatchObject({ reason: 'DATE_NOT_LATER' });
    await expect(adjustEntityDebt(db, actor, debt.id, { action: 'EXTEND', dueOn: '2099-01-01', explanation: EXPLANATION }, overdueAt)).rejects.toMatchObject({ reason: 'DATE_NOT_LATER' });
    const newDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(new Date(overdueAt.getTime() + 15 * DAY));
    expect(await adjustEntityDebt(db, actor, debt.id, { action: 'EXTEND', dueOn: newDay, explanation: EXPLANATION }, overdueAt)).toMatchObject({ action: 'EXTEND', outstandingCents: debt.outstandingCents });
    const extended = await debtOf(debt.id);
    expect(extended.dueAt.getTime()).toBeGreaterThan(overdueAt.getTime());
    expect(await hasOverdueDebt(db, organization.id, overdueAt)).toBe(false);
    expect(await db.auditLog.count({ where: { action: 'entity_debt.extended', targetId: String(debt.id) } })).toBe(1);

    // Vencida otra vez: el Super-Admin levanta el bloqueo; la deuda sigue y se sigue descontando, pero deja publicar.
    const overdueAgain = new Date(extended.dueAt.getTime() + HOUR);
    expect(await hasOverdueDebt(db, organization.id, overdueAgain)).toBe(true);
    const { actor: later } = await verifiedSuperadmin(db, overdueAgain);
    expect(await adjustEntityDebt(db, later, debt.id, { action: 'LIFT_BLOCK', explanation: EXPLANATION }, overdueAgain)).toMatchObject({ action: 'LIFT_BLOCK', outstandingCents: debt.outstandingCents });
    expect(await hasOverdueDebt(db, organization.id, overdueAgain)).toBe(false);
    await expect(adjustEntityDebt(db, later, debt.id, { action: 'LIFT_BLOCK', explanation: EXPLANATION }, overdueAgain)).rejects.toMatchObject({ reason: 'NOT_BLOCKING' });
    await db.initiative.update({ where: { id: draft.id }, data: { closesAt: new Date(overdueAgain.getTime() + 20 * DAY) } });
    expect(await publishInitiative(db, draft.id, overdueAgain)).toEqual({ published: true });
    const changes = (await db.outboxMessage.findMany({ where: { organizationId: organization.id, templateKey: 'debt.adjusted', userId: null }, orderBy: { id: 'asc' } })).map((message) => (message.payloadJson as { change: string }).change);
    expect(changes).toEqual(['EXTENDED', 'BLOCK_LIFTED']);

    // Con el bloqueo levantado, el aviso de vencida no dice que no se pueda publicar.
    await runDebtSweep(db, overdueAgain, 50);
    expect((await db.outboxMessage.findFirstOrThrow({ where: { organizationId: organization.id, templateKey: 'debt.overdue', userId: null } })).payloadJson).toMatchObject({ debtId: debt.id, blockLifted: true });
    // Ampliar el plazo de una deuda con el bloqueo levantado lo vuelve a armar: si vuelve a vencer, vuelve a bloquear.
    const againDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(new Date(overdueAgain.getTime() + 10 * DAY));
    await adjustEntityDebt(db, later, debt.id, { action: 'EXTEND', dueOn: againDay, explanation: EXPLANATION }, overdueAgain);
    const rearmed = await debtOf(debt.id);
    expect(rearmed.publishBlockLiftedAt).toBeNull();
    expect(await hasOverdueDebt(db, organization.id, overdueAgain)).toBe(false);
    expect(await hasOverdueDebt(db, organization.id, new Date(rearmed.dueAt.getTime() + HOUR))).toBe(true);
    expect((await db.auditLog.findFirstOrThrow({ where: { action: 'entity_debt.extended', targetId: String(debt.id) }, orderBy: { id: 'desc' } })).metadataJson).toMatchObject({ blockRearmed: true });
    // El plazo con el que nació no cambia: el cobro entero se mueve los mismos días que el plazo.
    expect(rearmed.originalDueAt.getTime()).toBe(debt.dueAt.getTime());
  });

  it('con varias deudas, la más antigua decide la etapa: si se le amplió el plazo, una más nueva no anuncia ni cobra el cobro entero antes que ella (decisión 191)', async () => {
    const { organization, director } = await team();
    const { debt: older } = await debtFromCancellation(organization.id, director, 2);
    const { debt: newer } = await debtFromCancellation(organization.id, director, 2);
    // La más nueva sabe que hay otra antes: su aviso no promete cuánto se descuenta.
    expect((await db.outboxMessage.findFirstOrThrow({ where: { organizationId: organization.id, templateKey: 'debt.created', userId: null, payloadJson: { path: ['debtId'], equals: newer.id } } })).payloadJson).toMatchObject({ older: true });
    expect((await db.outboxMessage.findFirstOrThrow({ where: { organizationId: organization.id, templateKey: 'debt.created', userId: null, payloadJson: { path: ['debtId'], equals: older.id } } })).payloadJson).not.toHaveProperty('older');
    const { actor } = await verifiedSuperadmin(db);
    const farDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(new Date(Date.now() + 200 * DAY));
    await adjustEntityDebt(db, actor, older.id, { action: 'EXTEND', dueOn: farDay, explanation: EXPLANATION });
    const newerFull = new Date(fullCollectionAt(newer).getTime() + HOUR);
    await runDebtSweep(db, newerFull, 50);
    const sent = (await db.outboxMessage.findMany({ where: { organizationId: organization.id, userId: null, payloadJson: { path: ['debtId'], equals: newer.id } }, select: { idempotencyKey: true } })).map((message) => message.idempotencyKey);
    expect(sent.some((key) => key.includes(':overdue:'))).toBe(true);
    expect(sent.some((key) => key.includes(':full:'))).toBe(false);
    expect(await db.opsAlert.count({ where: { dedupeKey: `ENTITY_DEBT_FULL_COLLECTION:${organization.id}`, status: 'OPEN' } })).toBe(0);
    // El panel enseña la nueva como vencida (no «se cobra entera») y la etapa del cobro es la de la antigua, en plazo.
    const view = await loadCampaignPayouts(db, SIGNATURE_SECRET, director, organization.id, newerFull);
    expect(view.debts.collectionStage).toBe('IN_TERM');
    expect(view.debts.debts.find((row) => row.id === newer.id)).toMatchObject({ stage: 'OVERDUE', blocksPublishing: true });
    expect(view.debts.debts.find((row) => row.id === older.id)).toMatchObject({ stage: 'IN_TERM', blocksPublishing: false });
    expect(new Set(view.debts.debts.map((row) => row.fullCollectionFrom)).size).toBe(1);
  });
});

describe('QA-PAY20 · umbrales en el motor de reglas', () => {
  it('el Super-Admin verificado los cambia sin pisar lo que otra persona guardó, con su auditoría; la base no admite umbrales sin sentido', async () => {
    const { actor } = await verifiedSuperadmin(db);
    const current = await loadGlobalDebtRules(db);
    const next = { ...current, termDays: current.termDays + 5, fullCollectionDays: current.fullCollectionDays + 5 };
    await expect(saveDebtRules(db, actor, { rules: { ...next, overdueBps: next.inTermBps - 1 }, expected: current })).rejects.toMatchObject({ reason: 'INVALID' });
    await expect(saveDebtRules(db, actor, { rules: next, expected: { ...current, smallCents: current.smallCents + 1 } })).rejects.toMatchObject({ reason: 'STALE' });
    expect(await saveDebtRules(db, actor, { rules: next, expected: current })).toBe(true);
    expect(await loadGlobalDebtRules(db)).toEqual(next);
    expect(await saveDebtRules(db, actor, { rules: next, expected: next })).toBe(false);
    expect((await db.auditLog.findFirstOrThrow({ where: { action: 'rules.debt_rules_updated' }, orderBy: { id: 'desc' } })).metadataJson).toMatchObject({ changes: { termDays: { from: current.termDays, to: next.termDays } } });
    await expect(db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { debtFullCollectionDays: next.termDays } })).rejects.toThrow();
    // Volver a los de antes endurece el plazo y el cobro entero (decisión 210): sin motivo no se guarda; con él, lo reciben las entidades que siguen los generales.
    const follows = await team();
    const ownRules = await team();
    await db.organization.update({ where: { id: ownRules.organization.id }, data: { debtTermDays: 20, debtFullCollectionDays: 40, debtSmallCents: 5_000, debtInTermBps: 2_000, debtOverdueBps: 4_000 } });
    await expect(saveDebtRules(db, actor, { rules: current, expected: next })).rejects.toMatchObject({ reason: 'INVALID', fields: ['explanation'] });
    await expect(saveDebtRules(db, actor, { rules: current, expected: next, explanation: 'Llamad al 600 112 233 para hablarlo con KORUM, por favor.' })).rejects.toMatchObject({ reason: 'INVALID', fields: ['explanation'] });
    expect(await loadGlobalDebtRules(db)).toEqual(next);
    const reason = 'Revisado el riesgo general: más deudas vencidas sin pagar en el último trimestre.';
    expect(await saveDebtRules(db, actor, { rules: current, expected: next, explanation: reason })).toBe(true);
    const notices = await db.outboxMessage.findMany({ where: { templateKey: 'debt.rulesChanged', organizationId: { in: [follows.organization.id, ownRules.organization.id] } } });
    // Las dos personas que firman y el email general de la que sigue los generales; nada a la que tiene los suyos.
    expect(notices.map((message) => message.organizationId)).toEqual([follows.organization.id, follows.organization.id, follows.organization.id]);
    expect(notices[0]!.payloadJson).toMatchObject({ own: false, globalRules: true, explanation: reason, stricter: ['termDays', 'fullCollectionDays'], before: next, after: current });
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: 'rules.debt_rules_updated' }, orderBy: { id: 'desc' } });
    expect(audit.metadataJson).toMatchObject({ stricter: ['termDays', 'fullCollectionDays'], explanation: reason });
    expect((audit.metadataJson as { organizationsNotified: number }).organizationsNotified).toBeGreaterThanOrEqual(1);
    // Mejorarlos no pide motivo ni avisa a nadie.
    const before = await db.outboxMessage.count({ where: { templateKey: 'debt.rulesChanged' } });
    expect(await saveDebtRules(db, actor, { rules: next, expected: current })).toBe(true);
    expect(await db.outboxMessage.count({ where: { templateKey: 'debt.rulesChanged' } })).toBe(before);
    expect((await db.auditLog.findFirstOrThrow({ where: { action: 'rules.debt_rules_updated' }, orderBy: { id: 'desc' } })).metadataJson).toMatchObject({ stricter: [], explanation: null, organizationsNotified: 0 });
    expect(await saveDebtRules(db, actor, { rules: current, expected: next, explanation: reason })).toBe(true);
    await db.outboxMessage.deleteMany({ where: { templateKey: 'debt.rulesChanged', status: 'PENDING' } });
  });
});
