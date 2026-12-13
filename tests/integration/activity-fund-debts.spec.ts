import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { addCalendarDays, DEFAULT_DEBT_RULES, debtDueAt, type DebtRules } from '@/core/finance/entity-debt-rules';
import { getAccountBalance, getTrialBalance } from '@/core/finance/ledger.service';
import { reserveInitiativeQuotas } from '@/core/finance/quota-reservation';
import { checkBreachDebts } from '@/core/jobs/handlers/breach-debt-checks';
import { checkChargebackCases } from '@/core/jobs/handlers/chargeback-checks';
import { checkEntityCharges } from '@/core/jobs/handlers/entity-charge-checks';
import { massRefundHandler } from '@/core/jobs/handlers/mass-refund';
import { checkSponsorMoney } from '@/core/jobs/handlers/sponsor-money-checks';
import type { JobDeps } from '@/core/jobs/job-types';
import { AUTO_DELIVERY_DAY } from '@/core/payouts/auto-delivery-rules';
import { ActivityFundError } from '@/core/sponsors/activity-fund-rules';
import { madridIsoDate } from '@/core/studio/studio-draft';
import { completeSignature } from '@/core/security/double-check.service';
import { computeSignatureHash, payoutDigestFor } from '@/core/security/signature-hash';
import { reserveTickets } from '@/core/ticketing/ticket-reservation.service';
import type { MemberRole } from '@/generated/prisma/enums';
import type { KorumPrismaClient } from '@/lib/prisma';
import { suspendedOnlyForDebt } from '@/repositories/entity-standing';
import { TenantAccessError, type SessionActor } from '@/repositories/tenant-guard';
import { resolveChargebackCase } from '@/services/admin/chargeback-cases.service';
import { imposeBreachDebt } from '@/services/admin/entity-breach-debts.service';
import { adjustEntityDebt } from '@/services/admin/entity-debts-admin.service';
import { announceClosure, StandingRejectedError, suspendEntity } from '@/services/admin/entity-standing.service';
import { saveOrganizationDebtRules } from '@/services/admin/org-debt-rules.service';
import { saveOrganizationRefundFee } from '@/services/admin/org-gateway-rates.service';
import { startSponsorship } from '@/services/checkout/sponsorship.service';
import { setDebtFullDeduction } from '@/services/debts/debt-full-deduction';
import { loadGlobalDebtRules } from '@/services/debts/entity-debts';
import { runEntityLifecycle } from '@/services/entity/entity-lifecycle';
import { loadActivityFund } from '@/services/panel/activity-fund-data';
import { loadCampaignPayouts } from '@/services/panel/campaign-payouts-data';
import { approveFundPayout, retryFundPayout, settleSignedFundPayout, resumeFundPayouts } from '@/services/payments/activity-fund-payout.service';
import { retryCampaignPayout } from '@/services/payments/campaign-payout-settlement';
import { payoutFiguresWithCharge } from '@/services/payments/entity-charge';
import { MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { handlePaymentWebhook } from '@/services/payments/paycomet-webhook.service';
import { approvePayout, executeApprovedPayout } from '@/services/payments/split-transfer.service';
import { deliverFundAutomatically } from '@/services/sponsors/activity-fund-auto-delivery';
import { requestFundPayout } from '@/services/sponsors/activity-fund.service';
import { expireCreditPools, sweepSponsorMoney } from '@/services/sponsors/sponsor-sweeps';
import { cancelEvent } from '@/services/ticketing/event-schedule.service';
import { cifSequence, ensureCompanyAddress, INVOICING, QR_SECRET, restoreSettings, setIssuer, snapshotSettings, stubInvoicingEnv, type SettingsSnapshot } from './invoice-support';
import { acceptedTermsFor } from './payment-terms';
import { closeReachedNow, createInitiative, createOrganization, createTestClient, createUser, TEST_HMAC_SECRET, TEST_KEYRING, testJobDeps, uniqueId, verifiedSuperadmin, openedPayload } from './test-database';
import { createPayout } from './payout-fixtures';

/**
 * QA-PAY27b · Sprint 5.20c2b contra PostgreSQL real (N57, N68, N56; decisiones 191 en el Fondo, 207, 208 y 209):
 *
 * - Una liquidación del Fondo de actividades descuenta primero lo que la entidad debe a KORUM (cargos y reclamaciones, en sus dos cuentas), con los umbrales y
 *   «Descontad toda la deuda» de una de campaña, y solo envía el resto. Si la deuda se lo lleva todo, la plataforma la cierra sin firmas ni envío, aunque la
 *   entidad no tenga los documentos verificados; también desde la tarea diaria, y en la entrega automática del día 85.
 * - Si la deuda que descontaría cambia entre pedirla y aprobarla, no se aprueba: se anula (`DEBT_CHANGED`) y la entidad la pide de nuevo.
 * - Suspendida solo por una deuda vencida (decisión 207), la entidad pide y firma sus liquidaciones (del Fondo y de campaña): cada una descuenta toda la deuda que
 *   cabe y, si la salda, la suspensión se levanta en ese acto y le llega el resto; la plataforma no devuelve sola esas campañas el día 78, salvo con un cierre
 *   anunciado.
 * - Umbrales propios de una entidad (decisión 209) y coste por devolución propio (N56): suelo, motivo, aviso solo al endurecer y aviso de tarifa.
 * - Una liquidación del Fondo y una de campaña de la misma entidad a la vez nunca descuentan dos veces la misma deuda ni se bloquean entre sí.
 */

const secrets = { accountCode: 'KORUMOCK', terminal: '1', password: 'contraseña-de-integración-fondo-y-deudas' };
const SECRET = TEST_HMAC_SECRET;
const DAY = 86_400_000;
const ADDRESS = { fiscalAddress: 'Carrer del Mar, 9', postalCode: '08003', city: 'Barcelona' };
const PURPOSE = 'Material para las colonias de primavera y la fiesta de fin de curso';
const EXPLANATION = 'Revisado el riesgo: deudas anteriores pagadas tarde y contracargos por encima de lo normal.';
const FACTS = 'La entidad no ha pagado su deuda vencida con KORUM dentro del plazo.';
const FUND = 25_000;
/** Umbrales propios con los que una deuda de hoy está vencida el día 40 o el 61 sin llegar aún al cobro entero. */
const OVERDUE_RULES: DebtRules = { termDays: 15, fullCollectionDays: 120, smallCents: 10_000, inTermBps: 2_500, overdueBps: 5_000 };
const nextCif = cifSequence(5_900_000);
const startedAt = new Date();
let db: KorumPrismaClient;
let mock: MockPaycometProvider;
let jobDeps: JobDeps;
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
  jobDeps = { ...testJobDeps(), paymentProvider: async () => mock, invoicingProvider: () => { throw new Error('sin facturación'); }, refundOriginalIp: async () => '10.0.0.1' };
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

// Rango propio (172.110.x.x): el límite de intentos del checkout agrupa por subred /24 y la base se comparte con otras pruebas.
const freshIp = () => {
  ipSequence += 1;
  return `172.${110 + (Math.floor(ipSequence / 250) % 5)}.${ipSequence % 250}.9`;
};
const actorFor = (userId: string, organizationId: string, role: MemberRole): Extract<SessionActor, { kind: 'user' }> => ({ kind: 'user', userId, isSuperadmin: false, memberships: [{ organizationId, role }], secondFactor: true });
const ctx = (now: Date) => ({ db, now, batchSize: 50, deps: jobDeps });
const provider = async () => mock;

/** Entidad con email general, domicilio fiscal, sus dos firmantes y unos Gastos de gestión digital de 0,30 € + 5 % por entrada. */
async function team(overrides: { kybStatus?: 'VERIFIED' | 'SUBMITTED' } = {}) {
  const organization = await createOrganization(db, {
    customRules: true,
    paycometSplitId: uniqueId('split'),
    kybStatus: overrides.kybStatus ?? 'VERIFIED',
    sponsorRenewalRule: 'SOONEST',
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
type Team = Awaited<ReturnType<typeof team>>;

const deliver = (kind: 'PAYMENT' | 'CHARGEBACK', order: string, amountCents: number) => {
  const { rawBody, contentType } = mock.buildNotification({ kind, order, amountCents });
  return handlePaymentWebhook(db, mock, rawBody, contentType, new Date(), { qrSecret: QR_SECRET, invoicing: INVOICING, documentsSecret: SECRET });
};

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
  expect((await getAccountBalance(db, 'ORG_ACTIVITY_FUND', { organizationId: context.organization.id, sponsorId: contribution.sponsorId! })).balanceCents).toBe(FUND);
  return { contribution, sponsorId: contribution.sponsorId!, later };
}

/**
 * Una deuda reclamada tras un contracargo (Sprint 5.19b): una donación de `amountCents` a una campaña ya liquidada a la entidad, que el banco devuelve; el
 * Super-Admin la reclama a la entidad en `at` (si no, en cuanto se abre el caso), y la deuda nace ese día con su plazo.
 */
async function claimDebt(organizationId: string, amountCents: number, at?: Date) {
  const initiative = await createInitiative(db, organizationId, { status: 'FUNDRAISING', goalCents: 1_000_000, title: 'Excursión a la granja escuela' });
  const contribution = await db.contribution.create({
    data: { organizationId, initiativeId: initiative.id, fiscalYear: 2026, type: 'DONATION', amountCents, guaranteeContributionCents: 0, totalChargedCents: amountCents, paymentMethod: 'BIZUM', paycometOrder: uniqueId('ORD'), status: 'PENDING', guestEmail: `${uniqueId('donante')}@pruebas.example` }
  });
  expect(await deliver('PAYMENT', contribution.paycometOrder!, amountCents)).toMatchObject({ status: 200, outcome: 'PROCESSED' });
  await createPayout(db, { purposeConfirmedAt: new Date(), organizationId, initiativeId: initiative.id, destinationType: 'ORGANIZATION', beneficiaryName: 'AMPA', netPaidCents: amountCents, korumFeeSettledCents: 0, status: 'EXECUTED' });
  await deliver('CHARGEBACK', contribution.paycometOrder!, amountCents);
  const opened = await db.chargebackCase.findUniqueOrThrow({ where: { contributionId: contribution.id } });
  // Nunca antes de que se abra el caso: la base no deja cerrarlo antes de abrirlo.
  const when = at ?? new Date();
  const { actor } = await verifiedSuperadmin(db, when, 'chargeback.resolve');
  expect(await resolveChargebackCase(db, actor, opened.id, { outcome: 'CLAIMED_FROM_ENTITY', reason: 'EVENT_NOT_HELD', explanation: 'La actividad no se hizo y la familia reclamó a su banco.' }, when)).toMatchObject({ claimedCents: amountCents });
  // Ya liquidada: cerrada, para que el dinero de un comercio no se recoloque en ella.
  await db.initiative.update({ where: { id: initiative.id }, data: { status: 'CLOSED' } });
  return db.entityDebt.findFirstOrThrow({ where: { chargebackCaseId: opened.id } });
}

/** Una deuda por las devoluciones que provocó (Sprint 5.20b2): la entidad cancela un evento con 10 entradas vendidas y todo se devuelve. */
async function chargeDebt(context: Team) {
  const organizationId = context.organization.id;
  const initiative = await createInitiative(db, organizationId, { status: 'FUNDRAISING', format: 'TICKETING', category: 'Taquilla', title: 'Concierto cancelado', ticketSubtype: 'EVENT', ticketPriceCents: 500, ticketMax: 20, ticketFeeMode: 'ADD', goalCents: 10_000, maintFeeCents: 0 });
  await reserveInitiativeQuotas(db, initiative.id);
  for (let index = 0; index < 10; index += 1) {
    const reservation = await reserveTickets(db, { initiativeId: initiative.id, quantity: 1, buyer: { guestEmail: `${uniqueId('familia')}@pruebas.example` }, paymentMethod: 'BIZUM' });
    expect(await deliver('PAYMENT', reservation.paycometOrder, reservation.totalChargedCents)).toMatchObject({ status: 200, outcome: 'PROCESSED' });
  }
  expect(await cancelEvent(db, context.director, organizationId, { initiativeId: initiative.id })).toMatchObject({ status: 'REFUNDING' });
  for (let round = 0; round < 40; round += 1) {
    await massRefundHandler(ctx(new Date()));
    const charge = await db.entityRefundCharge.findUnique({ where: { initiativeId: initiative.id } });
    const debt = charge ? await db.entityDebt.findUnique({ where: { entityRefundChargeId: charge.id } }) : null;
    if (debt) return debt;
  }
  throw new Error(`MASS_REFUND no terminó con la iniciativa ${initiative.id}`);
}

async function linkFor(userId: string) {
  const message = await db.outboxMessage.findFirstOrThrow({ where: { templateKey: 'doubleCheck.pending', userId }, orderBy: { id: 'desc' } });
  return openedPayload(message) as { token: string; otp: string };
}

/** Pide la liquidación del Fondo y la firman las dos personas con su enlace y su código. */
async function signedFundPayout(context: Team, at: Date) {
  const requested = await requestFundPayout(db, SECRET, context.director, context.organization.id, { purpose: PURPOSE }, at);
  expect(requested).toMatchObject({ closedByDebt: false });
  expect(await completeSignature(db, SECRET, context.director, await linkFor(context.director.userId), at)).toMatchObject({ status: 'SIGNED', complete: false });
  expect(await completeSignature(db, SECRET, context.cosigner, await linkFor(context.cosigner.userId), at)).toMatchObject({ status: 'SIGNED', complete: true });
  return requested;
}

/** Los apuntes de un asiento, sumados por «sentido:cuenta». */
async function linesOf(idempotencyKey: string) {
  const journal = await db.ledgerJournal.findUniqueOrThrow({ where: { idempotencyKey }, include: { entries: true } });
  const sums: Record<string, number> = {};
  for (const entry of journal.entries) sums[`${entry.direction}:${entry.account}`] = (sums[`${entry.direction}:${entry.account}`] ?? 0) + entry.amountCents;
  return sums;
}
const splitCallsFor = (order: string | null) => mock.calls.filter((call) => call.operation === 'split' && call.order === order);
const outbox = (organizationId: string, templateKey: string) => db.outboxMessage.findMany({ where: { organizationId, templateKey }, orderBy: { id: 'asc' } });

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

/** Liquidación de campaña firmada por las dos personas con las cifras de `at`, como la pide y la firma el panel. */
async function signedCampaignPayout(organizationId: string, initiativeId: number, at: Date) {
  const initiative = await db.initiative.findUniqueOrThrow({ where: { id: initiativeId } });
  const { figures } = await payoutFiguresWithCharge(db, initiative, at);
  const payout = await db.escrowPayout.create({
    data: { purposeConfirmedAt: at, organizationId, initiativeId, destinationType: 'ORGANIZATION', beneficiaryName: 'Entidad', netPaidCents: figures.netPaidCents, korumFeeSettledCents: figures.korumFeeSettledCents, debtCollectedCents: figures.debt.collectedCents }
  });
  const { paycometSplitId } = await db.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { paycometSplitId: true } });
  const digest = payoutDigestFor(SECRET, { ...payout, providerInvoiceFile: null }, paycometSplitId);
  for (const membership of await db.organizationMember.findMany({ where: { organizationId, role: { in: ['DIRECTOR', 'COSIGNER'] } } })) {
    const role = membership.role as 'DIRECTOR' | 'COSIGNER';
    const signedAt = new Date();
    const otpVerifiedAt = new Date();
    const signatureHash = computeSignatureHash(SECRET, { organizationId, targetType: 'ESCROW_PAYOUT', targetId: payout.id, targetDigest: digest, signerUserId: membership.userId, signerRole: role, membershipId: membership.id, signedAt, otpVerifiedAt });
    await db.doubleCheckSignature.create({ data: { organizationId, targetType: 'ESCROW_PAYOUT', payoutId: payout.id, signerUserId: membership.userId, signerRole: role, signatureHash, targetDigest: digest, membershipId: membership.id, signedAt, otpVerifiedAt } });
  }
  return { payout, figures };
}

describe('QA-PAY27b · el Fondo de actividades paga primero lo que la entidad debe', () => {
  it('una liquidación firmada descuenta las dos clases de deuda en sus cuentas, en el mismo asiento, y envía a la entidad solo el resto', async () => {
    const context = await team();
    const organizationId = context.organization.id;
    const { contribution, sponsorId, later } = await toFund(context);
    const charge = await chargeDebt(context);
    const claim = await claimDebt(organizationId, 2_500, later);
    const debtCents = charge.outstandingCents + claim.outstandingCents;
    // Lo que se debe no pasa de 100 €: se descuenta entero.
    expect(debtCents).toBeLessThan(DEFAULT_DEBT_RULES.smallCents);

    const view = await loadActivityFund(db, SECRET, context.director, organizationId, later);
    expect(view).toMatchObject({ availableCents: FUND, payable: true, debt: { collectedCents: debtCents, netCents: FUND - debtCents } });

    const requested = await signedFundPayout(context, later);
    expect(requested).toMatchObject({ amountCents: FUND, debtCollectedCents: debtCents });
    const pending = await loadActivityFund(db, SECRET, context.cosigner, organizationId, later);
    expect(pending.pending).toMatchObject({ signed: 2, amountCents: FUND, debtCollectedCents: debtCents, netCents: FUND - debtCents });

    expect(await settleSignedFundPayout(db, provider, requested.payoutId, SECRET, later)).toEqual({ status: 'EXECUTED' });
    expect(await linesOf(`fund:payout-approval:${requested.payoutId}`)).toEqual({
      'DEBIT:ORG_ACTIVITY_FUND': FUND,
      'CREDIT:ORG_PAYABLE': FUND - debtCents,
      'CREDIT:ORG_CHARGES_RECEIVABLE': charge.outstandingCents,
      'CREDIT:ORG_CLAIMS_RECEIVABLE': claim.outstandingCents
    });
    // PAYCOMET solo envía a la entidad lo que no va a la deuda, desde el cobro original del comercio.
    expect(splitCallsFor(contribution.paycometOrder).map((call) => call.amountCents)).toEqual([FUND - debtCents]);
    expect(await db.activityFundSplit.findFirstOrThrow({ where: { payoutId: requested.payoutId } })).toMatchObject({ amountCents: FUND, debtCents, status: 'DONE' });
    expect((await getAccountBalance(db, 'ORG_PAYABLE', { organizationId })).balanceCents).toBe(0);
    expect((await getAccountBalance(db, 'ORG_ACTIVITY_FUND', { organizationId, sponsorId })).balanceCents).toBe(0);

    // Cada deuda baja con un movimiento de esta liquidación del Fondo, del mismo asiento, y queda saldada.
    const movements = await db.entityDebtMovement.findMany({ where: { fundPayoutId: requested.payoutId }, orderBy: { debtId: 'asc' } });
    expect(movements.map((movement) => [movement.debtId, movement.kind, movement.amountCents])).toEqual(
      [[charge.id, 'PAYOUT_COLLECTION', charge.outstandingCents], [claim.id, 'PAYOUT_COLLECTION', claim.outstandingCents]].sort((a, b) => Number(a[0]) - Number(b[0]))
    );
    expect(await db.entityDebt.count({ where: { id: { in: [charge.id, claim.id] }, settledAt: null } })).toBe(0);
    expect((await outbox(organizationId, 'debt.fundCollected')).map((message) => message.payloadJson)).toContainEqual(expect.objectContaining({ fundPayoutId: requested.payoutId, collectedCents: debtCents, netPaidCents: FUND - debtCents }));
    expect((await outbox(organizationId, 'activityFund.paid')).map((message) => message.payloadJson)).toContainEqual(expect.objectContaining({ payoutId: requested.payoutId, amountCents: FUND - debtCents }));
    const history = (await loadActivityFund(db, SECRET, context.director, organizationId, later)).history[0];
    expect(history).toMatchObject({ id: requested.payoutId, status: 'EXECUTED', debtCollectedCents: debtCents, netCents: FUND - debtCents, doneCents: FUND - debtCents, closedByDebt: false });

    // Las conciliaciones diarias cuadran: lo que se debe, lo reclamado tras un contracargo y el dinero de los comercios.
    await checkEntityCharges(db, new Date());
    await checkChargebackCases(db, new Date());
    await checkSponsorMoney(db, new Date());
    for (const dedupeKey of [`RECONCILIATION_MISMATCH:ENTITY_CHARGES:${organizationId}`, `RECONCILIATION_MISMATCH:CHARGEBACKS:${organizationId}`, `RECONCILIATION_MISMATCH:SPONSOR:${sponsorId}`]) {
      expect(await db.opsAlert.findFirst({ where: { dedupeKey, status: 'OPEN' } })).toBeNull();
    }
    expect((await getAccountBalance(db, 'ORG_CHARGES_RECEIVABLE', { organizationId })).balanceCents).toBe(0);
    expect((await getAccountBalance(db, 'ORG_CLAIMS_RECEIVABLE', { organizationId })).balanceCents).toBe(0);
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it('una deuda por incumplimiento (Sprint 5.20c3) se descuenta también del Fondo, desde su propia cuenta y en el mismo asiento que una reclamación', async () => {
    const context = await team();
    const organizationId = context.organization.id;
    const { later } = await toFund(context);
    const claim = await claimDebt(organizationId, 2_500, later);
    const closed = await createInitiative(db, organizationId, { status: 'CLOSED', format: 'BUDGET', goalCents: 100_000, raisedCents: 100_000, title: 'Fiesta de invierno' });
    const { actor: admin } = await verifiedSuperadmin(db, later, 'debt.breach');
    const penalty = await imposeBreachDebt(db, admin, organizationId, { initiativeId: closed.id, reason: 'OTHER_BREACH', amountCents: 3_000, explanation: 'La fiesta no se hizo y la entidad no avisó a nadie: KORUM atendió las reclamaciones.', knownDebts: 0 }, later);
    const debtCents = claim.outstandingCents + 3_000;
    expect(debtCents).toBeLessThan(DEFAULT_DEBT_RULES.smallCents);

    const requested = await signedFundPayout(context, later);
    expect(requested).toMatchObject({ amountCents: FUND, debtCollectedCents: debtCents });
    expect(await settleSignedFundPayout(db, provider, requested.payoutId, SECRET, later)).toEqual({ status: 'EXECUTED' });
    expect(await linesOf(`fund:payout-approval:${requested.payoutId}`)).toEqual({
      'DEBIT:ORG_ACTIVITY_FUND': FUND,
      'CREDIT:ORG_PAYABLE': FUND - debtCents,
      'CREDIT:ORG_CLAIMS_RECEIVABLE': claim.outstandingCents,
      'CREDIT:ORG_BREACH_RECEIVABLE': 3_000
    });
    expect(await db.entityDebt.count({ where: { id: { in: [claim.id, penalty.debtId] }, settledAt: null } })).toBe(0);
    await checkBreachDebts(db, new Date());
    await checkChargebackCases(db, new Date());
    for (const dedupeKey of [`RECONCILIATION_MISMATCH:BREACH_DEBTS:${organizationId}`, `RECONCILIATION_MISMATCH:CHARGEBACKS:${organizationId}`]) {
      expect(await db.opsAlert.findFirst({ where: { dedupeKey, status: 'OPEN' } })).toBeNull();
    }
    expect((await getAccountBalance(db, 'ORG_BREACH_RECEIVABLE', { organizationId })).balanceCents).toBe(0);
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it('si la deuda se lo lleva todo, la plataforma la cierra sin firmas ni envío, aunque la entidad no tenga los documentos verificados', async () => {
    const context = await team({ kybStatus: 'SUBMITTED' });
    const organizationId = context.organization.id;
    const { contribution, later } = await toFund(context);
    const claim = await claimDebt(organizationId, 30_000, later);
    // En plazo, una deuda de 300 € se descuenta por etapas: lo mayor entre 100 € y el 25 %.
    expect((await loadActivityFund(db, SECRET, context.director, organizationId, later)).debt).toEqual({ collectedCents: DEFAULT_DEBT_RULES.smallCents, netCents: FUND - DEFAULT_DEBT_RULES.smallCents });
    expect(await setDebtFullDeduction(db, context.director, organizationId, { on: true }, later)).toEqual({ status: 'SAVED', on: true });
    const view = await loadActivityFund(db, SECRET, context.director, organizationId, later);
    expect(view).toMatchObject({ payable: false, debt: { collectedCents: FUND, netCents: 0 } });

    const requested = await requestFundPayout(db, SECRET, context.director, organizationId, { purpose: PURPOSE }, later);
    expect(requested).toEqual({ payoutId: requested.payoutId, amountCents: FUND, debtCollectedCents: FUND, closedByDebt: true, receipt: null });
    const payout = await db.activityFundPayout.findUniqueOrThrow({ where: { id: requested.payoutId }, include: { splits: true } });
    expect(payout).toMatchObject({ status: 'EXECUTED', debtCollectedCents: FUND, purpose: PURPOSE, autoDeliveredAt: null });
    expect(payout.closedByDebtAt).not.toBeNull();
    expect(payout.splits.map((split) => [split.amountCents, split.debtCents, split.status])).toEqual([[FUND, FUND, 'DONE']]);
    expect(await linesOf(`fund:payout-approval:${requested.payoutId}`)).toEqual({ 'DEBIT:ORG_ACTIVITY_FUND': FUND, 'CREDIT:ORG_CLAIMS_RECEIVABLE': FUND });
    // Nada que firmar ni que enviar.
    expect(await db.doubleCheckChallenge.count({ where: { fundPayoutId: requested.payoutId } })).toBe(0);
    expect(splitCallsFor(contribution.paycometOrder)).toHaveLength(0);
    expect(await outbox(organizationId, 'activityFund.paid')).toHaveLength(0);
    expect(await db.auditLog.findFirstOrThrow({ where: { action: 'activity_fund.closed_by_debt', targetId: String(requested.payoutId) } })).toMatchObject({ actorType: 'SYSTEM', metadataJson: expect.objectContaining({ amountCents: FUND, debtCollectedCents: FUND, automatic: false }) });
    // Lo que queda de la deuda sigue, y «Descontad toda la deuda» también, hasta saldarla.
    expect(await db.entityDebt.findUniqueOrThrow({ where: { id: claim.id } })).toMatchObject({ outstandingCents: 30_000 - FUND, settledAt: null });
    expect((await db.organization.findUniqueOrThrow({ where: { id: organizationId } })).debtFullDeductionAt).not.toBeNull();
    const after = await loadActivityFund(db, SECRET, context.director, organizationId, later);
    expect(after).toMatchObject({ availableCents: 0, debt: null, pending: null });
    expect(after.history[0]).toMatchObject({ id: requested.payoutId, status: 'EXECUTED', closedByDebt: true, netCents: 0, doneCents: 0 });
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it('si la deuda que descontaría cambia antes de aprobarla, se anula (DEBT_CHANGED), también la pedida sin deuda, y se pide de nuevo con lo que haya', async () => {
    const context = await team();
    const organizationId = context.organization.id;
    const { later } = await toFund(context);

    // Pedida y firmada sin deudas (como una de antes del sprint); después nace una: ya no se aprueba tal cual.
    const before = await signedFundPayout(context, later);
    expect(before.debtCollectedCents).toBe(0);
    const first = await claimDebt(organizationId, 2_500, later);
    expect(await settleSignedFundPayout(db, provider, before.payoutId, SECRET, later)).toEqual({ status: 'NOT_APPROVED', reason: 'DEBT_CHANGED' });
    expect(await db.activityFundPayout.findUniqueOrThrow({ where: { id: before.payoutId } })).toMatchObject({ status: 'CANCELLED', cancelReason: 'DEBT_CHANGED' });
    expect(await db.ledgerJournal.count({ where: { idempotencyKey: `fund:payout-approval:${before.payoutId}` } })).toBe(0);
    expect(await db.auditLog.findFirstOrThrow({ where: { action: 'activity_fund.payout_cancelled', targetId: String(before.payoutId) } })).toMatchObject({ metadataJson: { reason: 'DEBT_CHANGED' } });
    expect((await loadActivityFund(db, SECRET, context.director, organizationId, later)).history[0]).toMatchObject({ id: before.payoutId, status: 'CANCELLED', cancelReason: 'DEBT_CHANGED' });

    // Pedida con esa deuda; nace otra antes de aprobarla.
    const withDebt = await signedFundPayout(context, later);
    expect(withDebt.debtCollectedCents).toBe(2_500);
    const second = await claimDebt(organizationId, 1_000, later);
    expect(await settleSignedFundPayout(db, provider, withDebt.payoutId, SECRET, later)).toEqual({ status: 'NOT_APPROVED', reason: 'DEBT_CHANGED' });
    expect(await db.entityDebt.findUniqueOrThrow({ where: { id: first.id } })).toMatchObject({ outstandingCents: 2_500, settledAt: null });

    // La tercera, con lo que hay hoy, sale.
    const last = await signedFundPayout(context, later);
    expect(last.debtCollectedCents).toBe(3_500);
    expect(await settleSignedFundPayout(db, provider, last.payoutId, SECRET, later)).toEqual({ status: 'EXECUTED' });
    expect(await db.entityDebt.count({ where: { id: { in: [first.id, second.id] }, settledAt: null } })).toBe(0);
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it('la tarea diaria cierra la que la deuda se lleva entera y no se llegó a cerrar; si la deuda ya no se la lleva entera, la anula', async () => {
    // Dos liquidaciones que nacieron cerradas por la deuda y se quedaron esperando (la transacción del cierre no llegó a terminar).
    const stuckFor = async (context: Team, at: Date) => {
      const deposit = await db.activityFundDeposit.findFirstOrThrow({ where: { organizationId: context.organization.id } });
      return db.activityFundPayout.create({
        data: {
          organizationId: context.organization.id,
          amountCents: FUND,
          debtCollectedCents: FUND,
          closedByDebtAt: at,
          purpose: PURPOSE,
          requestedById: context.director.userId,
          createdAt: at,
          splits: { create: [{ sponsorId: deposit.sponsorId, contributionId: deposit.contributionId, amountCents: FUND, debtCents: FUND, createdAt: at }] }
        }
      });
    };
    const closing = await team();
    const closingFund = await toFund(closing);
    await claimDebt(closing.organization.id, 30_000, closingFund.later);
    await setDebtFullDeduction(db, closing.director, closing.organization.id, { on: true }, closingFund.later);
    const toClose = await stuckFor(closing, closingFund.later);

    const changed = await team();
    const changedFund = await toFund(changed);
    const shrinking = await claimDebt(changed.organization.id, 30_000, changedFund.later);
    await setDebtFullDeduction(db, changed.director, changed.organization.id, { on: true }, changedFund.later);
    const toCancel = await stuckFor(changed, changedFund.later);
    // El Super-Admin rebaja la deuda: ya no se lleva los 250 €.
    const { actor } = await verifiedSuperadmin(db, changedFund.later, 'debt.adjust');
    await adjustEntityDebt(db, actor, shrinking.id, { action: 'REDUCE', reason: 'UNPAID_WRITE_OFF', amountCents: 10_000, expectedOutstandingCents: 30_000, explanation: 'Acordado con la Presidencia de la entidad tras revisar el caso.' }, changedFund.later);

    // La tarea cuenta lo que anula (Sprint 5.20c3, N78): la base es compartida y puede haber más de otras pruebas, nunca menos.
    const resumed = await resumeFundPayouts(db, mock, changedFund.later, 500);
    expect(resumed.cancelled).toBeGreaterThanOrEqual(1);
    expect(await db.activityFundPayout.findUniqueOrThrow({ where: { id: toClose.id } })).toMatchObject({ status: 'EXECUTED' });
    expect(await linesOf(`fund:payout-approval:${toClose.id}`)).toEqual({ 'DEBIT:ORG_ACTIVITY_FUND': FUND, 'CREDIT:ORG_CLAIMS_RECEIVABLE': FUND });
    expect(await db.activityFundPayout.findUniqueOrThrow({ where: { id: toCancel.id } })).toMatchObject({ status: 'CANCELLED', cancelReason: 'DEBT_CHANGED' });
    expect(await db.ledgerJournal.count({ where: { idempotencyKey: `fund:payout-approval:${toCancel.id}` } })).toBe(0);
    expect(await db.entityDebt.findUniqueOrThrow({ where: { id: shrinking.id } })).toMatchObject({ outstandingCents: 20_000 });
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it('la entrega automática del día 85 también descuenta la deuda y, si se lo lleva todo, se cierra sin enviar nada', async () => {
    const aged = async (context: Team) => {
      const { contribution } = await toFund(context);
      return db.contribution.update({ where: { id: contribution.id }, data: { createdAt: new Date(Date.now() - AUTO_DELIVERY_DAY * DAY - 60_000) } });
    };
    const partial = await team();
    const partialCharge = await aged(partial);
    const debt = await claimDebt(partial.organization.id, 2_500);
    expect(await deliverFundAutomatically(db, mock, partial.organization.id, { secret: SECRET })).toMatchObject({ status: 'EXECUTED', automatic: true });
    const delivered = await db.activityFundPayout.findFirstOrThrow({ where: { organizationId: partial.organization.id }, include: { splits: true } });
    expect(delivered).toMatchObject({ status: 'EXECUTED', amountCents: FUND, debtCollectedCents: 2_500, closedByDebtAt: null, purpose: null });
    expect(delivered.autoDeliveredAt).not.toBeNull();
    expect(splitCallsFor(partialCharge.paycometOrder).map((call) => call.amountCents)).toEqual([FUND - 2_500]);
    expect(await linesOf(`fund:payout-approval:${delivered.id}`)).toEqual({ 'DEBIT:ORG_ACTIVITY_FUND': FUND, 'CREDIT:ORG_PAYABLE': FUND - 2_500, 'CREDIT:ORG_CLAIMS_RECEIVABLE': 2_500 });
    expect((await db.entityDebt.findUniqueOrThrow({ where: { id: debt.id } })).settledAt).not.toBeNull();
    expect((await outbox(partial.organization.id, 'activityFund.autoDelivered')).map((message) => message.payloadJson)).toContainEqual(expect.objectContaining({ payoutId: delivered.id, amountCents: FUND - 2_500 }));

    const whole = await team();
    const wholeCharge = await aged(whole);
    await claimDebt(whole.organization.id, 30_000);
    await setDebtFullDeduction(db, whole.director, whole.organization.id, { on: true });
    expect(await deliverFundAutomatically(db, mock, whole.organization.id, { secret: SECRET })).toMatchObject({ status: 'EXECUTED' });
    const closed = await db.activityFundPayout.findFirstOrThrow({ where: { organizationId: whole.organization.id } });
    expect(closed).toMatchObject({ status: 'EXECUTED', debtCollectedCents: FUND });
    expect(closed.closedByDebtAt).not.toBeNull();
    expect(closed.autoDeliveredAt).not.toBeNull();
    expect(splitCallsFor(wholeCharge.paycometOrder)).toHaveLength(0);
    expect(await db.auditLog.findFirstOrThrow({ where: { action: 'activity_fund.closed_by_debt', targetId: String(closed.id) } })).toMatchObject({ metadataJson: expect.objectContaining({ automatic: true }) });
    expect(await outbox(whole.organization.id, 'activityFund.autoDelivered')).toHaveLength(0);
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });
});

describe('QA-PAY27b · suspendida solo por una deuda vencida (decisión 207)', () => {
  it('pide y firma la liquidación del Fondo; descuenta toda la deuda, la suspensión se levanta y le llega el resto; si no la salda, se cierra sin entregar nada', async () => {
    const settles = await team();
    // Con 15 días de plazo y 120 hasta el cobro entero, la deuda de hoy está vencida el día 61 y aún no se cobra entera.
    await db.organization.update({ where: { id: settles.organization.id }, data: rulesData(OVERDUE_RULES) });
    const debt = await claimDebt(settles.organization.id, 15_000);
    const { later, contribution } = await toFund(settles);
    // Vencida, sin suspensión, se descontaría lo mayor entre 100 € y el 50 %: 125 €.
    expect((await loadActivityFund(db, SECRET, settles.director, settles.organization.id, later)).debt).toEqual({ collectedCents: 12_500, netCents: FUND - 12_500 });
    const { actor } = await verifiedSuperadmin(db, later, 'organization.suspend');
    await suspendEntity(db, actor, { organizationId: settles.organization.id, reason: 'OVERDUE_DEBT', facts: FACTS }, later);
    const suspension = await db.organizationSuspension.findFirstOrThrow({ where: { organizationId: settles.organization.id, reason: 'OVERDUE_DEBT' } });
    // Suspendida por la deuda, toda la que cabe.
    expect((await loadActivityFund(db, SECRET, settles.director, settles.organization.id, later)).debt).toEqual({ collectedCents: 15_000, netCents: FUND - 15_000 });
    const requested = await signedFundPayout(settles, later);
    expect(requested.debtCollectedCents).toBe(15_000);
    expect(await settleSignedFundPayout(db, provider, requested.payoutId, SECRET, later)).toEqual({ status: 'EXECUTED' });
    expect((await db.organizationSuspension.findUniqueOrThrow({ where: { id: suspension.id } })).liftedAt).not.toBeNull();
    expect((await db.entityDebt.findUniqueOrThrow({ where: { id: debt.id } })).settledAt).not.toBeNull();
    expect(splitCallsFor(contribution.paycometOrder).map((call) => call.amountCents)).toEqual([FUND - 15_000]);
    expect(await db.auditLog.findFirstOrThrow({ where: { action: 'entity_debt.collected', targetId: String(requested.payoutId) } })).toMatchObject({ metadataJson: expect.objectContaining({ fund: true, suspendedForDebt: true, liftedSuspensions: [suspension.id] }) });

    const short = await team();
    const big = await claimDebt(short.organization.id, 30_000);
    const shortFund = await toFund(short);
    await suspendEntity(db, (await verifiedSuperadmin(db, shortFund.later, 'organization.suspend')).actor, { organizationId: short.organization.id, reason: 'OVERDUE_DEBT', facts: FACTS }, shortFund.later);
    const closed = await requestFundPayout(db, SECRET, short.director, short.organization.id, { purpose: PURPOSE }, shortFund.later);
    expect(closed).toMatchObject({ closedByDebt: true, debtCollectedCents: FUND, receipt: null });
    expect(await db.activityFundPayout.findUniqueOrThrow({ where: { id: closed.payoutId } })).toMatchObject({ status: 'EXECUTED' });
    expect(splitCallsFor(shortFund.contribution.paycometOrder)).toHaveLength(0);
    expect(await db.entityDebt.findUniqueOrThrow({ where: { id: big.id } })).toMatchObject({ outstandingCents: 30_000 - FUND, settledAt: null });
    expect(await db.organizationSuspension.count({ where: { organizationId: short.organization.id, liftedAt: null } })).toBe(1);
  });

  it('con un cierre anunciado ya no es solo por la deuda: no se pide', async () => {
    const context = await team();
    const { later } = await toFund(context);
    await claimDebt(context.organization.id, 2_500);
    const { actor } = await verifiedSuperadmin(db, later, 'organization.suspend');
    await suspendEntity(db, actor, { organizationId: context.organization.id, reason: 'OVERDUE_DEBT', facts: FACTS }, later);
    await announceClosure(db, (await verifiedSuperadmin(db, later, 'organization.closure_announce')).actor, { organizationId: context.organization.id, confirm: true }, later);
    const attempt = requestFundPayout(db, SECRET, context.director, context.organization.id, { purpose: PURPOSE }, later);
    await expect(attempt).rejects.toBeInstanceOf(TenantAccessError);
    await expect(attempt).rejects.toMatchObject({ reason: 'ENTITY_SUSPENDED' });
    expect(await db.activityFundPayout.count({ where: { organizationId: context.organization.id } })).toBe(0);
  });

  it('solo con una deuda vencida y siempre de toda la entidad (también en la base de datos); reintentar aprueba la firmada, pero lo ya aprobado no se envía', async () => {
    const context = await team();
    const organizationId = context.organization.id;
    await db.organization.update({ where: { id: organizationId }, data: rulesData(OVERDUE_RULES) });
    const today = new Date();
    const { actor } = await verifiedSuperadmin(db, today, 'organization.suspend');
    // Sin ninguna deuda, y con una aún en plazo, ese motivo no cabe: la suspensión no se levantaría al pagar ni dejaría liquidar.
    await expect(suspendEntity(db, actor, { organizationId, reason: 'OVERDUE_DEBT', facts: FACTS }, today)).rejects.toMatchObject({ reason: 'NO_OVERDUE_DEBT', fields: ['reason'] });
    await claimDebt(organizationId, 15_000);
    await expect(suspendEntity(db, actor, { organizationId, reason: 'OVERDUE_DEBT', facts: FACTS }, today)).rejects.toMatchObject({ reason: 'NO_OVERDUE_DEBT' });
    expect(await db.organizationSuspension.count({ where: { organizationId } })).toBe(0);
    // Escrita por otro camino, la de una sola campaña tampoco entra.
    const campaign = await createInitiative(db, organizationId, { status: 'CLOSED', goalCents: 100_000, title: 'Huerto escolar' });
    await expect(
      db.organizationSuspension.create({ data: { organizationId, initiativeId: campaign.id, reason: 'OVERDUE_DEBT', facts: FACTS, hidesPublic: false, createdById: actor.userId } })
    ).rejects.toThrow(/KORUM_SCOPE/);

    // Ya vencida (el día 61), suspendida por ella: la liquidación del Fondo que tiene sus firmas y no se llegó a aprobar se aprueba al reintentar, descuenta toda la
    // deuda y la suspensión se levanta en ese acto.
    const { later, contribution } = await toFund(context);
    await suspendEntity(db, (await verifiedSuperadmin(db, later, 'organization.suspend')).actor, { organizationId, reason: 'OVERDUE_DEBT', facts: FACTS }, later);
    const suspension = await db.organizationSuspension.findFirstOrThrow({ where: { organizationId, reason: 'OVERDUE_DEBT' } });
    const requested = await signedFundPayout(context, later);
    expect(await retryFundPayout(db, provider, context.director, organizationId, { payoutId: requested.payoutId }, later, SECRET)).toEqual({ status: 'EXECUTED' });
    expect((await db.organizationSuspension.findUniqueOrThrow({ where: { id: suspension.id } })).liftedAt).not.toBeNull();
    expect(splitCallsFor(contribution.paycometOrder).map((call) => call.amountCents)).toEqual([FUND - 15_000]);

    // Otra entidad: su liquidación se aprobó antes de la suspensión (por etapas, 125 € de 150 €) y aún no se envió. Reintentar pasa la puerta, pero el envío
    // comprueba la suspensión estricta: no sale nada hacia una entidad suspendida.
    const other = await team();
    await db.organization.update({ where: { id: other.organization.id }, data: rulesData(OVERDUE_RULES) });
    await claimDebt(other.organization.id, 15_000);
    const otherFund = await toFund(other);
    const approved = await signedFundPayout(other, otherFund.later);
    expect(await approveFundPayout(db, approved.payoutId, SECRET, otherFund.later)).toEqual({ approved: true });
    await suspendEntity(db, (await verifiedSuperadmin(db, otherFund.later, 'organization.suspend')).actor, { organizationId: other.organization.id, reason: 'OVERDUE_DEBT', facts: FACTS }, otherFund.later);
    const attempt = retryFundPayout(db, provider, other.director, other.organization.id, { payoutId: approved.payoutId }, otherFund.later, SECRET);
    await expect(attempt).rejects.toBeInstanceOf(ActivityFundError);
    await expect(attempt).rejects.toMatchObject({ reason: 'ENTITY_SUSPENDED' });
    expect(splitCallsFor(otherFund.contribution.paycometOrder)).toHaveLength(0);
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it('en una campaña, reintentar aprueba la firmada (descuenta toda la deuda y levanta la suspensión); lo aprobado antes de suspender no se envía ni se replanifica', async () => {
    const context = await team();
    const organizationId = context.organization.id;
    await db.organization.update({ where: { id: organizationId }, data: rulesData(OVERDUE_RULES) });
    const debt = await claimDebt(organizationId, 15_000);
    const campaign = await reachedCampaign(organizationId);
    const later = new Date(Date.now() + 40 * DAY);
    await suspendEntity(db, (await verifiedSuperadmin(db, later, 'organization.suspend')).actor, { organizationId, reason: 'OVERDUE_DEBT', facts: FACTS }, later);
    const suspension = await db.organizationSuspension.findFirstOrThrow({ where: { organizationId, reason: 'OVERDUE_DEBT' } });
    const { payout } = await signedCampaignPayout(organizationId, campaign.id, later);
    expect(await retryCampaignPayout(db, provider, { secret: SECRET }, context.director, organizationId, { initiativeId: campaign.id }, later)).toEqual({ status: 'EXECUTED', payoutId: payout.id });
    expect((await db.organizationSuspension.findUniqueOrThrow({ where: { id: suspension.id } })).liftedAt).not.toBeNull();
    expect((await db.entityDebt.findUniqueOrThrow({ where: { id: debt.id } })).settledAt).not.toBeNull();

    // Otra: aprobada por etapas (100 € de 197 €) antes de que la suspendan por lo que queda vencido.
    const other = await team();
    await db.organization.update({ where: { id: other.organization.id }, data: rulesData(OVERDUE_RULES) });
    await claimDebt(other.organization.id, 15_000);
    const otherCampaign = await reachedCampaign(other.organization.id);
    const approved = await signedCampaignPayout(other.organization.id, otherCampaign.id, later);
    expect(await approvePayout(db, approved.payout.id, SECRET, later)).toMatchObject({ approved: true });
    await suspendEntity(db, (await verifiedSuperadmin(db, later, 'organization.suspend')).actor, { organizationId: other.organization.id, reason: 'OVERDUE_DEBT', facts: FACTS }, later);
    const splitsBefore = await db.escrowPayoutSplit.findMany({ where: { payoutId: approved.payout.id }, orderBy: { id: 'asc' }, select: { id: true, status: true } });
    expect(await retryCampaignPayout(db, provider, { secret: SECRET }, other.director, other.organization.id, { initiativeId: otherCampaign.id }, later)).toEqual({
      status: 'NOT_APPROVED',
      reason: 'ENTITY_SUSPENDED',
      payoutId: approved.payout.id
    });
    expect(await db.escrowPayoutSplit.findMany({ where: { payoutId: approved.payout.id }, orderBy: { id: 'asc' }, select: { id: true, status: true } })).toEqual(splitsBefore);
    expect(await db.escrowPayout.findUniqueOrThrow({ where: { id: approved.payout.id } })).toMatchObject({ status: 'APPROVED' });
    // El intento denegado queda en la auditoría de la entidad, con la suspensión que lo para (Sprint 5.20c3, N78).
    const deniedRetry = await db.auditLog.findFirstOrThrow({ where: { action: 'tenant.access_denied', organizationId: other.organization.id, actorUserId: other.director.userId, metadataJson: { path: ['attempted'], equals: 'payout.retry' } } });
    expect(deniedRetry.metadataJson).toMatchObject({ reason: 'ENTITY_SUSPENDED', suspensionId: expect.any(Number) });
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it('una liquidación de campaña firmada descuenta toda la deuda y levanta la suspensión; el día 78 no se devuelve sola, salvo con un cierre anunciado', async () => {
    const context = await team();
    const organizationId = context.organization.id;
    await db.organization.update({ where: { id: organizationId }, data: rulesData(OVERDUE_RULES) });
    const debt = await claimDebt(organizationId, 15_000);
    const campaign = await reachedCampaign(organizationId);
    // El día 40 la deuda está vencida (15 días de plazo) y el dinero de la campaña aún cabe en su ventana de 90 días.
    const later = new Date(Date.now() + 40 * DAY);
    const { actor } = await verifiedSuperadmin(db, later, 'organization.suspend');
    // La deuda es de la entidad: suspender solo su campaña por ese motivo no se puede (condiciones §7.6 y §15.2), y no queda nada escrito.
    await expect(suspendEntity(db, actor, { organizationId, initiativeId: campaign.id, reason: 'OVERDUE_DEBT', facts: FACTS }, later)).rejects.toBeInstanceOf(StandingRejectedError);
    await expect(suspendEntity(db, actor, { organizationId, initiativeId: campaign.id, reason: 'OVERDUE_DEBT', facts: FACTS }, later)).rejects.toMatchObject({ reason: 'INVALID', fields: ['initiativeId'] });
    expect(await db.organizationSuspension.count({ where: { organizationId } })).toBe(0);
    await suspendEntity(db, actor, { organizationId, reason: 'OVERDUE_DEBT', facts: FACTS }, later);
    const suspension = await db.organizationSuspension.findFirstOrThrow({ where: { organizationId, reason: 'OVERDUE_DEBT' } });
    // Vencida, sin suspensión serían 100 € (lo mayor entre 100 € y el 50 % de 197 €); suspendida, toda.
    const { payout, figures } = await signedCampaignPayout(organizationId, campaign.id, later);
    expect(figures).toMatchObject({ netPaidCents: 19_700 - 15_000, debt: { collectedCents: 15_000 } });
    expect(await approvePayout(db, payout.id, SECRET, later)).toMatchObject({ approved: true });
    expect((await db.organizationSuspension.findUniqueOrThrow({ where: { id: suspension.id } })).liftedAt).not.toBeNull();
    expect((await db.entityDebt.findUniqueOrThrow({ where: { id: debt.id } })).settledAt).not.toBeNull();
    expect(await executeApprovedPayout(db, mock, payout.id, later)).toMatchObject({ status: 'EXECUTED', doneCents: 19_700 - 15_000 });

    // El día 78: una campaña conseguida de una entidad suspendida solo por su deuda vencida sigue esperando su liquidación (el día 40, con 15 días de plazo).
    const waiting = await team();
    await db.organization.update({ where: { id: waiting.organization.id }, data: rulesData(OVERDUE_RULES) });
    await claimDebt(waiting.organization.id, 2_500);
    const now = new Date(Date.now() + 40 * DAY);
    const reached = await createInitiative(db, waiting.organization.id, { status: 'GOAL_REACHED', raisedCents: 0, firstPayinAt: new Date(now.getTime() - 80 * DAY) });
    const admin = (await verifiedSuperadmin(db, now, 'organization.suspend')).actor;
    await suspendEntity(db, admin, { organizationId: waiting.organization.id, reason: 'OVERDUE_DEBT', facts: FACTS }, now);
    const debtSuspension = await db.organizationSuspension.findFirstOrThrow({ where: { organizationId: waiting.organization.id, reason: 'OVERDUE_DEBT' } });
    await runEntityLifecycle(db, now, 1_000);
    expect((await db.initiative.findUniqueOrThrow({ where: { id: reached.id } })).status).toBe('GOAL_REACHED');
    expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `SUSPENDED_FUNDS_WINDOW:${debtSuspension.id}:${reached.id}` } })).toMatchObject({ status: 'OPEN', detailJson: expect.objectContaining({ debtOnly: 1 }) });
    // Con el cierre anunciado, pagar la deuda ya no levantaría la suspensión: la plataforma devuelve sola, como siempre.
    await announceClosure(db, (await verifiedSuperadmin(db, now, 'organization.closure_announce')).actor, { organizationId: waiting.organization.id, confirm: true }, now);
    await runEntityLifecycle(db, now, 1_000);
    expect(await db.suspensionFundsDecision.findUniqueOrThrow({ where: { suspensionId_initiativeId: { suspensionId: debtSuspension.id, initiativeId: reached.id } } })).toMatchObject({ choice: 'REFUND', decidedById: null });
    expect((await db.initiative.findUniqueOrThrow({ where: { id: reached.id } })).status).not.toBe('GOAL_REACHED');
  });

  it('con la suspensión aún puesta pero sin ninguna deuda vencida (KORUM amplió su plazo), ya no es solo por la deuda: no se liquida y el día 78 se devuelve como siempre', async () => {
    const context = await team();
    const organizationId = context.organization.id;
    await db.organization.update({ where: { id: organizationId }, data: rulesData(OVERDUE_RULES) });
    const debt = await claimDebt(organizationId, 15_000);
    // El día 61 la deuda (15 días de plazo) está vencida y el Fondo tiene sus 250 €.
    const { later } = await toFund(context);
    const reached = await createInitiative(db, organizationId, { status: 'GOAL_REACHED', raisedCents: 0, firstPayinAt: new Date(later.getTime() - 80 * DAY) });
    await suspendEntity(db, (await verifiedSuperadmin(db, later, 'organization.suspend')).actor, { organizationId, reason: 'OVERDUE_DEBT', facts: FACTS }, later);
    const suspension = await db.organizationSuspension.findFirstOrThrow({ where: { organizationId, reason: 'OVERDUE_DEBT' } });
    expect(await suspendedOnlyForDebt(db, organizationId, 'FUND', later)).toBe(true);
    expect(await suspendedOnlyForDebt(db, organizationId, { initiativeId: reached.id }, later)).toBe(true);
    // Suspendida por la deuda vencida, toda la que cabe.
    expect((await loadActivityFund(db, SECRET, context.director, organizationId, later)).debt).toEqual({ collectedCents: 15_000, netCents: FUND - 15_000 });

    // KORUM amplía el plazo: ya no queda nada vencido que pagar con una liquidación, y la suspensión sigue hasta que KORUM la levante.
    const dueOn = addCalendarDays(madridIsoDate(later), 30);
    await adjustEntityDebt(db, (await verifiedSuperadmin(db, later, 'debt.adjust')).actor, debt.id, { action: 'EXTEND', dueOn, explanation: 'Acordado con la Tesorería de la entidad un plazo más largo para pagar.' }, later);
    expect(await suspendedOnlyForDebt(db, organizationId, 'FUND', later)).toBe(false);
    expect(await suspendedOnlyForDebt(db, organizationId, { initiativeId: reached.id }, later)).toBe(false);
    // Ya en plazo, lo que se descontaría vuelve a ser por etapas: lo mayor entre 100 € y el 25 % de 250 €.
    expect((await loadActivityFund(db, SECRET, context.director, organizationId, later)).debt).toEqual({ collectedCents: 10_000, netCents: FUND - 10_000 });
    expect((await loadCampaignPayouts(db, SECRET, context.director, organizationId, later)).debts.suspendedForDebt).toBe(false);

    // Ni se pide la liquidación del Fondo...
    const attempt = requestFundPayout(db, SECRET, context.director, organizationId, { purpose: PURPOSE }, later);
    await expect(attempt).rejects.toBeInstanceOf(TenantAccessError);
    await expect(attempt).rejects.toMatchObject({ reason: 'ENTITY_SUSPENDED' });
    expect(await db.activityFundPayout.count({ where: { organizationId } })).toBe(0);
    // ...ni la campaña conseguida espera: el día 78 la plataforma la devuelve sola, como con cualquier suspensión.
    await runEntityLifecycle(db, later, 1_000);
    expect(await db.suspensionFundsDecision.findUniqueOrThrow({ where: { suspensionId_initiativeId: { suspensionId: suspension.id, initiativeId: reached.id } } })).toMatchObject({ choice: 'REFUND', decidedById: null });
    expect((await db.initiative.findUniqueOrThrow({ where: { id: reached.id } })).status).not.toBe('GOAL_REACHED');
    expect((await db.entityDebt.findUniqueOrThrow({ where: { id: debt.id } })).settledAt).toBeNull();
  });
});

describe('QA-PAY27b · umbrales y coste por devolución propios de una entidad (decisiones 208 y 209)', () => {
  it('umbrales propios, más o menos exigentes, con suelo, motivo en la auditoría y aviso solo si alguno se endurece; las deudas nuevas nacen con ellos', async () => {
    const context = await team();
    const organizationId = context.organization.id;
    const { actor } = await verifiedSuperadmin(db, new Date(), 'organization.debt_rules_update');
    const save = (payload: unknown) => saveOrganizationDebtRules(db, actor, organizationId, payload);
    const lenient: DebtRules = { termDays: 45, fullCollectionDays: 90, smallCents: 5_000, inTermBps: 2_000, overdueBps: 4_000 };
    const strict: DebtRules = { termDays: 15, fullCollectionDays: 30, smallCents: 20_000, inTermBps: 5_000, overdueBps: 8_000 };

    await expect(save({ rules: { ...strict, termDays: 14 }, expected: null, explanation: EXPLANATION })).rejects.toMatchObject({ reason: 'INVALID' });
    await expect(save({ rules: { ...strict, fullCollectionDays: 29 }, expected: null, explanation: EXPLANATION })).rejects.toMatchObject({ reason: 'INVALID' });
    await expect(save({ rules: strict, expected: null, explanation: 'Escribid a tesoreria@ejemplo.test para más detalles del riesgo.' })).rejects.toMatchObject({ reason: 'INVALID' });

    // Más favorables en todo: se guardan sin avisar a la entidad.
    expect(await save({ rules: lenient, expected: null, explanation: EXPLANATION })).toBe(true);
    expect(await outbox(organizationId, 'debt.rulesChanged')).toHaveLength(0);
    expect((await db.auditLog.findFirstOrThrow({ where: { action: 'organization.debt_rules_updated', organizationId }, orderBy: { id: 'desc' } })).metadataJson).toMatchObject({ stricter: [], explanation: EXPLANATION, changes: { debtRules: { from: null, to: lenient } } });
    await expect(save({ rules: strict, expected: null, explanation: EXPLANATION })).rejects.toMatchObject({ reason: 'STALE' });

    // Más exigentes: aviso a quienes firman y al email general, con los valores y el motivo.
    expect(await save({ rules: strict, expected: lenient, explanation: EXPLANATION })).toBe(true);
    const notices = await outbox(organizationId, 'debt.rulesChanged');
    expect(notices.length).toBeGreaterThanOrEqual(2);
    expect(notices.map((notice) => notice.userId).filter((id) => id !== null).sort()).toEqual([context.director.userId, context.cosigner.userId].sort());
    expect(notices.some((notice) => notice.toAddress === context.organization.generalEmail)).toBe(true);
    expect((await db.auditLog.findFirstOrThrow({ where: { action: 'organization.debt_rules_updated', organizationId }, orderBy: { id: 'desc' } })).metadataJson).toMatchObject({ stricter: expect.arrayContaining(['termDays', 'fullCollectionDays', 'smallCents', 'inTermBps', 'overdueBps']) });
    expect(await save({ rules: strict, expected: strict, explanation: EXPLANATION })).toBe(false);

    // Una deuda que nace ahora lleva el plazo de la entidad.
    const debt = await claimDebt(organizationId, 2_500);
    expect(debt.dueAt.getTime()).toBe(debtDueAt(debt.noticeAt, strict).getTime());
  });

  it('coste por devolución propio: aviso de tarifa a quienes firman, «vigentes desde» y se asienta en cada devolución de la entidad', async () => {
    const context = await team();
    const organizationId = context.organization.id;
    const { refundFeeCents: general } = await db.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' }, select: { refundFeeCents: true } });
    const { actor } = await verifiedSuperadmin(db, new Date(), 'organization.refund_fee_update');
    const save = (payload: unknown) => saveOrganizationRefundFee(db, actor, organizationId, payload);
    await expect(save({ feeCents: 12.5, expectedCents: null })).rejects.toMatchObject({ reason: 'INVALID' });
    await expect(save({ feeCents: 45, expectedCents: 10 })).rejects.toMatchObject({ reason: 'STALE' });
    expect(await save({ feeCents: 45, expectedCents: null })).toBe(true);
    expect(await save({ feeCents: 45, expectedCents: 45 })).toBe(false);
    expect((await outbox(organizationId, 'tariff.changed')).map((message) => message.payloadJson)).toContainEqual(expect.objectContaining({ scope: 'ENTITY', changes: [{ key: 'refundFeeCents', from: general, to: 45 }] }));
    expect((await db.organization.findUniqueOrThrow({ where: { id: organizationId } })).tariffsChangedAt).not.toBeNull();
    expect(await db.auditLog.count({ where: { action: 'organization.refund_fee_updated', organizationId } })).toBe(1);

    // Cada una de las 10 devoluciones del evento cancelado asienta el coste de la entidad, y su cargo lo repercute con el IVA encima.
    const debt = await chargeDebt(context);
    const fees = await db.escrowLedgerEntry.aggregate({ where: { account: 'REFUND_FEES_EXPENSE', organizationId, direction: 'DEBIT' }, _sum: { amountCents: true } });
    expect(fees._sum.amountCents).toBe(10 * 45);
    const charge = await db.entityRefundCharge.findUniqueOrThrow({ where: { id: debt.entityRefundChargeId! } });
    expect(charge.refundCostCents).toBe(10 * 45);

    // Poner como propio el mismo importe que el general no cambia nada y no avisa.
    const same = await team();
    const before = (await outbox(same.organization.id, 'tariff.changed')).length;
    expect(await saveOrganizationRefundFee(db, actor, same.organization.id, { feeCents: general, expectedCents: null })).toBe(true);
    expect(await outbox(same.organization.id, 'tariff.changed')).toHaveLength(before);
  });
});

describe('QA-PAY28 · contracargo de un comercio cuyo dinero del Fondo pagó una deuda (N74, decisión 212: como hoy)', () => {
  it('queda en revisión en su caso, como dinero que llegó a la entidad, y la deuda sigue como quedó: lo decide el Super-Admin (punto 7.4)', async () => {
    const context = await team();
    const organizationId = context.organization.id;
    const { contribution, later } = await toFund(context);
    const claim = await claimDebt(organizationId, 30_000, later);
    await setDebtFullDeduction(db, context.director, organizationId, { on: true }, later);
    // Todo el Fondo (los 250 € del comercio) se va a la deuda: la liquidación se cierra sin firmas ni envío.
    expect(await requestFundPayout(db, SECRET, context.director, organizationId, { purpose: PURPOSE }, later)).toMatchObject({ debtCollectedCents: FUND, closedByDebt: true });
    const paid = await db.entityDebt.findUniqueOrThrow({ where: { id: claim.id } });
    expect(paid.outstandingCents).toBe(30_000 - FUND);
    const movements = await db.entityDebtMovement.count({ where: { debtId: claim.id } });
    const inReview = async () => (await getAccountBalance(db, 'CHARGEBACKS_IN_REVIEW', { organizationId })).balanceCents;
    const lost = async () => (await getAccountBalance(db, 'CHARGEBACK_LOSSES', { organizationId })).balanceCents;
    const [reviewBefore, lostBefore] = [await inReview(), await lost()];

    // El comercio reclama a su banco el pago entero.
    expect(await deliver('CHARGEBACK', contribution.paycometOrder!, contribution.totalChargedCents)).toMatchObject({ status: 200 });
    // El nivel ya salió del Fondo hacia la deuda: no se asume al momento, queda en revisión con su caso (decisión 53), como cualquier dinero que llegó a la entidad...
    expect((await inReview()) - reviewBefore).toBe(FUND);
    expect(await lost()).toBe(lostBefore);
    // Como hoy (decisión 212): todo el nivel cuenta como llegado a la entidad, así que el Super-Admin podría reclamárselo entero al cerrar el caso.
    expect(await db.chargebackCase.findUniqueOrThrow({ where: { contributionId: contribution.id } })).toMatchObject({ organizationId, amountCents: FUND, claimableCents: FUND });
    // ...y la deuda no vuelve a subir ni se toca: ningún movimiento nuevo (decisión 212; un contracargo de un pago de deuda desde el panel sí la devuelve, decisión 203).
    expect(await db.entityDebt.findUniqueOrThrow({ where: { id: claim.id } })).toMatchObject({ outstandingCents: paid.outstandingCents, settledAt: null });
    expect(await db.entityDebtMovement.count({ where: { debtId: claim.id } })).toBe(movements);
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });
});

describe('QA-PAY27b · el Fondo y una campaña de la misma entidad a la vez', () => {
  it('nunca descuentan dos veces la misma deuda ni se bloquean entre sí: una la cobra y la otra no se aprueba', async () => {
    const context = await team();
    const organizationId = context.organization.id;
    const { later } = await toFund(context);
    const debt = await claimDebt(organizationId, 2_500, later);
    const campaign = await reachedCampaign(organizationId);
    const fund = await signedFundPayout(context, later);
    const { payout, figures } = await signedCampaignPayout(organizationId, campaign.id, later);
    expect([fund.debtCollectedCents, figures.debt.collectedCents]).toEqual([2_500, 2_500]);

    const [fundOutcome, campaignOutcome] = await Promise.allSettled([settleSignedFundPayout(db, provider, fund.payoutId, SECRET, later), approvePayout(db, payout.id, SECRET, later)]);
    for (const outcome of [fundOutcome, campaignOutcome]) if (outcome.status === 'rejected') expect(String(outcome.reason)).not.toMatch(/deadlock|40P01/i);
    const fundExecuted = fundOutcome.status === 'fulfilled' && fundOutcome.value.status === 'EXECUTED';
    const campaignApproved = campaignOutcome.status === 'fulfilled' && campaignOutcome.value.approved;
    // Exactamente una de las dos cobra la deuda.
    expect(Number(fundExecuted) + Number(campaignApproved)).toBe(1);
    if (!fundExecuted) expect(fundOutcome).toMatchObject({ status: 'fulfilled', value: { status: 'NOT_APPROVED', reason: 'DEBT_CHANGED' } });
    const movements = await db.entityDebtMovement.aggregate({ where: { debtId: debt.id, kind: 'PAYOUT_COLLECTION' }, _sum: { amountCents: true } });
    expect(movements._sum.amountCents).toBe(2_500);
    expect(await db.entityDebt.findUniqueOrThrow({ where: { id: debt.id } })).toMatchObject({ outstandingCents: 0 });
    expect((await getAccountBalance(db, 'ORG_CLAIMS_RECEIVABLE', { organizationId })).balanceCents).toBe(0);
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });
});
