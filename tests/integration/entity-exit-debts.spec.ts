import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { addDays } from '@/core/entity/standing-rules';
import { DEFAULT_DEBT_RULES, type DebtRules } from '@/core/finance/entity-debt-rules';
import { getAccountBalance, getTrialBalance, postJournal } from '@/core/finance/ledger.service';
import { completeSignature } from '@/core/security/double-check.service';
import type { MemberRole } from '@/generated/prisma/enums';
import type { KorumPrismaClient } from '@/lib/prisma';
import { loadZeroBalanceOrganization } from '@/repositories/entity-debt.repository';
import { TenantAccessError, type SessionActor } from '@/repositories/tenant-guard';
import { loadBiSnapshot } from '@/services/admin/bi-snapshot';
import { ChargebackDecisionError, resolveChargebackCase } from '@/services/admin/chargeback-cases.service';
import { adjustEntityDebt } from '@/services/admin/entity-debts-admin.service';
import { announceClosure, releaseSuspendedFund, suspendEntity } from '@/services/admin/entity-standing.service';
import { startSponsorship } from '@/services/checkout/sponsorship.service';
import { startDebtPayment } from '@/services/debts/debt-payments';
import { loadGlobalDebtRules } from '@/services/debts/entity-debts';
import { cancelEntityExit, requestEntityExit } from '@/services/entity/entity-exit.service';
import { runEntityLifecycle } from '@/services/entity/entity-lifecycle';
import { flagWaitingExits } from '@/services/entity/exit-waiting';
import { loadEntityStandingView } from '@/services/entity/standing-view';
import { entityHasPendingMoney, loadExitBalance, zeroBalanceCertificateAvailable } from '@/services/entity/exit-balance';
import { loadActivityFund } from '@/services/panel/activity-fund-data';
import { loadCampaignPayouts } from '@/services/panel/campaign-payouts-data';
import { settleSignedFundPayout } from '@/services/payments/activity-fund-payout.service';
import { payoutFiguresWithCharge } from '@/services/payments/entity-charge';
import { retryCampaignPayout } from '@/services/payments/campaign-payout-settlement';
import { formatBankDateTime, MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { handlePaymentWebhook } from '@/services/payments/paycomet-webhook.service';
import { requestCampaignPayout } from '@/services/payouts/campaign-payout.service';
import { cancelFundPayout, requestFundPayout } from '@/services/sponsors/activity-fund.service';
import { expireCreditPools, sweepSponsorMoney } from '@/services/sponsors/sponsor-sweeps';
import { cifSequence, ensureCompanyAddress, INVOICING, QR_SECRET, restoreSettings, setIssuer, snapshotSettings, stubInvoicingEnv, type SettingsSnapshot } from './invoice-support';
import { acceptedTermsFor } from './payment-terms';
import { closeReachedNow, createInitiative, createOrganization, createTestClient, createUser, table, TEST_HMAC_SECRET, TEST_KEYRING, uniqueId, verifiedSuperadmin, openedPayload } from './test-database';
import { createPayout } from './payout-fixtures';

/**
 * QA-PAY28b · Sprint 5.20c3b contra PostgreSQL real: la baja con deuda o con contracargos abiertos (decisiones 197, 215, 216 y 217), las liquidaciones con la
 * entidad suspendida (N75, N83) y lo real de las entidades cerradas en el BI (N64).
 *
 * - Pedir la baja con deuda o con contracargos que se le pueden reclamar exige la casilla que lo reconoce, y se guarda lo que se debía; no se pide ni se anula
 *   con una liquidación a medio firmar que descuenta deuda. Desde que se pide, cada liquidación descuenta toda la deuda que cabe.
 * - Sin nada en marcha pero con deuda o contracargos abiertos, la baja queda en «baja operativa» (una vez, con su aviso) y espera, sin plazo, a quedar a 0; una
 *   venta devuelta cuyo cargo aún no ha nacido también la retiene. Lo mismo en un cierre de KORUM. A 0, los 30 días de descarga; una deuda que nace en ellos
 *   retiene el cierre.
 * - Una entidad ya cerrada no recibe deudas: la base no deja crearlas, un contracargo de algo suyo solo se cierra como ganado o asumido, y el de un pago de deuda
 *   lo pierde KORUM sin revivir la deuda.
 */

const secrets = { accountCode: 'KORUMOCK', terminal: '1', password: 'contraseña-de-integración-baja-con-deuda' };
const SECRET = TEST_HMAC_SECRET;
const DAY = 86_400_000;
const FUND = 25_000;
const PURPOSE = 'Material para las colonias de primavera y la fiesta de fin de curso';
const FACTS = 'La entidad no ha pagado su deuda vencida con KORUM dentro del plazo.';
const EXPLANATION = 'Revisado con la entidad: el caso se cierra según el expediente de PAYCOMET.';
const WRITE_OFF = 'La entidad ha cerrado su actividad y no se puede cobrar esta deuda.';
/** Con 15 días de plazo y 120 hasta el cobro entero, una deuda de hoy está vencida el día 16 y aún no se cobra entera. */
const OVERDUE_RULES: DebtRules = { termDays: 15, fullCollectionDays: 120, smallCents: 10_000, inTermBps: 2_500, overdueBps: 5_000 };
/** Con 90 días de plazo, una deuda de hoy sigue en plazo el día 61, cuando el dinero de un comercio llega al Fondo de actividades. */
const IN_TERM_RULES: DebtRules = { termDays: 90, fullCollectionDays: 180, smallCents: 10_000, inTermBps: 2_500, overdueBps: 5_000 };
const nextCif = cifSequence(6_200_000);
const startedAt = new Date();
let db: KorumPrismaClient;
let mock: MockPaycometProvider;
let snapshot: SettingsSnapshot;
let sponsorTerms: Awaited<ReturnType<typeof acceptedTermsFor>>;
let previousRules: DebtRules = DEFAULT_DEBT_RULES;
let ipSequence = 0;
const created: string[] = [];

const rulesData = (rules: DebtRules) => ({ debtTermDays: rules.termDays, debtFullCollectionDays: rules.fullCollectionDays, debtSmallCents: rules.smallCents, debtInTermBps: rules.inTermBps, debtOverdueBps: rules.overdueBps });

beforeAll(async () => {
  stubInvoicingEnv();
  db = createTestClient();
  mock = new MockPaycometProvider({ secrets });
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
  // Los umbrales de partida (30 días, 60 al cobro entero, 100 €, 25 % y 50 %): las cifras de estas pruebas cuentan con ellos.
  previousRules = await loadGlobalDebtRules(db);
  await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: rulesData(DEFAULT_DEBT_RULES) });
  snapshot = await snapshotSettings(db);
  await ensureCompanyAddress(db);
  await setIssuer(db, true);
  sponsorTerms = await acceptedTermsFor(db, 'SPONSOR');
});

afterAll(async () => {
  await db.outboxMessage.deleteMany({ where: { status: 'PENDING', OR: [{ organizationId: { in: created } }, { templateKey: { startsWith: 'debt.' }, createdAt: { gte: startedAt } }] } });
  await db.opsAlert.updateMany({ where: { status: 'OPEN', organizationId: { in: created } }, data: { status: 'RESOLVED', resolvedAt: new Date() } });
  await db.initiative.updateMany({ where: { organizationId: { in: created }, status: { in: ['GOAL_REACHED', 'FUNDRAISING'] } }, data: { status: 'CANCELLED' } });
  await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: rulesData(previousRules) });
  await restoreSettings(db, snapshot);
  vi.unstubAllEnvs();
  await db.$disconnect();
});

// Rango propio (172.120.x.x): el límite de intentos del checkout agrupa por subred /24 y la base se comparte con otras pruebas.
const freshIp = () => {
  ipSequence += 1;
  return `172.${120 + (Math.floor(ipSequence / 250) % 5)}.${ipSequence % 250}.9`;
};
const actorFor = (userId: string, organizationId: string, role: MemberRole): Extract<SessionActor, { kind: 'user' }> => ({ kind: 'user', userId, isSuperadmin: false, memberships: [{ organizationId, role }], secondFactor: true });
const raw = (sql: string) => db.$executeRawUnsafe(sql.replaceAll('"OrganizationExit"', table('OrganizationExit')).replaceAll('"EntityDebt"', table('EntityDebt')));
const fresh = (now?: Date) => ({ secondFactorFresh: true, ...(now ? { now } : {}) });

/** Entidad verificada, con email general, domicilio fiscal y sus dos firmantes. */
async function team() {
  const organization = await createOrganization(db, {
    customRules: true,
    paycometSplitId: uniqueId('split'),
    kybStatus: 'VERIFIED',
    sponsorRenewalRule: 'SOONEST',
    maintAnnualCapCents: 100_000,
    generalEmail: `${uniqueId('general')}@pruebas.example`,
    cif: nextCif(),
    fiscalAddress: 'Carrer del Mar, 9',
    postalCode: '08003',
    city: 'Barcelona'
  });
  created.push(organization.id);
  const director = await createUser(db, { twoFactorEnabled: true });
  const cosigner = await createUser(db, { twoFactorEnabled: true });
  await db.organizationMember.createMany({ data: [{ organizationId: organization.id, userId: director.id, role: 'DIRECTOR' }, { organizationId: organization.id, userId: cosigner.id, role: 'COSIGNER' }] });
  return { organization, director: actorFor(director.id, organization.id, 'DIRECTOR'), cosigner: actorFor(cosigner.id, organization.id, 'COSIGNER') };
}
type Team = Awaited<ReturnType<typeof team>>;

const deliver = (kind: 'PAYMENT' | 'CHARGEBACK', order: string, amountCents: number) => {
  const { rawBody, contentType } = mock.buildNotification({ kind, order, amountCents });
  return handlePaymentWebhook(db, mock, rawBody, contentType, new Date(), { qrSecret: QR_SECRET, invoicing: INVOICING, documentsSecret: SECRET });
};

/** Una donación de `amountCents` a una campaña ya liquidada a la entidad: el dinero salió de la hucha hacia su cuenta (la hucha queda a 0). */
async function settledDonation(organizationId: string, amountCents: number) {
  const initiative = await createInitiative(db, organizationId, { status: 'FUNDRAISING', goalCents: 1_000_000, title: 'Excursión a la granja escuela' });
  const contribution = await db.contribution.create({
    data: { organizationId, initiativeId: initiative.id, fiscalYear: 2026, type: 'DONATION', amountCents, guaranteeContributionCents: 0, totalChargedCents: amountCents, paymentMethod: 'BIZUM', paycometOrder: uniqueId('ORD'), status: 'PENDING', guestEmail: `${uniqueId('donante')}@pruebas.example` }
  });
  expect(await deliver('PAYMENT', contribution.paycometOrder!, amountCents)).toMatchObject({ status: 200, outcome: 'PROCESSED' });
  await createPayout(db, { purposeConfirmedAt: new Date(), organizationId, initiativeId: initiative.id, destinationType: 'ORGANIZATION', beneficiaryName: 'AMPA', netPaidCents: amountCents, korumFeeSettledCents: 0, status: 'EXECUTED' });
  await postJournal(db, {
    idempotencyKey: uniqueId('test:settled-donation'),
    kind: 'SPLIT_PAYOUT_ORGANIZATION',
    description: 'Liquidada a la entidad',
    organizationId,
    initiativeId: initiative.id,
    lines: [
      { account: 'INITIATIVE_ESCROW', direction: 'DEBIT', amountCents, organizationId, initiativeId: initiative.id },
      { account: 'PSP_CLEARING', direction: 'CREDIT', amountCents, organizationId }
    ]
  });
  return { initiative, contribution };
}

/** Un contracargo abierto de algo ya liquidado a la entidad: se le puede reclamar si KORUM lo pierde. La campaña ya está cerrada. */
async function openCase(organizationId: string, amountCents: number) {
  const { initiative, contribution } = await settledDonation(organizationId, amountCents);
  await deliver('CHARGEBACK', contribution.paycometOrder!, amountCents);
  await db.initiative.update({ where: { id: initiative.id }, data: { status: 'CLOSED' } });
  const opened = await db.chargebackCase.findUniqueOrThrow({ where: { contributionId: contribution.id } });
  expect(opened.claimableCents).toBe(amountCents);
  return opened;
}

/** Una deuda reclamada tras un contracargo (Sprint 5.19b): el Super-Admin cierra el caso reclamándolo a la entidad, y la deuda nace con su plazo. */
async function claimedDebt(organizationId: string, amountCents: number) {
  const opened = await openCase(organizationId, amountCents);
  const { actor } = await verifiedSuperadmin(db, new Date(), 'chargeback.resolve');
  expect(await resolveChargebackCase(db, actor, opened.id, { outcome: 'CLAIMED_FROM_ENTITY', reason: 'EVENT_NOT_HELD', explanation: 'La actividad no se hizo y la familia reclamó a su banco.' })).toMatchObject({ claimedCents: amountCents });
  return db.entityDebt.findFirstOrThrow({ where: { chargebackCaseId: opened.id } });
}

async function writeOff(debtId: number, at = new Date()) {
  const debt = await db.entityDebt.findUniqueOrThrow({ where: { id: debtId } });
  const { actor } = await verifiedSuperadmin(db, at, 'debt.adjust');
  await adjustEntityDebt(db, actor, debtId, { action: 'REDUCE', reason: 'UNPAID_WRITE_OFF', amountCents: debt.outstandingCents, expectedOutstandingCents: debt.outstandingCents, explanation: WRITE_OFF }, at);
}

/** Un comercio que dona 250 € a una campaña que fracasa: su dinero va a la bolsa, la bolsa vence y pasa al Fondo. Devuelve el momento «después» (día 61). */
async function toFund(context: Team) {
  const origin = await createInitiative(db, context.organization.id, { status: 'FUNDRAISING', format: 'BUDGET', goalCents: 1_000_000, title: 'Toldos para el patio' });
  const result = await startSponsorship(
    { db, provider: mock, keyring: TEST_KEYRING, hmacSecret: SECRET },
    { orgSlug: context.organization.slug, initiativeId: origin.id, locale: 'es', method: 'CARD', tierCents: FUND, matchingPool: false, businessName: 'Papelería Nube', taxId: 'B-12345674', contactPerson: 'Iván Sanz', phone: '600 44 55 66', email: `${uniqueId('comercio')}@nube.example`, sector: 'Papelería', promo: '10 % en material', promoCode: 'nube10', autoRenew: false, address: 'Calle Mayor 12, 28013 Madrid', terms: sponsorTerms },
    { session: null, ip: freshIp() }
  );
  if (result.status !== 'REDIRECT') throw new Error(`El patrocinio no arrancó: ${result.status}`);
  const order = new URL(result.url, 'http://localhost').searchParams.get('pedido')!;
  const contribution = await db.contribution.findUniqueOrThrow({ where: { paycometOrder: order } });
  expect(await deliver('PAYMENT', order, contribution.totalChargedCents)).toMatchObject({ status: 200, outcome: 'PROCESSED' });
  await db.initiative.update({ where: { id: origin.id }, data: { status: 'REFUNDING' } });
  await sweepSponsorMoney(db, new Date(), 50);
  const later = new Date(Date.now() + 61 * DAY);
  await expireCreditPools(db, later, 500);
  // Ya repartida: la campaña de origen no queda en marcha (no retiene la baja).
  await db.initiative.update({ where: { id: origin.id }, data: { status: 'REFUNDED' } });
  return { later };
}

/** Campaña con presupuesto conseguida: dos donaciones de 100 €, comisión de tramo 2 € y pasarela 1 € (neto para la entidad: 197 €). */
async function reachedCampaign(organizationId: string) {
  const initiative = await createInitiative(db, organizationId, { status: 'FUNDRAISING', format: 'BUDGET', goalCents: 20_000, bracketFeeCents: 200, gatewayFeeCents: 100, title: 'Pizarras digitales' });
  for (let index = 0; index < 2; index += 1) {
    const contribution = await db.contribution.create({
      data: { organizationId, initiativeId: initiative.id, fiscalYear: 2026, type: 'DONATION', amountCents: 10_000, guaranteeContributionCents: 0, totalChargedCents: 10_000, paymentMethod: 'CARD', paycometOrder: uniqueId('ORD'), status: 'PENDING', guestEmail: `${uniqueId('donante')}@pruebas.example` }
    });
    expect(await deliver('PAYMENT', contribution.paycometOrder!, 10_000)).toMatchObject({ status: 200, outcome: 'PROCESSED' });
  }
  await closeReachedNow(db, initiative.id);
  return db.initiative.findUniqueOrThrow({ where: { id: initiative.id } });
}

/** Lo que enseña el formulario al marcar la casilla: lo pendiente de ese momento. */
const acknowledging = async (organizationId: string) => {
  const balance = await loadExitBalance(db, organizationId);
  return { confirm: true, acknowledgeDebt: true, acknowledgedDebtCents: balance.debtCents, acknowledgedOpenCases: balance.openCases };
};
const exitOf = (organizationId: string) => db.organizationExit.findFirstOrThrow({ where: { organizationId }, orderBy: { id: 'desc' } });
const standingStages = async (organizationId: string) =>
  (await db.outboxMessage.findMany({ where: { organizationId, templateKey: 'org.standing' }, select: { payloadJson: true } })).map((row) => (row.payloadJson as { stage: string }).stage);
const count = (stages: string[], stage: string) => stages.filter((value) => value === stage).length;

describe('N91 · lo pendiente de una baja solo se lee donde se enseña', () => {
  it('con la baja abierta, el aviso fijo lo lee; una página que no lo enseña lo salta', async () => {
    const context = await team();
    await claimedDebt(context.organization.id, 4_000);
    await requestEntityExit(db, context.director, context.organization.id, await acknowledging(context.organization.id), fresh());
    expect(await loadEntityStandingView(db, context.organization.id)).toMatchObject({ balance: { debtCents: 4_000 }, certificateAvailable: false });
    const skipped = await loadEntityStandingView(db, context.organization.id, new Date(), { skipBalance: true });
    expect(skipped).toMatchObject({ balance: null, certificateAvailable: false, pendingMoney: false });
    expect(skipped.exit).not.toBeNull();
  });
});

describe('QA-PAY28b · pedir la baja con deuda o con contracargos abiertos (decisiones 197 y 215)', () => {
  it('sin la casilla no se pide; con ella se guarda lo que se debía y los contracargos abiertos, no se puede cambiar y el aviso lo dice', async () => {
    const context = await team();
    const debt = await claimedDebt(context.organization.id, 15_000);
    await openCase(context.organization.id, 2_500);
    expect(await loadExitBalance(db, context.organization.id)).toEqual({ debtCents: 15_000, debts: 1, oldestDebtId: debt.id, openCases: 1, openCaseCents: 2_500, paymentsInFlight: 0, chargesPending: 0 });
    await expect(requestEntityExit(db, context.cosigner, context.organization.id, { confirm: true }, fresh())).rejects.toMatchObject({ reason: 'DEBT_NOT_ACKNOWLEDGED' });
    expect(await db.organizationExit.count({ where: { organizationId: context.organization.id } })).toBe(0);
    // Lo que se debe lo calcula el servidor: el formulario solo dice lo que enseñaba y, si no coincide, no se pide nada.
    await expect(requestEntityExit(db, context.cosigner, context.organization.id, { confirm: true, acknowledgeDebt: true, debtCents: 0 }, fresh())).rejects.toMatchObject({ reason: 'INVALID' });
    await expect(requestEntityExit(db, context.cosigner, context.organization.id, { confirm: true, acknowledgeDebt: true }, fresh())).rejects.toMatchObject({ reason: 'INVALID' });
    // La página se abrió antes de que naciera la deuda o se abriera el caso: lo reconocido no sería lo que se vio.
    await expect(
      requestEntityExit(db, context.cosigner, context.organization.id, { confirm: true, acknowledgeDebt: true, acknowledgedDebtCents: 0, acknowledgedOpenCases: 1 }, fresh())
    ).rejects.toMatchObject({ reason: 'BALANCE_CHANGED' });
    await expect(
      requestEntityExit(db, context.cosigner, context.organization.id, { confirm: true, acknowledgeDebt: true, acknowledgedDebtCents: 15_000, acknowledgedOpenCases: 0 }, fresh())
    ).rejects.toMatchObject({ reason: 'BALANCE_CHANGED' });
    expect(await db.organizationExit.count({ where: { organizationId: context.organization.id } })).toBe(0);

    await requestEntityExit(db, context.cosigner, context.organization.id, await acknowledging(context.organization.id), fresh());
    const exit = await exitOf(context.organization.id);
    expect(exit).toMatchObject({ status: 'WINDING_DOWN', acknowledgedDebtCents: 15_000, acknowledgedOpenCases: 1 });
    expect(exit.debtAcknowledgedAt).not.toBeNull();
    const notice = await db.outboxMessage.findFirstOrThrow({ where: { organizationId: context.organization.id, templateKey: 'org.standing' } });
    expect(notice.payloadJson).toMatchObject({ stage: 'EXIT_REQUESTED', debtCents: '15000', openCases: '1' });
    expect(await db.auditLog.findFirstOrThrow({ where: { organizationId: context.organization.id, action: 'organization.exit_requested' } })).toMatchObject({ metadataJson: expect.objectContaining({ debtAcknowledged: true, debtCents: 15_000, openCases: 1 }) });
    await expect(raw(`UPDATE "OrganizationExit" SET "acknowledgedDebtCents" = 0 WHERE "id" = ${exit.id}`)).rejects.toThrow(/KORUM_IMMUTABLE/);
    // La deuda sigue siendo la misma: reconocerla no la cambia.
    expect((await db.entityDebt.findUniqueOrThrow({ where: { id: debt.id } })).outstandingCents).toBe(15_000);
  });

  it('desde que se pide, cada liquidación descuenta toda la deuda que cabe; con una a medio firmar que la descuenta, la baja ni se pide ni se anula', async () => {
    const context = await team();
    await db.organization.update({ where: { id: context.organization.id }, data: rulesData(IN_TERM_RULES) });
    await claimedDebt(context.organization.id, 15_000);
    const campaign = await reachedCampaign(context.organization.id);
    const { later } = await toFund(context);
    // En plazo y sin la baja: de cada liquidación, lo mayor entre 100 € y el 25 %.
    expect((await payoutFiguresWithCharge(db, campaign, later)).figures.debt.collectedCents).toBe(10_000);
    expect((await loadActivityFund(db, SECRET, context.director, context.organization.id, later)).debt).toEqual({ collectedCents: 10_000, netCents: FUND - 10_000 });

    const pending = await requestFundPayout(db, SECRET, context.director, context.organization.id, { purpose: PURPOSE }, later);
    await expect(requestEntityExit(db, context.director, context.organization.id, await acknowledging(context.organization.id), fresh(later))).rejects.toMatchObject({ reason: 'PAYOUT_PENDING' });
    await cancelFundPayout(db, context.director, context.organization.id, { payoutId: pending.payoutId }, later);
    await requestEntityExit(db, context.director, context.organization.id, await acknowledging(context.organization.id), fresh(later));

    // Con la baja pedida, toda la que cabe (decisión 215), en la campaña y en el Fondo; el panel lo dice.
    expect((await payoutFiguresWithCharge(db, campaign, later)).figures.debt.collectedCents).toBe(15_000);
    expect((await loadActivityFund(db, SECRET, context.director, context.organization.id, later)).debt).toEqual({ collectedCents: 15_000, netCents: FUND - 15_000 });
    expect((await loadCampaignPayouts(db, SECRET, context.director, context.organization.id, later)).debts).toMatchObject({ leaving: true, outstandingCents: 15_000 });

    // Una liquidación pedida ya con la baja la descuenta entera: anular la baja la dejaría sin firmas válidas.
    const leavingPayout = await requestFundPayout(db, SECRET, context.director, context.organization.id, { purpose: PURPOSE }, later);
    expect(leavingPayout.debtCollectedCents).toBe(15_000);
    await expect(cancelEntityExit(db, context.cosigner, context.organization.id, { confirm: true }, fresh(later))).rejects.toMatchObject({ reason: 'PAYOUT_PENDING' });
    await cancelFundPayout(db, context.cosigner, context.organization.id, { payoutId: leavingPayout.payoutId }, later);
    await cancelEntityExit(db, context.cosigner, context.organization.id, { confirm: true }, fresh(later));
    expect((await payoutFiguresWithCharge(db, campaign, later)).figures.debt.collectedCents).toBe(10_000);
  });

  it('con una deuda pequeña, que la etapa ya descuenta entera, una liquidación a medio firmar no impide pedir ni anular la baja', async () => {
    const context = await team();
    await db.organization.update({ where: { id: context.organization.id }, data: rulesData(IN_TERM_RULES) });
    await claimedDebt(context.organization.id, 5_000);
    const { later } = await toFund(context);
    const pending = await requestFundPayout(db, SECRET, context.director, context.organization.id, { purpose: PURPOSE }, later);
    expect(pending.debtCollectedCents).toBe(5_000);
    // Por etapas o entera, descuenta lo mismo: lo firmado sigue valiendo.
    await requestEntityExit(db, context.director, context.organization.id, await acknowledging(context.organization.id), fresh(later));
    await cancelEntityExit(db, context.cosigner, context.organization.id, { confirm: true }, fresh(later));
    await cancelFundPayout(db, context.director, context.organization.id, { payoutId: pending.payoutId }, later);
  });
});

describe('QA-PAY28b · baja operativa hasta quedar a 0 (decisión 216)', () => {
  it('sin nada en marcha y con deuda queda en baja operativa una vez, con su aviso; perdonada la deuda empiezan los 30 días, y una deuda nueva en ellos retiene el cierre', async () => {
    const context = await team();
    const debt = await claimedDebt(context.organization.id, 15_000);
    await requestEntityExit(db, context.director, context.organization.id, await acknowledging(context.organization.id), fresh());
    const t0 = new Date();
    await runEntityLifecycle(db, t0, 50);
    const operational = await exitOf(context.organization.id);
    expect(operational).toMatchObject({ status: 'WINDING_DOWN' });
    expect(operational.operationalAt?.getTime()).toBe(t0.getTime());
    // A quienes firman y al email general, una sola vez aunque la tarea pase cada día.
    expect(count(await standingStages(context.organization.id), 'EXIT_OPERATIONAL')).toBe(3);
    await runEntityLifecycle(db, addDays(t0, 1), 50);
    expect(count(await standingStages(context.organization.id), 'EXIT_OPERATIONAL')).toBe(3);
    expect((await exitOf(context.organization.id)).operationalAt?.getTime()).toBe(t0.getTime());
    expect(await db.auditLog.count({ where: { organizationId: context.organization.id, action: 'organization.exit_operational' } })).toBe(1);
    await expect(raw(`UPDATE "OrganizationExit" SET "operationalAt" = now() WHERE "id" = ${operational.id}`)).rejects.toThrow(/KORUM_IMMUTABLE/);

    // El Super-Admin deja de reclamarla: a 0, empiezan los 30 días.
    await writeOff(debt.id);
    await runEntityLifecycle(db, t0, 50);
    const download = await exitOf(context.organization.id);
    expect(download.status).toBe('DOWNLOAD_WINDOW');
    expect(download.downloadEndsAt?.getTime()).toBe(addDays(t0, 30).getTime());
    expect(await zeroBalanceCertificateAvailable(db, context.organization.id, t0)).toBe(true);

    // En los 30 días nace otra deuda: pasados, no se cierra hasta quedar a 0, y ya no hay certificado de saldo cero.
    const late = await claimedDebt(context.organization.id, 2_000);
    expect(await zeroBalanceCertificateAvailable(db, context.organization.id, t0)).toBe(false);
    await runEntityLifecycle(db, addDays(t0, 31), 50);
    expect(await exitOf(context.organization.id)).toMatchObject({ status: 'DOWNLOAD_WINDOW', closedAt: null });
    expect((await db.organization.findUniqueOrThrow({ where: { id: context.organization.id } })).archivedAt).toBeNull();
    await writeOff(late.id);
    await runEntityLifecycle(db, addDays(t0, 31), 50);
    expect((await exitOf(context.organization.id)).status).toBe('CLOSED');
    expect((await db.organization.findUniqueOrThrow({ where: { id: context.organization.id } })).archivedAt).not.toBeNull();
  });

  it('un contracargo abierto que se le puede reclamar la retiene; cerrado como lo asume KORUM, sigue sola', async () => {
    const context = await team();
    const opened = await openCase(context.organization.id, 2_500);
    await requestEntityExit(db, context.director, context.organization.id, await acknowledging(context.organization.id), fresh());
    await runEntityLifecycle(db, new Date(), 50);
    expect((await exitOf(context.organization.id)).operationalAt).not.toBeNull();
    const { actor } = await verifiedSuperadmin(db, new Date(), 'chargeback.resolve');
    await resolveChargebackCase(db, actor, opened.id, { outcome: 'ASSUMED_BY_KORUM', korumReason: 'DEFENSE_NOT_SUBMITTED', explanation: EXPLANATION });
    await runEntityLifecycle(db, new Date(), 50);
    expect((await exitOf(context.organization.id)).status).toBe('DOWNLOAD_WINDOW');
  });

  it('un cierre decidido por KORUM espera igual a que la entidad quede a 0', async () => {
    const context = await team();
    const debt = await claimedDebt(context.organization.id, 4_000);
    const now = new Date();
    await suspendEntity(db, (await verifiedSuperadmin(db, now, 'organization.suspend')).actor, { organizationId: context.organization.id, reason: 'SERIOUS_BREACH', facts: 'Incumplimientos graves de las condiciones comprobados por KORUM.' }, now);
    await announceClosure(db, (await verifiedSuperadmin(db, now, 'organization.closure_announce')).actor, { organizationId: context.organization.id, confirm: true }, now);
    const after = addDays(now, 31);
    await runEntityLifecycle(db, after, 50);
    const exit = await exitOf(context.organization.id);
    expect(exit).toMatchObject({ origin: 'KORUM_CLOSURE', status: 'WINDING_DOWN' });
    expect(exit.operationalAt).not.toBeNull();
    // La entidad no reconoce nada: la baja no la pidió ella.
    expect(exit.debtAcknowledgedAt).toBeNull();
    await writeOff(debt.id, after);
    await runEntityLifecycle(db, after, 50);
    expect((await exitOf(context.organization.id)).status).toBe('DOWNLOAD_WINDOW');
  });

  it('una venta devuelta cuyo cargo a la entidad aún no ha nacido cuenta como algo pendiente: la baja espera a que nazca y no hay certificado de saldo cero', async () => {
    const context = await team();
    const sale = await createInitiative(db, context.organization.id, { status: 'CANCELLED', format: 'TICKETING', category: 'Taquilla', title: 'Concierto cancelado', ticketSubtype: 'EVENT', ticketPriceCents: 500, ticketMax: 20, ticketFeeMode: 'ADD', goalCents: 10_000, maintFeeCents: 0 });
    expect(await entityHasPendingMoney(db, context.organization.id)).toBe(false);
    // Sin la baja pedida no hay certificado, aunque no quede nada pendiente.
    expect(await zeroBalanceCertificateAvailable(db, context.organization.id)).toBe(false);
    await db.contribution.create({
      data: { organizationId: context.organization.id, initiativeId: sale.id, fiscalYear: 2026, type: 'TICKET', amountCents: 500, guaranteeContributionCents: 0, totalChargedCents: 555, paymentMethod: 'CARD', paycometOrder: uniqueId('ORD'), status: 'REFUNDED', refundCause: 'EVENT_CANCELLED', guestEmail: `${uniqueId('familia')}@pruebas.example` }
    });
    expect(await entityHasPendingMoney(db, context.organization.id)).toBe(true);
    await requestEntityExit(db, context.director, context.organization.id, { confirm: true }, fresh());
    // El cargo aún no se debe, así que la baja no pide la casilla; pero no se dice «no debe nada» ni se certifica hasta que nazca.
    expect(await loadExitBalance(db, context.organization.id)).toMatchObject({ debts: 0, openCases: 0, chargesPending: 1 });
    expect(await zeroBalanceCertificateAvailable(db, context.organization.id)).toBe(false);
    await runEntityLifecycle(db, new Date(), 50);
    expect(await exitOf(context.organization.id)).toMatchObject({ status: 'WINDING_DOWN', operationalAt: null });
  });

  it('suspendida solo por una deuda vencida, la baja también queda en baja operativa con su aviso; los 30 días esperan a que no quede ninguna suspensión', async () => {
    const context = await team();
    await db.organization.update({ where: { id: context.organization.id }, data: rulesData(OVERDUE_RULES) });
    await claimedDebt(context.organization.id, 2_500);
    const later = addDays(new Date(), 20);
    await suspendEntity(db, (await verifiedSuperadmin(db, later, 'organization.suspend')).actor, { organizationId: context.organization.id, reason: 'OVERDUE_DEBT', facts: FACTS }, later);
    await requestEntityExit(db, context.director, context.organization.id, await acknowledging(context.organization.id), fresh(later));
    await runEntityLifecycle(db, later, 50);
    const exit = await exitOf(context.organization.id);
    expect(exit.status).toBe('WINDING_DOWN');
    expect(exit.operationalAt?.getTime()).toBe(later.getTime());
    expect(count(await standingStages(context.organization.id), 'EXIT_OPERATIONAL')).toBe(3);
  });
});

describe('QA-PAY28b · una entidad ya cerrada (decisión 217)', () => {
  it('la base no deja nacer una deuda nueva y un contracargo de algo suyo solo se cierra como ganado o asumido por KORUM', async () => {
    const context = await team();
    const debt = await claimedDebt(context.organization.id, 3_000);
    await writeOff(debt.id);
    const { contribution } = await settledDonation(context.organization.id, 2_500);
    await db.organization.update({ where: { id: context.organization.id }, data: { archivedAt: new Date() } });
    // La misma deuda que ya existía, repetida con la entidad cerrada: el trigger la para antes que cualquier otra comprobación de la fila.
    await expect(
      raw(`INSERT INTO "EntityDebt" ("organizationId", "origin", "chargebackCaseId", "initiativeId", "originalCents", "dueAt") SELECT "organizationId", "origin", "chargebackCaseId", "initiativeId", "originalCents", "dueAt" FROM "EntityDebt" WHERE "id" = ${debt.id}`)
    ).rejects.toThrow(/KORUM_ENTITY_CLOSED/);

    await deliver('CHARGEBACK', contribution.paycometOrder!, 2_500);
    const opened = await db.chargebackCase.findUniqueOrThrow({ where: { contributionId: contribution.id } });
    const { actor } = await verifiedSuperadmin(db, new Date(), 'chargeback.resolve');
    const claim = resolveChargebackCase(db, actor, opened.id, { outcome: 'CLAIMED_FROM_ENTITY', reason: 'EVENT_NOT_HELD', explanation: 'La actividad no se hizo y la familia reclamó a su banco.' });
    await expect(claim).rejects.toBeInstanceOf(ChargebackDecisionError);
    await expect(claim).rejects.toMatchObject({ reason: 'OUTCOME_NOT_ALLOWED' });
    await resolveChargebackCase(db, actor, opened.id, { outcome: 'ASSUMED_BY_KORUM', korumReason: 'ENTITY_CLOSED', explanation: EXPLANATION });
    expect(await db.chargebackCase.findUniqueOrThrow({ where: { id: opened.id } })).toMatchObject({ status: 'RESOLVED', outcome: 'ASSUMED_BY_KORUM', korumReason: 'ENTITY_CLOSED' });
    expect(await db.entityDebt.count({ where: { organizationId: context.organization.id, settledAt: null } })).toBe(0);
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it('el contracargo de un pago de deuda que llega con la entidad ya cerrada lo pierde KORUM: la deuda no vuelve y no se avisa a nadie', async () => {
    const context = await team();
    const debt = await claimedDebt(context.organization.id, 3_000);
    await requestEntityExit(db, context.director, context.organization.id, await acknowledging(context.organization.id), fresh());
    const start = await startDebtPayment({ db, provider: mock, hmacSecret: SECRET }, context.director, context.organization.id, { payload: { method: 'CARD', debtId: null, amountCents: 3_000, shownDebtIds: [debt.id] }, locale: 'es', ip: '10.0.0.9' });
    if (start.status !== 'REDIRECT') throw new Error(`El pago no arrancó: ${start.status}`);
    const order = /pedido=(KE[0-9A-F]{16})/.exec(start.url)?.[1];
    if (!order) throw new Error(`Sin pedido en ${start.url}`);
    const notify = (kind: 'PAYMENT' | 'CHARGEBACK', at: Date) => {
      const { rawBody, contentType } = mock.buildNotification({ kind, order, amountCents: 3_000, response: 'OK', bankDateTime: formatBankDateTime(at) });
      return handlePaymentWebhook(db, mock, rawBody, contentType, at);
    };
    await notify('PAYMENT', new Date());
    expect((await db.entityDebt.findUniqueOrThrow({ where: { id: debt.id } })).settledAt).not.toBeNull();
    const t0 = new Date();
    await runEntityLifecycle(db, t0, 50);
    expect((await exitOf(context.organization.id)).status).toBe('DOWNLOAD_WINDOW');
    await runEntityLifecycle(db, addDays(t0, 31), 50);
    expect((await db.organization.findUniqueOrThrow({ where: { id: context.organization.id } })).archivedAt).not.toBeNull();

    const lossesBefore = (await getAccountBalance(db, 'CHARGEBACK_LOSSES', { organizationId: context.organization.id })).balanceCents;
    await notify('CHARGEBACK', new Date());
    const journal = await db.ledgerJournal.findFirstOrThrow({ where: { paycometReference: order, kind: 'ENTITY_DEBT_PAYMENT_CHARGEBACK' }, include: { entries: true } });
    expect(journal.description).toContain('lo pierde KORUM');
    expect(journal.entries.filter((entry) => entry.account === 'ORG_CLAIMS_RECEIVABLE' || entry.account === 'ORG_CHARGES_RECEIVABLE')).toHaveLength(0);
    expect((await getAccountBalance(db, 'CHARGEBACK_LOSSES', { organizationId: context.organization.id })).balanceCents - lossesBefore).toBe(3_000);
    expect(await db.entityDebt.findUniqueOrThrow({ where: { id: debt.id } })).toMatchObject({ outstandingCents: 0 });
    expect(await db.entityDebtMovement.count({ where: { debtId: debt.id, kind: 'PANEL_PAYMENT_REVERSED' } })).toBe(0);
    const payment = await db.entityDebtPayment.findUniqueOrThrow({ where: { paycometOrder: order } });
    expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `ENTITY_DEBT_PAYMENT_CHARGEBACK:${payment.id}` } })).toMatchObject({ detailJson: expect.objectContaining({ entityClosed: true }) });
    expect(await db.outboxMessage.count({ where: { organizationId: context.organization.id, templateKey: 'debt.paymentChargedBack' } })).toBe(0);
    // N87: la auditoría no dice que la deuda volviera (todo lo perdió KORUM) y la base tampoco deja que vuelva con la entidad cerrada.
    expect((await db.auditLog.findFirstOrThrow({ where: { action: 'entity_debt.payment_charged_back', targetId: String(payment.id) } })).metadataJson).toMatchObject({ reversedCents: 0, lostPaidCents: 3_000, entityClosed: true });
    await expect(
      db.entityDebtMovement.create({ data: { debtId: debt.id, organizationId: context.organization.id, kind: 'PANEL_PAYMENT_REVERSED', amountCents: 3_000, journalId: journal.id, debtPaymentId: payment.id } })
    ).rejects.toThrow(/KORUM_ENTITY_CLOSED/);
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });
});

describe('N75 · retirar la liquidación del Fondo con la entidad suspendida', () => {
  it('suspendida solo por una deuda vencida, o con el Fondo liberado por el Super-Admin, la entidad pide su liquidación y también la puede retirar', async () => {
    const debtOnly = await team();
    await db.organization.update({ where: { id: debtOnly.organization.id }, data: rulesData(OVERDUE_RULES) });
    await claimedDebt(debtOnly.organization.id, 2_500);
    const { later } = await toFund(debtOnly);
    await suspendEntity(db, (await verifiedSuperadmin(db, later, 'organization.suspend')).actor, { organizationId: debtOnly.organization.id, reason: 'OVERDUE_DEBT', facts: FACTS }, later);
    const requested = await requestFundPayout(db, SECRET, debtOnly.director, debtOnly.organization.id, { purpose: PURPOSE }, later);
    await cancelFundPayout(db, debtOnly.cosigner, debtOnly.organization.id, { payoutId: requested.payoutId }, later);
    expect(await db.activityFundPayout.findUniqueOrThrow({ where: { id: requested.payoutId } })).toMatchObject({ status: 'CANCELLED' });

    const released = await team();
    const fund = await toFund(released);
    await suspendEntity(db, (await verifiedSuperadmin(db, fund.later, 'organization.suspend')).actor, { organizationId: released.organization.id, reason: 'KYB_DOCUMENTS', facts: 'El certificado de titularidad no coincide con la cuenta.' }, fund.later);
    const suspension = await db.organizationSuspension.findFirstOrThrow({ where: { organizationId: released.organization.id, liftedAt: null } });
    await releaseSuspendedFund(db, (await verifiedSuperadmin(db, fund.later, 'organization.suspension_fund_release')).actor, { suspensionId: suspension.id }, fund.later);
    const pending = await requestFundPayout(db, SECRET, released.director, released.organization.id, { purpose: PURPOSE }, fund.later);
    await cancelFundPayout(db, released.director, released.organization.id, { payoutId: pending.payoutId }, fund.later);
    expect(await db.activityFundPayout.findUniqueOrThrow({ where: { id: pending.payoutId } })).toMatchObject({ status: 'CANCELLED' });
  });
});

describe('N83 · una campaña parada por una suspensión, en Liquidaciones', () => {
  it('dice por qué no se puede liquidar y no anuncia la entrega automática ni la ventana', async () => {
    const context = await team();
    const campaign = await reachedCampaign(context.organization.id);
    const before = (await loadCampaignPayouts(db, SECRET, context.director, context.organization.id)).ready.find((row) => row.id === campaign.id);
    expect(before?.autoDeliveryAt).not.toBeNull();
    const now = new Date();
    await suspendEntity(db, (await verifiedSuperadmin(db, now, 'organization.suspend')).actor, { organizationId: context.organization.id, initiativeId: campaign.id, reason: 'ETHICS_MISLEADING_MONEY', facts: 'La descripción de la campaña no coincide con el destino del dinero.' }, now);
    const row = (await loadCampaignPayouts(db, SECRET, context.director, context.organization.id)).ready.find((item) => item.id === campaign.id);
    expect(row?.blockers).toContain('PAYOUT_SUSPENDED');
    expect(row).toMatchObject({ autoDeliveryAt: null, window: null });
  });
});

describe('N64 · lo real de las entidades cerradas en el BI', () => {
  it('lo que KORUM cobró de una entidad ya cerrada suma a lo real y se dice aparte; la fila de una iniciativa cancelada con ingresos sale en el BI', async () => {
    const context = await team();
    const cancelled = await createInitiative(db, context.organization.id, { status: 'CANCELLED', format: 'BUDGET', goalCents: 20_000, title: 'Campaña cancelada con ingresos' });
    await postJournal(db, {
      idempotencyKey: uniqueId('test:closed-revenue'),
      kind: 'PAYIN_DONATION',
      description: 'Ingreso de KORUM de una entidad que luego se cierra',
      organizationId: context.organization.id,
      initiativeId: cancelled.id,
      lines: [
        { account: 'PSP_CLEARING', direction: 'DEBIT', amountCents: 1_210, organizationId: context.organization.id },
        { account: 'KORUM_REVENUE_BRACKET', direction: 'CREDIT', amountCents: 1_000, organizationId: context.organization.id, initiativeId: cancelled.id },
        { account: 'TAX_PAYABLE_VAT', direction: 'CREDIT', amountCents: 210, organizationId: context.organization.id }
      ]
    });
    const open = await loadBiSnapshot(db, { organizationId: context.organization.id });
    expect(open.initiatives.map((row) => row.id)).toContain(cancelled.id);
    expect(open.realClosed).toBeNull();

    const before = await loadBiSnapshot(db, {});
    await db.organization.update({ where: { id: context.organization.id }, data: { archivedAt: new Date() } });
    const after = await loadBiSnapshot(db, {});
    expect(after.real.netRevenueCents).toBe(before.real.netRevenueCents);
    expect((after.realClosed?.revenue.netRevenueCents ?? 0) - (before.realClosed?.revenue.netRevenueCents ?? 0)).toBe(1_000);
    expect((after.realClosed?.organizations ?? 0) - (before.realClosed?.organizations ?? 0)).toBe(1);
    // Con un filtro de entidad, solo las elegidas: las cerradas no se cuelan.
    expect((await loadBiSnapshot(db, { province: 'Barcelona' })).realClosed).toBeNull();
  });
});

describe('certificado de saldo cero: quién lo pide y de qué entidad', () => {
  it('solo quien firma por la entidad, y nunca de una entidad ya cerrada', async () => {
    const owner = await team();
    const other = await team();
    expect(await loadZeroBalanceOrganization(db, owner.director, owner.organization.id)).toMatchObject({ name: owner.organization.name });
    await expect(loadZeroBalanceOrganization(db, other.director, owner.organization.id)).rejects.toBeInstanceOf(TenantAccessError);
    expect(await db.auditLog.count({ where: { organizationId: owner.organization.id, action: 'tenant.access_denied' } })).toBeGreaterThan(0);
    await db.organization.update({ where: { id: other.organization.id }, data: { archivedAt: new Date() } });
    expect(await loadZeroBalanceOrganization(db, other.director, other.organization.id)).toBeNull();
  });
});

describe('las liquidaciones firmadas siguen su camino', () => {
  it('una liquidación del Fondo firmada por las dos personas con la baja pedida descuenta toda la deuda', async () => {
    const context = await team();
    await db.organization.update({ where: { id: context.organization.id }, data: rulesData(IN_TERM_RULES) });
    await claimedDebt(context.organization.id, 15_000);
    const { later } = await toFund(context);
    expect((await loadActivityFund(db, SECRET, context.director, context.organization.id, later)).debt).toEqual({ collectedCents: 10_000, netCents: FUND - 10_000 });
    await requestEntityExit(db, context.director, context.organization.id, await acknowledging(context.organization.id), fresh(later));
    const requested = await requestFundPayout(db, SECRET, context.director, context.organization.id, { purpose: PURPOSE }, later);
    const linkFor = async (userId: string) => openedPayload(await db.outboxMessage.findFirstOrThrow({ where: { templateKey: 'doubleCheck.pending', userId }, orderBy: { id: 'desc' } })) as { token: string; otp: string };
    expect(await completeSignature(db, SECRET, context.director, await linkFor(context.director.userId), later)).toMatchObject({ status: 'SIGNED' });
    expect(await completeSignature(db, SECRET, context.cosigner, await linkFor(context.cosigner.userId), later)).toMatchObject({ status: 'SIGNED', complete: true });
    expect(await db.activityFundPayout.findUniqueOrThrow({ where: { id: requested.payoutId } })).toMatchObject({ debtCollectedCents: 15_000 });
    // Se aprueba y se envía aquí: firmada y sin enviar, la recogería la tarea que reanuda los envíos del Fondo, que mira toda la base (también la de otras pruebas).
    expect(await settleSignedFundPayout(db, async () => mock, requested.payoutId, SECRET, later)).toEqual({ status: 'EXECUTED' });
    expect(await db.entityDebt.findMany({ where: { organizationId: context.organization.id }, select: { settledAt: true } })).toEqual([{ settledAt: expect.any(Date) }]);
  });
});

describe('N83 · la liquidación de una campaña que espera firmas se anula al devolverse o cancelarse la campaña', () => {
  it('la base la anula con su motivo, deja sin valor sus enlaces de firma y lo audita; no se anula de otra forma ni vuelve atrás', async () => {
    const context = await team();
    const campaign = await reachedCampaign(context.organization.id);
    const { payoutId } = await requestCampaignPayout(db, { secret: SECRET }, context.director, context.organization.id, { initiativeId: campaign.id, invoiceFileId: null, purposeConfirmed: true });
    const payoutTable = table('EscrowPayout');
    // Con la campaña aún conseguida, nadie la anula a mano.
    await expect(db.$executeRawUnsafe(`UPDATE ${payoutTable} SET "status" = 'CANCELLED', "cancelledAt" = now(), "cancelReason" = 'CAMPAIGN_REFUNDED' WHERE "id" = ${payoutId}`)).rejects.toThrow(/devuelta o cancelada/);
    expect(await db.doubleCheckChallenge.count({ where: { payoutId, consumedAt: null, revokedAt: null } })).toBeGreaterThan(0);

    await db.initiative.update({ where: { id: campaign.id }, data: { status: 'REFUNDING' } });
    const cancelled = await db.escrowPayout.findUniqueOrThrow({ where: { id: payoutId } });
    expect(cancelled).toMatchObject({ status: 'CANCELLED', cancelReason: 'CAMPAIGN_REFUNDED' });
    expect(cancelled.cancelledAt).not.toBeNull();
    expect(await db.doubleCheckChallenge.count({ where: { payoutId, consumedAt: null, revokedAt: null } })).toBe(0);
    expect(await db.auditLog.count({ where: { action: 'payout.cancelled', targetId: String(payoutId) } })).toBe(1);
    await expect(db.$executeRawUnsafe(`UPDATE ${payoutTable} SET "status" = 'PENDING_DOUBLE_CHECK' WHERE "id" = ${payoutId}`)).rejects.toThrow();
    // Reintentar su envío tampoco la mueve: está anulada, no aprobada.
    await expect(retryCampaignPayout(db, async () => mock, { secret: SECRET }, context.director, context.organization.id, { initiativeId: campaign.id })).rejects.toMatchObject({ reason: 'WRONG_STATUS' });
    // Ya anulada, no cuenta como una liquidación en marcha de la entidad.
    expect(await db.escrowPayout.count({ where: { organizationId: context.organization.id, status: 'PENDING_DOUBLE_CHECK' } })).toBe(0);
  });
});

describe('N89 · una baja que espera sin deuda ni contracargos abre su alerta a los 7 días', () => {
  it('no avisa mientras la explica una deuda ni con la entidad suspendida; sí con un cargo de devoluciones que no nace, y se cierra sola', async () => {
    const context = await team();
    const debt = await claimedDebt(context.organization.id, 2_000);
    await requestEntityExit(db, context.director, context.organization.id, await acknowledging(context.organization.id), fresh());
    const t0 = new Date();
    await runEntityLifecycle(db, t0, 50);
    const exit = await exitOf(context.organization.id);
    expect(exit.operationalAt).not.toBeNull();
    const alert = () => db.opsAlert.findUnique({ where: { dedupeKey: `EXIT_WAITING:${exit.id}` } });
    // Con la deuda, la espera es la regla y ya se ve en «Deudas»: sin alerta, aunque pasen semanas.
    await flagWaitingExits(db, addDays(t0, 20));
    expect(await alert()).toBeNull();

    // Una venta devuelta cuyo cargo aún no ha nacido, y KORUM deja de reclamar la deuda: queda a 0 € pero sigue esperando.
    const sale = await createInitiative(db, context.organization.id, { status: 'CANCELLED', format: 'TICKETING', category: 'Taquilla', title: 'Concierto cancelado', ticketSubtype: 'EVENT', ticketPriceCents: 500, ticketMax: 20, ticketFeeMode: 'ADD', goalCents: 10_000, maintFeeCents: 0 });
    await db.contribution.create({
      data: { organizationId: context.organization.id, initiativeId: sale.id, fiscalYear: 2026, type: 'TICKET', amountCents: 500, guaranteeContributionCents: 0, totalChargedCents: 555, paymentMethod: 'CARD', paycometOrder: uniqueId('ORD'), status: 'REFUNDED', refundCause: 'EVENT_CANCELLED', guestEmail: `${uniqueId('familia')}@pruebas.example` }
    });
    await writeOff(debt.id);
    const settled = (await db.entityDebt.findUniqueOrThrow({ where: { id: debt.id } })).settledAt!;
    // Desde que quedó a 0, menos de 7 días: aún no.
    await flagWaitingExits(db, addDays(settled, 6));
    expect(await alert()).toBeNull();
    const later = addDays(settled, 8);
    const result = await runEntityLifecycle(db, later, 50);
    expect(result.exitWaiting).toBeGreaterThanOrEqual(1);
    expect(await exitOf(context.organization.id)).toMatchObject({ status: 'WINDING_DOWN' });
    const opened = await alert();
    expect(opened).toMatchObject({ status: 'OPEN', severity: 'WARNING', type: 'EXIT_WAITING', organizationId: context.organization.id, targetType: 'OrganizationExit', targetId: String(exit.id) });
    expect(opened?.detailJson).toMatchObject({ exitId: exit.id, status: 'WINDING_DOWN', chargesPending: 1, paymentsInFlight: 0, waitingSince: settled.toISOString() });

    // Suspendida entera, la baja pedida por la entidad espera a que KORUM la levante: eso lo decide el Super-Admin y la alerta se cierra sola.
    await suspendEntity(db, (await verifiedSuperadmin(db, later, 'organization.suspend')).actor, { organizationId: context.organization.id, reason: 'SERIOUS_BREACH', facts: 'Incumplimientos graves de las condiciones comprobados por KORUM.' }, later);
    await flagWaitingExits(db, later);
    expect(await alert()).toMatchObject({ status: 'RESOLVED' });
  });
});

describe('N90 · pasados los 30 días, la limpieza y el cierre esperan juntos', () => {
  const ideasFor = async (organizationId: string, howMany: number) => {
    await db.idea.createMany({
      data: Array.from({ length: howMany }, (_, index) => ({ organizationId, alias: uniqueId('FAM'), authorCanonicalEmail: `familia${index}@pruebas.example`, title: 'Más bancos en el patio', category: 'Patio', description: 'Texto de la familia', expiresAt: addDays(new Date(), 30) }))
    });
    const first = await db.idea.findFirstOrThrow({ where: { organizationId }, orderBy: { id: 'asc' } });
    await db.ideaSignatureAudit.create({ data: { ideaId: first.id, canonicalEmail: 'firma@pruebas.example', reason: 'ideas.audit.firstAccount' } });
  };
  const untouched = (organizationId: string) => db.idea.count({ where: { organizationId, NOT: { authorCanonicalEmail: { startsWith: 'anonimizado:' } } } });

  it('con una deuda nacida en los 30 días o con dinero que vuelve a entrar no se limpia nada; a 0, se limpia por lotes y se cierra en la misma pasada', async () => {
    const context = await team();
    const organizationId = context.organization.id;
    await requestEntityExit(db, context.director, organizationId, { confirm: true }, fresh());
    const t0 = new Date();
    await runEntityLifecycle(db, t0, 50);
    expect((await exitOf(organizationId)).status).toBe('DOWNLOAD_WINDOW');
    // Más ideas que un lote (200): la limpieza necesita varias transacciones.
    await ideasFor(organizationId, 230);

    // Nace una deuda en los 30 días: pasados, ni se limpia ni se cierra.
    const late = await claimedDebt(organizationId, 1_500);
    const after = addDays(t0, 31);
    await runEntityLifecycle(db, after, 50);
    expect(await untouched(organizationId)).toBe(230);
    expect(await exitOf(organizationId)).toMatchObject({ status: 'DOWNLOAD_WINDOW', closedAt: null });

    // Saldada la deuda, un cobro tardío que hay que devolver: tampoco, y el Super-Admin lo ve en su alerta crítica.
    await writeOff(late.id);
    const { initiative } = await settledDonation(organizationId, 1_000);
    const leftover = await db.contribution.create({
      data: { organizationId, initiativeId: initiative.id, fiscalYear: 2026, type: 'DONATION', amountCents: 700, guaranteeContributionCents: 0, totalChargedCents: 700, paymentMethod: 'CARD', paycometOrder: uniqueId('ORD'), status: 'REFUND_PENDING', guestEmail: `${uniqueId('familia')}@pruebas.example` }
    });
    await db.initiative.update({ where: { id: initiative.id }, data: { status: 'CLOSED' } });
    await runEntityLifecycle(db, after, 50);
    expect(await untouched(organizationId)).toBe(230);
    expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `ENTITY_EXIT_MONEY:${(await exitOf(organizationId)).id}` } })).toMatchObject({ status: 'OPEN', severity: 'CRITICAL' });

    // Ya sin nada: se limpia todo y se cierra en la misma pasada.
    await db.contribution.update({ where: { id: leftover.id }, data: { status: 'REFUNDED' } });
    await runEntityLifecycle(db, after, 50);
    expect(await untouched(organizationId)).toBe(0);
    expect((await db.ideaSignatureAudit.findFirstOrThrow({ where: { idea: { organizationId } } })).canonicalEmail).toMatch(/^anonimizado:firma:/);
    expect(await exitOf(organizationId)).toMatchObject({ status: 'CLOSED' });
    expect((await db.organization.findUniqueOrThrow({ where: { id: organizationId } })).archivedAt?.getTime()).toBe(after.getTime());
  });
});
