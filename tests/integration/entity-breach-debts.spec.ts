import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { calculateRealRevenueFromLedger } from '@/core/finance/bi-analytics.service';
import { buildBiInitiativeRow } from '@/core/finance/bi-aggregate';
import { breachDebtLines } from '@/core/finance/entity-breach-debt-rules';
import { debtDueAt, type DebtRules } from '@/core/finance/entity-debt-rules';
import type { JournalLine } from '@/core/finance/ledger-accounts';
import { getAccountBalance, getTrialBalance, postJournal } from '@/core/finance/ledger.service';
import { bracketConfigFor, calculateBracketFeeCents } from '@/core/finance/tco.service';
import { splitVatIncluded } from '@/core/finance/vat';
import { checkBreachDebts } from '@/core/jobs/handlers/breach-debt-checks';
import { AUTO_DELIVERY_DAY } from '@/core/payouts/auto-delivery-rules';
import { computeSignatureHash, payoutDigestFor } from '@/core/security/signature-hash';
import type { Db } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { getConsoleExemptReviews } from '@/repositories/console.repository';
import { loadBreachReceiptRow } from '@/repositories/entity-debt.repository';
import { findPayoutRequestBlockingSuspension, suspendedOnlyForDebt } from '@/repositories/entity-standing';
import { TenantAccessError, type SessionActor } from '@/repositories/tenant-guard';
import { loadBiFacts, loadGlobalRules } from '@/services/admin/bi-facts';
import { BreachDebtError, imposeBreachDebt, loadBreachCandidates } from '@/services/admin/entity-breach-debts.service';
import { adjustEntityDebt } from '@/services/admin/entity-debts-admin.service';
import { loadRefundCosts } from '@/services/admin/refund-cost-facts';
import { suspendEntity } from '@/services/admin/entity-standing.service';
import { setDebtFullDeduction } from '@/services/debts/debt-full-deduction';
import { loadDebtPaymentResult, startDebtPayment } from '@/services/debts/debt-payments';
import { runEntityLifecycle } from '@/services/entity/entity-lifecycle';
import { loadCampaignPayouts } from '@/services/panel/campaign-payouts-data';
import { payoutFiguresWithCharge } from '@/services/payments/entity-charge';
import { formatBankDateTime, MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { handlePaymentWebhook } from '@/services/payments/paycomet-webhook.service';
import { approvePayout, executeApprovedPayout } from '@/services/payments/split-transfer.service';
import { deliverCampaignAutomatically } from '@/services/payouts/auto-delivery';
import { requestCampaignPayout } from '@/services/payouts/campaign-payout.service';
import { cifSequence, ensureCompanyAddress, INVOICING, QR_SECRET, restoreSettings, setIssuer, snapshotSettings, stubInvoicingEnv, type SettingsSnapshot } from './invoice-support';
import { closeReachedNow, createInitiative, createOrganization, createTestClient, createUser, table, TEST_HMAC_SECRET, uniqueId, verifiedSuperadmin } from './test-database';

/**
 * QA-PAY28 · Sprint 5.20c3 contra PostgreSQL real: la deuda por incumplimiento que pone el Super-Admin (decisiones 196, 213 y 214: cada motivo, su tipo) y las
 * campañas al 0 % que nunca pagan deudas (decisión 211).
 *
 * - En una campaña al 0 % cuyo dinero no fue al destino declarado, como mucho su comisión con las tarifas de hoy sobre todo lo recaudado, menos lo ya puesto por
 *   ella (lo perdonado deja de contar; lo que se deja de reclamar, no); dos Super-Admin a la vez no pasan del tope. Lleva su asiento con el IVA dentro, su factura
 *   completa, su aviso a la entidad con la explicación y su auditoría.
 * - Otro incumplimiento: una penalización sin IVA ni factura, con su justificante; suma en el BI como penalización, aparte de las 6 fuentes.
 * - Se cobra de las liquidaciones como las demás deudas; la conciliación diaria compara el libro mayor con las deudas; la base no deja tocar sus datos.
 * - Una campaña al 0 % nunca paga deudas: ni por etapas, ni con «Descontad toda la deuda», ni en la entrega automática; suspendida la entidad, también solo por una
 *   deuda vencida, queda parada y el día 78 se devuelve. La consola ve cada liquidación de una campaña al 0 % con quién confirmó su destino.
 */

const secrets = { accountCode: 'KORUMOCK', terminal: '1', password: 'contraseña-de-integración-deudas-por-incumplimiento' };
const SECRET = TEST_HMAC_SECRET;
const DAY = 86_400_000;
const HOUR = 3_600_000;
const ADDRESS = { fiscalAddress: 'Carrer del Mar, 11', postalCode: '08003', city: 'Barcelona' };
const EXPLANATION = 'El dinero de la excursión se usó para pintar el gimnasio, según el acta de la junta del 10 de noviembre.';
const FACTS = 'La entidad no ha pagado su deuda vencida con KORUM dentro del plazo.';
/** Umbrales propios de las entidades de esta suite: 15 días para pagar, cobro entero a los 120, 100 € de importe pequeño, 25 % en plazo y 50 % vencida. */
const RULES: DebtRules = { termDays: 15, fullCollectionDays: 120, smallCents: 10_000, inTermBps: 2_500, overdueBps: 5_000 };
const BRACKET = { t1Bps: 500, t2Bps: 400, t3Bps: 300 };
const EXEMPT = { category: 'Solidaridad y Becas', bracketFeeCents: 0, exemptPurposeType: 'NGO_DONATION', exemptPayeeName: 'Banco de Alimentos' } as const;
const nextCif = cifSequence(6_100_000);
const startedAt = new Date();
let db: KorumPrismaClient;
let mock: MockPaycometProvider;
let snapshot: SettingsSnapshot;
const created: string[] = [];

beforeAll(async () => {
  stubInvoicingEnv();
  db = createTestClient();
  mock = new MockPaycometProvider({ secrets });
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
  snapshot = await snapshotSettings(db);
  await ensureCompanyAddress(db);
  await setIssuer(db, true);
});

afterAll(async () => {
  await db.outboxMessage.deleteMany({ where: { status: 'PENDING', OR: [{ organizationId: { in: created } }, { templateKey: { startsWith: 'debt.' }, createdAt: { gte: startedAt } }] } });
  await db.opsAlert.updateMany({ where: { status: 'OPEN', organizationId: { in: created } }, data: { status: 'RESOLVED', resolvedAt: new Date() } });
  await db.initiative.updateMany({ where: { organizationId: { in: created }, status: { in: ['GOAL_REACHED', 'FUNDRAISING'] } }, data: { status: 'CANCELLED' } });
  await restoreSettings(db, snapshot);
  vi.unstubAllEnvs();
  await db.$disconnect();
});

const actorFor = (userId: string, organizationId: string, role: 'DIRECTOR' | 'COSIGNER'): Extract<SessionActor, { kind: 'user' }> => ({ kind: 'user', userId, isSuperadmin: false, memberships: [{ organizationId, role }], secondFactor: true });
const rulesData = (rules: DebtRules) => ({ debtTermDays: rules.termDays, debtFullCollectionDays: rules.fullCollectionDays, debtSmallCents: rules.smallCents, debtInTermBps: rules.inTermBps, debtOverdueBps: rules.overdueBps });

/** Entidad verificada con sus tramos (5 %, 4 % y 3 %), sus umbrales de deuda, email general, domicilio fiscal y sus dos firmantes. */
async function team(overrides: { archivedAt?: Date } = {}) {
  const organization = await createOrganization(db, {
    customRules: true,
    ...BRACKET,
    ...rulesData(RULES),
    paycometSplitId: uniqueId('split'),
    kybStatus: 'VERIFIED',
    maintAnnualCapCents: 100_000,
    generalEmail: `${uniqueId('general')}@pruebas.example`,
    cif: nextCif(),
    ...ADDRESS,
    ...overrides
  });
  created.push(organization.id);
  const director = await createUser(db, { twoFactorEnabled: true });
  const cosigner = await createUser(db, { twoFactorEnabled: true });
  await db.organizationMember.createMany({ data: [{ organizationId: organization.id, userId: director.id, role: 'DIRECTOR' }, { organizationId: organization.id, userId: cosigner.id, role: 'COSIGNER' }] });
  return { organization, director: actorFor(director.id, organization.id, 'DIRECTOR') };
}

/** Una iniciativa ya liquidada y cerrada, con lo recaudado que diga (no hace falta su dinero: la deuda solo lee lo recaudado). */
const closedInitiative = (organizationId: string, raisedCents: number, extra: Parameters<typeof createInitiative>[2] = {}) =>
  createInitiative(db, organizationId, { status: 'CLOSED', format: 'BUDGET', goalCents: raisedCents, raisedCents, title: 'Excursión a la granja escuela', ...extra });

let chargeSequence = 0;
/** Campaña con presupuesto conseguida y cerrada, con una donación por cada importe, cobrada hace `ageDays` días (comisión de tramo 200 y pasarela 100). */
async function reachedCampaign(organizationId: string, amounts: number[], extra: Parameters<typeof createInitiative>[2] = {}, ageDays = 1) {
  const goalCents = amounts.reduce((sum, amount) => sum + amount, 0);
  const initiative = await createInitiative(db, organizationId, { status: 'FUNDRAISING', format: 'BUDGET', goalCents, bracketFeeCents: 200, gatewayFeeCents: 100, title: 'Pizarras digitales', ...extra });
  for (const amountCents of amounts) {
    chargeSequence += 1;
    const contribution = await db.contribution.create({
      data: {
        organizationId,
        initiativeId: initiative.id,
        fiscalYear: 2026,
        type: 'DONATION',
        amountCents,
        totalChargedCents: amountCents,
        paymentMethod: 'BIZUM',
        paycometOrder: uniqueId('ORD'),
        status: 'PENDING',
        guestEmail: `${uniqueId('familia')}@pruebas.example`,
        createdAt: new Date(Date.now() - ageDays * DAY + chargeSequence * 1_000)
      }
    });
    const { rawBody, contentType } = mock.buildNotification({ kind: 'PAYMENT', order: contribution.paycometOrder!, amountCents });
    expect(await handlePaymentWebhook(db, mock, rawBody, contentType, new Date(), { qrSecret: QR_SECRET })).toEqual({ status: 200, outcome: 'PROCESSED' });
  }
  await closeReachedNow(db, initiative.id);
  const reached = await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } });
  expect(reached.status).toBe('GOAL_REACHED');
  return reached;
}

/** Liquidación pedida por Dirección (con la casilla del destino) y firmada por las dos personas con las cifras de `at`, como la pide y la firma el panel. */
async function signedPayout(organizationId: string, initiativeId: number, requestedById: string, at: Date) {
  const initiative = await db.initiative.findUniqueOrThrow({ where: { id: initiativeId } });
  const { figures } = await payoutFiguresWithCharge(db, initiative, at);
  const payout = await db.escrowPayout.create({
    data: { purposeConfirmedAt: at, requestedById, organizationId, initiativeId, destinationType: 'ORGANIZATION', beneficiaryName: 'Entidad', netPaidCents: figures.netPaidCents, korumFeeSettledCents: figures.korumFeeSettledCents, debtCollectedCents: figures.debt.collectedCents }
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

/** Los apuntes de un asiento, sumados por «sentido:cuenta». */
async function linesOf(journalId: number) {
  const journal = await db.ledgerJournal.findUniqueOrThrow({ where: { id: journalId }, include: { entries: true } });
  const sums: Record<string, number> = {};
  for (const entry of journal.entries) sums[`${entry.direction}:${entry.account}`] = (sums[`${entry.direction}:${entry.account}`] ?? 0) + entry.amountCents;
  return sums;
}

const breachAlert = (organizationId: string) => db.opsAlert.findFirst({ where: { dedupeKey: `RECONCILIATION_MISMATCH:BREACH_DEBTS:${organizationId}`, status: 'OPEN' } });
const superadminSession = async (): Promise<SessionActor> => ({ kind: 'user', userId: (await createUser(db, { isSuperadmin: true, twoFactorEnabled: true })).id, isSuperadmin: true, memberships: [], secondFactor: true });

describe('QA-PAY28 · campaña al 0 % con el dinero en otro destino (decisiones 196 y 213)', () => {
  it('como mucho su comisión con las tarifas de hoy, con su asiento, su factura, su aviso y su auditoría; dos a la vez no pasan del tope; lo perdonado deja de contar', async () => {
    const { organization } = await team();
    const organizationId = organization.id;
    const campaign = await closedInitiative(organizationId, 300_000, EXEMPT);
    const global = await db.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' } });
    const commission = calculateBracketFeeCents(300_000, 0, bracketConfigFor(global, { customRules: true, ...BRACKET })).feeCents;
    expect(commission).toBeGreaterThan(2_000);
    const candidate = async () => (await loadBreachCandidates(db, organizationId)).find((row) => row.initiativeId === campaign.id)?.exemptMisuse;
    expect(await candidate()).toEqual({ commissionCents: commission, imposedCents: 0, capCents: commission });
    // N79: la comisión de las campañas conseguidas que la portada compara con el coste de devolver no cuenta la de un incumplimiento, ni su rebaja.
    const achievedBefore = (await loadRefundCosts(db)).achievedCommissionCents;

    const { actor: admin } = await verifiedSuperadmin(db, new Date(), 'debt.breach');
    const misuse = (amountCents: number, knownDebts: number) => ({ initiativeId: campaign.id, reason: 'EXEMPT_PURPOSE_MISUSE', amountCents, explanation: EXPLANATION, knownDebts });
    const impose = (amountCents: number, at = new Date(), knownDebts = 0) => imposeBreachDebt(db, admin, organizationId, misuse(amountCents, knownDebts), at, undefined, { invoicing: INVOICING });

    // Por encima del tope no se escribe nada.
    await expect(impose(commission + 1)).rejects.toMatchObject({ reason: 'OVER_CAP', fields: ['amountCents'] });
    expect(await db.entityDebt.count({ where: { organizationId } })).toBe(0);
    expect(await db.ledgerJournal.count({ where: { organizationId, kind: 'ENTITY_BREACH_DEBT' } })).toBe(0);

    const half = Math.floor(commission / 2);
    const now = new Date();
    const first = await impose(half, now);
    expect(first).toMatchObject({ amountCents: half, kind: 'COMMISSION', reason: 'EXEMPT_PURPOSE_MISUSE', invoice: 'ISSUED' });
    // N80: la deuda bloquea la campaña sin cambiar su fecha (la purga de las lecturas de la portería la lee).
    expect((await db.initiative.findUniqueOrThrow({ where: { id: campaign.id } })).updatedAt).toEqual(campaign.updatedAt);
    expect((await loadRefundCosts(db)).achievedCommissionCents).toBe(achievedBefore);
    const debt = await db.entityDebt.findUniqueOrThrow({ where: { id: first.debtId } });
    expect(debt).toMatchObject({ origin: 'BREACH', initiativeId: campaign.id, breachKind: 'COMMISSION', breachReason: 'EXEMPT_PURPOSE_MISUSE', breachExplanation: EXPLANATION, breachCapCents: commission, originalCents: half, outstandingCents: half, settledAt: null });
    expect(debt.dueAt).toEqual(debtDueAt(now, RULES));
    // El asiento: lo que debe la entidad, y la comisión con su IVA dentro (21/121).
    const vat = splitVatIncluded(half);
    expect(await linesOf(debt.breachJournalId!)).toEqual({ 'DEBIT:ORG_BREACH_RECEIVABLE': half, 'CREDIT:KORUM_REVENUE_BRACKET': vat.baseCents, 'CREDIT:TAX_PAYABLE_VAT': vat.vatCents });
    // Su factura completa, con la misma base y la misma cuota que el asiento.
    const invoice = await db.invoice.findFirstOrThrow({ where: { entityDebtId: debt.id }, include: { lines: true } });
    expect(invoice).toMatchObject({ organizationId, totalAmountCents: half, baseAmountCents: vat.baseCents, taxAmountCents: vat.vatCents, rectifiesInvoiceId: null });
    expect(invoice.lines.map((line) => [line.kind, line.baseAmountCents, line.taxAmountCents, line.totalAmountCents])).toEqual([['BRACKET_FEE', vat.baseCents, vat.vatCents, half]]);
    // El aviso, a quienes firman y al email general, dice qué es y lleva la explicación de KORUM.
    const notices = await db.outboxMessage.findMany({ where: { organizationId, templateKey: 'debt.created' } });
    expect(notices.length).toBeGreaterThanOrEqual(3);
    for (const notice of notices) expect(notice.payloadJson).toMatchObject({ debtId: debt.id, origin: 'BREACH', breachKind: 'COMMISSION', explanation: EXPLANATION, amountCents: half });
    expect(await db.auditLog.findFirstOrThrow({ where: { action: 'entity_debt.breach_imposed', targetId: String(debt.id) } })).toMatchObject({
      organizationId,
      actorUserId: admin.userId,
      metadataJson: expect.objectContaining({ initiativeId: campaign.id, kind: 'COMMISSION', reason: 'EXEMPT_PURPOSE_MISUSE', amountCents: half, capCents: commission, invoice: 'ISSUED' })
    });
    expect(await candidate()).toEqual({ commissionCents: commission, imposedCents: half, capCents: commission - half });

    // Quien no veía la primera (otro Super-Admin, o el reintento de un envío que sí llegó) no pone otra: se le pide recargar.
    const rest = commission - half;
    await expect(impose(rest, new Date(now.getTime() + 500), 0)).rejects.toMatchObject({ reason: 'STALE' });
    // Dos Super-Admin a la vez con lo que queda, los dos viendo la primera: la iniciativa bloqueada hace que solo pase una.
    const racing = await Promise.allSettled([impose(rest, new Date(now.getTime() + 1_000), 1), impose(rest, new Date(now.getTime() + 1_001), 1)]);
    expect(racing.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(racing.find((result) => result.status === 'rejected')).toMatchObject({ reason: expect.objectContaining({ reason: 'STALE' }) });
    // Con la cuenta al día, el tope sigue mandando: ya no queda nada.
    await expect(impose(100, new Date(now.getTime() + 2_000), 2)).rejects.toMatchObject({ reason: 'OVER_CAP' });
    const second = await db.entityDebt.findFirstOrThrow({ where: { initiativeId: campaign.id, id: { not: debt.id } } });
    expect(await candidate()).toEqual({ commissionCents: commission, imposedCents: commission, capCents: 0 });

    // Rebajar la primera deshace la comisión con su IVA y lleva su rectificativa; deja hueco en el tope. Dejar de reclamar la segunda no lo deja.
    const { actor: adjuster } = await verifiedSuperadmin(db, new Date(), 'debt.adjust');
    await adjustEntityDebt(db, adjuster, debt.id, { action: 'REDUCE', reason: 'AGREEMENT', amountCents: 1_000, expectedOutstandingCents: half, explanation: 'Acordado con la Presidencia tras revisar las facturas del gimnasio.' }, new Date(), undefined, { invoicing: INVOICING });
    const forgiven = await db.entityDebtMovement.findFirstOrThrow({ where: { debtId: debt.id, kind: 'FORGIVEN' } });
    const forgivenVat = splitVatIncluded(1_000);
    expect(await linesOf(forgiven.journalId!)).toEqual({ 'DEBIT:KORUM_REVENUE_BRACKET': forgivenVat.baseCents, 'DEBIT:TAX_PAYABLE_VAT': forgivenVat.vatCents, 'CREDIT:ORG_BREACH_RECEIVABLE': 1_000 });
    expect(await db.invoice.findFirstOrThrow({ where: { rectifiesInvoiceId: invoice.id } })).toMatchObject({ totalAmountCents: -1_000 });
    await adjustEntityDebt(db, adjuster, second.id, { action: 'REDUCE', reason: 'UNPAID_WRITE_OFF', amountCents: 500, expectedOutstandingCents: second.outstandingCents, explanation: 'La entidad no paga y KORUM deja de reclamar esta parte.' }, new Date());
    const writtenOff = await db.entityDebtMovement.findFirstOrThrow({ where: { debtId: second.id, kind: 'WRITTEN_OFF' } });
    expect(await linesOf(writtenOff.journalId!)).toEqual({ 'DEBIT:ORG_DEBT_WRITE_OFFS': 500, 'CREDIT:ORG_BREACH_RECEIVABLE': 500 });
    expect(await candidate()).toEqual({ commissionCents: commission, imposedCents: commission - 1_000, capCents: 1_000 });
    expect((await loadRefundCosts(db)).achievedCommissionCents).toBe(achievedBefore);

    // La conciliación diaria cuadra el libro mayor con lo que queda de las deudas.
    expect((await getAccountBalance(db, 'ORG_BREACH_RECEIVABLE', { organizationId })).balanceCents).toBe(commission - 1_000 - 500);
    await checkBreachDebts(db, new Date());
    expect(await breachAlert(organizationId)).toBeNull();
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it('solo en una campaña al 0 % ya liquidada, de esa entidad, en una entidad no cerrada, con una explicación sin datos personales y con el segundo factor reciente', async () => {
    const { organization } = await team();
    const organizationId = organization.id;
    const { actor: admin } = await verifiedSuperadmin(db, new Date(), 'debt.breach');
    const impose = (initiativeId: number, extra: Record<string, unknown> = {}, orgId = organizationId, actor = admin) =>
      imposeBreachDebt(db, actor, orgId, { initiativeId, reason: 'EXEMPT_PURPOSE_MISUSE', amountCents: 500, explanation: EXPLANATION, knownDebts: 0, ...extra }, new Date());

    const normal = await closedInitiative(organizationId, 100_000);
    await expect(impose(normal.id)).rejects.toMatchObject({ reason: 'NOT_EXEMPT', fields: ['reason'] });
    const raising = await createInitiative(db, organizationId, { status: 'FUNDRAISING', ...EXEMPT });
    await expect(impose(raising.id, { reason: 'OTHER_BREACH' })).rejects.toMatchObject({ reason: 'NOT_ELIGIBLE' });
    const exemptReached = await createInitiative(db, organizationId, { status: 'GOAL_REACHED', ...EXEMPT, raisedCents: 50_000 });
    await expect(impose(exemptReached.id)).rejects.toMatchObject({ reason: 'NOT_EXEMPT' });
    const other = await team();
    const foreign = await closedInitiative(other.organization.id, 100_000, EXEMPT);
    await expect(impose(foreign.id)).rejects.toMatchObject({ reason: 'NOT_FOUND' });
    await expect(impose(normal.id, { reason: 'OTHER_BREACH', explanation: `${EXPLANATION} Escribid a tesoreria@ampa.example.` })).rejects.toMatchObject({ reason: 'INVALID', fields: ['explanation'] });
    const archived = await team({ archivedAt: new Date() });
    const archivedCampaign = await closedInitiative(archived.organization.id, 100_000, EXEMPT);
    await expect(impose(archivedCampaign.id, {}, archived.organization.id)).rejects.toMatchObject({ reason: 'ARCHIVED' });
    const { actor: stale } = await verifiedSuperadmin(db, new Date(Date.now() - 3 * HOUR), 'debt.breach');
    await expect(impose(normal.id, { reason: 'OTHER_BREACH' }, organizationId, stale)).rejects.toThrow();
    expect(await db.entityDebt.count({ where: { organizationId: { in: [organizationId, other.organization.id, archived.organization.id] } } })).toBe(0);
    await expect(impose(normal.id, { reason: 'OTHER_BREACH' })).resolves.toMatchObject({ kind: 'PENALTY', invoice: 'NONE' });
    await expect(impose(normal.id, { reason: 'OTHER_BREACH', amountCents: 99 })).rejects.toBeInstanceOf(BreachDebtError);
  });
});

describe('QA-PAY28 · otro incumplimiento: una penalización (decisión 196)', () => {
  it('sin IVA ni factura, con su justificante solo para su entidad; perdonarla deshace el ingreso; suma en el BI como penalización, fuera de las 6 fuentes', async () => {
    const { organization, director } = await team();
    const organizationId = organization.id;
    const initiative = await closedInitiative(organizationId, 100_000);
    const { actor: admin } = await verifiedSuperadmin(db, new Date(), 'debt.breach');
    const penalty = await imposeBreachDebt(db, admin, organizationId, { initiativeId: initiative.id, reason: 'OTHER_BREACH', amountCents: 50_000, explanation: EXPLANATION, knownDebts: 0 }, new Date(), undefined, { invoicing: INVOICING });
    expect(penalty).toMatchObject({ kind: 'PENALTY', invoice: 'NONE' });
    const debt = await db.entityDebt.findUniqueOrThrow({ where: { id: penalty.debtId } });
    expect(debt).toMatchObject({ breachKind: 'PENALTY', breachReason: 'OTHER_BREACH', breachCapCents: null, originalCents: 50_000 });
    expect(await linesOf(debt.breachJournalId!)).toEqual({ 'DEBIT:ORG_BREACH_RECEIVABLE': 50_000, 'CREDIT:KORUM_REVENUE_PENALTY': 50_000 });
    expect(await db.invoice.count({ where: { entityDebtId: debt.id } })).toBe(0);
    // Otra, la comisión que correspondía por una campaña al 0 % de la misma entidad cuyo dinero fue a otro destino: esa sí lleva factura y no tiene justificante.
    const exempt = await closedInitiative(organizationId, 100_000, EXEMPT);
    const commission = await imposeBreachDebt(db, admin, organizationId, { initiativeId: exempt.id, reason: 'EXEMPT_PURPOSE_MISUSE', amountCents: 2_420, explanation: EXPLANATION, knownDebts: 0 }, new Date(Date.now() + 1), undefined, { invoicing: INVOICING });
    expect(commission).toMatchObject({ kind: 'COMMISSION', invoice: 'ISSUED' });

    // El justificante: lo lee quien firma por la entidad, solo de una penalización suya.
    expect(await loadBreachReceiptRow(db, director, organizationId, debt.id)).toMatchObject({ id: debt.id, breachReason: 'OTHER_BREACH', breachExplanation: EXPLANATION, originalCents: 50_000, initiative: { title: initiative.title } });
    expect(await loadBreachReceiptRow(db, director, organizationId, commission.debtId)).toBeNull();
    const other = await team();
    await expect(loadBreachReceiptRow(db, other.director, organizationId, debt.id)).rejects.toBeInstanceOf(TenantAccessError);
    expect(await loadBreachReceiptRow(db, other.director, other.organization.id, debt.id)).toBeNull();

    // El panel la enseña con su tipo, su motivo y su explicación; la comisión, con su factura.
    const view = await loadCampaignPayouts(db, SECRET, director, organizationId);
    expect(view.debts.debts.find((row) => row.id === debt.id)).toMatchObject({ invoiced: false, invoiceId: null, breach: { kind: 'PENALTY', reason: 'OTHER_BREACH', explanation: EXPLANATION } });
    expect(view.debts.debts.find((row) => row.id === commission.debtId)).toMatchObject({ invoiced: true, invoiceId: expect.any(Number), breach: { kind: 'COMMISSION', reason: 'EXEMPT_PURPOSE_MISUSE' } });

    const bi = async () => {
      const facts = await loadBiFacts(db, await loadGlobalRules(db));
      const rowOf = (id: number) => {
        const row = facts.initiatives.find((candidate) => candidate.id === id);
        return row ? buildBiInitiativeRow(row) : undefined;
      };
      return { row: rowOf(initiative.id), exemptRow: rowOf(exempt.id), entity: calculateRealRevenueFromLedger(facts.ledgerBalancesByOrganization.get(organizationId) ?? []) };
    };
    const before = await bi();
    const commissionBase = splitVatIncluded(2_420).baseCents;
    expect(before.entity).toMatchObject({ penaltiesCents: 50_000, sourcesTotalCents: commissionBase, netRevenueCents: commissionBase + 50_000 });
    // La fila de la iniciativa de la penalización: solo la penalización (la comisión es de la campaña al 0 %), en su propio campo y sin contar para el 🚨.
    expect(before.row).toMatchObject({ netRevenueCents: 50_000, penaltiesCents: 50_000, sunkCostsCents: 0, isNegativeReturnAlert: false });
    expect(before.exemptRow).toMatchObject({ sourcesCents: { bracketFeeCents: commissionBase }, netRevenueCents: commissionBase, isNegativeReturnAlert: false });

    // Perdonar parte de la penalización deshace su ingreso, sin IVA ni rectificativa.
    const { actor: adjuster } = await verifiedSuperadmin(db, new Date(), 'debt.adjust');
    await adjustEntityDebt(db, adjuster, debt.id, { action: 'REDUCE', reason: 'AGREEMENT', amountCents: 20_000, expectedOutstandingCents: 50_000, explanation: 'Acordado con la Presidencia tras revisar lo ocurrido.' }, new Date(), undefined, { invoicing: INVOICING });
    const forgiven = await db.entityDebtMovement.findFirstOrThrow({ where: { debtId: debt.id, kind: 'FORGIVEN' } });
    expect(await linesOf(forgiven.journalId!)).toEqual({ 'DEBIT:KORUM_REVENUE_PENALTY': 20_000, 'CREDIT:ORG_BREACH_RECEIVABLE': 20_000 });
    expect(await db.invoice.count({ where: { entityDebtId: debt.id } })).toBe(0);
    const after = await bi();
    expect(after.entity.penaltiesCents).toBe(30_000);
    expect(after.entity.netRevenueCents).toBe(before.entity.netRevenueCents - 20_000);
    expect(after.row?.netRevenueCents).toBe(30_000);
    await checkBreachDebts(db, new Date());
    expect(await breachAlert(organizationId)).toBeNull();

    // Dejar de reclamar la comisión entera: KORUM pierde también su IVA ya facturado, pero no es un precio mal puesto y la fila de la campaña al 0 % no enciende
    // el 🚨 (Sprint 5.20c3, revisión extra).
    await adjustEntityDebt(db, adjuster, commission.debtId, { action: 'REDUCE', reason: 'UNPAID_WRITE_OFF', amountCents: 2_420, expectedOutstandingCents: 2_420, explanation: 'La entidad no paga y KORUM deja de reclamar la comisión.' }, new Date(), undefined, { invoicing: INVOICING });
    const writtenOff = await bi();
    expect(writtenOff.exemptRow).toMatchObject({ netRevenueCents: commissionBase - 2_420, sunkCostsCents: 2_420, isNegativeReturnAlert: false, tariffFixApplies: false });
    await checkBreachDebts(db, new Date());
    expect(await breachAlert(organizationId)).toBeNull();
  });

  it('una iniciativa cancelada con una penalización tiene su fila en el BI; una cancelada sin deuda ni cargo, no (revisión extra del 5.20c3)', async () => {
    const { organization } = await team();
    const organizationId = organization.id;
    const cancelled = await createInitiative(db, organizationId, { status: 'CANCELLED', format: 'BUDGET', goalCents: 100_000, raisedCents: 0, title: 'Excursión a la granja escuela' });
    const plain = await createInitiative(db, organizationId, { status: 'CANCELLED', format: 'BUDGET', goalCents: 100_000, raisedCents: 0, title: 'Excursión a la granja escuela' });
    const { actor: admin } = await verifiedSuperadmin(db, new Date(), 'debt.breach');
    await imposeBreachDebt(db, admin, organizationId, { initiativeId: cancelled.id, reason: 'OTHER_BREACH', amountCents: 10_000, explanation: EXPLANATION, knownDebts: 0 }, new Date(), undefined, { invoicing: INVOICING });
    const facts = await loadBiFacts(db, await loadGlobalRules(db));
    const row = facts.initiatives.find((candidate) => candidate.id === cancelled.id);
    expect(row).toBeDefined();
    expect(buildBiInitiativeRow(row!)).toMatchObject({ netRevenueCents: 10_000, penaltiesCents: 10_000, pricingNetCents: 0, isNegativeReturnAlert: false });
    expect(facts.initiatives.some((candidate) => candidate.id === plain.id)).toBe(false);
  });

  it('la base no deja una deuda con un asiento que no es el suyo, ni un motivo con otro tipo, ni cambiar sus datos, ni cambiar de deuda una factura emitida', async () => {
    const { organization } = await team();
    const organizationId = organization.id;
    const initiative = await closedInitiative(organizationId, 100_000, EXEMPT);
    const { actor: admin } = await verifiedSuperadmin(db, new Date(), 'debt.breach');
    const outcome = await imposeBreachDebt(db, admin, organizationId, { initiativeId: initiative.id, reason: 'EXEMPT_PURPOSE_MISUSE', amountCents: 1_210, explanation: EXPLANATION, knownDebts: 0 }, new Date(), undefined, { invoicing: INVOICING });
    const debt = await db.entityDebt.findUniqueOrThrow({ where: { id: outcome.debtId } });
    // Un asiento de otra clase (aquí, el del ajuste de otra deuda no sirve: se usa uno de cobro inventado que no es de una deuda por incumplimiento).
    const { journal: foreign } = await postJournal(db, {
      idempotencyKey: uniqueId('pago-ajeno'),
      kind: 'ENTITY_DEBT_ADJUSTMENT',
      description: 'Asiento ajeno para la prueba',
      organizationId,
      initiativeId: initiative.id,
      occurredAt: new Date(),
      lines: [
        { account: 'ORG_DEBT_WRITE_OFFS', direction: 'DEBIT', amountCents: 100, organizationId },
        { account: 'ORG_BREACH_RECEIVABLE', direction: 'CREDIT', amountCents: 100, organizationId }
      ]
    });
    const now = new Date();
    await expect(
      db.entityDebt.create({
        data: { organizationId, initiativeId: initiative.id, origin: 'BREACH', originalCents: 100, outstandingCents: 100, noticeAt: now, dueAt: now, originalDueAt: now, originalFullCollectionAt: now, breachKind: 'PENALTY', breachReason: 'OTHER_BREACH', breachExplanation: EXPLANATION, breachJournalId: foreign.id }
      })
    ).rejects.toThrow(/no es de su asiento/);
    await expect(db.entityDebt.update({ where: { id: debt.id }, data: { breachExplanation: `${EXPLANATION} Cambiada.` } })).rejects.toThrow(/no se edita/);
    await expect(db.entityDebt.update({ where: { id: debt.id }, data: { breachKind: 'PENALTY' } })).rejects.toThrow(/no se edita/);
    // Cada motivo, su tipo (decisión 214): con su propio asiento, la base tampoco deja otro incumplimiento como comisión ni la campaña al 0 % como penalización.
    // Cada intento va en una transacción que se deshace, con su asiento.
    const due = new Date(now.getTime() + 15 * DAY);
    for (const [breachReason, breachKind, breachCapCents] of [
      ['OTHER_BREACH', 'COMMISSION', null],
      ['EXEMPT_PURPOSE_MISUSE', 'PENALTY', 5_000]
    ] as const) {
      await expect(
        db.$transaction(async (tx) => {
          const { journal } = await postJournal(tx as unknown as Db, { idempotencyKey: uniqueId('breach-pareja'), kind: 'ENTITY_BREACH_DEBT', description: 'Pareja prohibida', organizationId, initiativeId: initiative.id, occurredAt: now, lines: breachDebtLines({ kind: breachKind, organizationId, amountCents: 300 }) });
          await tx.entityDebt.create({
            data: { organizationId, initiativeId: initiative.id, origin: 'BREACH', originalCents: 300, outstandingCents: 300, noticeAt: now, dueAt: due, originalDueAt: due, originalFullCollectionAt: new Date(now.getTime() + 60 * DAY), breachKind, breachReason, breachExplanation: EXPLANATION, breachJournalId: journal.id, breachCapCents }
          });
        })
      ).rejects.toThrow(/EntityDebt_breach_check/);
    }
    // N80: cada tipo, su cuenta de ingreso. Una comisión con el asiento de una penalización, una comisión sin su cuota de IVA, una penalización con IVA o un
    // asiento con otra cuenta no pasan, aunque el asiento sea de la entidad y cargue lo que debe.
    const wrongLines: Array<['COMMISSION' | 'PENALTY', JournalLine[]]> = [
      ['COMMISSION', breachDebtLines({ kind: 'PENALTY', organizationId, amountCents: 1_210 })],
      ['COMMISSION', [{ account: 'ORG_BREACH_RECEIVABLE', direction: 'DEBIT', amountCents: 1_210 }, { account: 'KORUM_REVENUE_BRACKET', direction: 'CREDIT', amountCents: 1_210 }]],
      ['PENALTY', breachDebtLines({ kind: 'COMMISSION', organizationId, amountCents: 1_210 })],
      ['PENALTY', [{ account: 'ORG_BREACH_RECEIVABLE', direction: 'DEBIT', amountCents: 1_210 }, { account: 'KORUM_REVENUE_PENALTY', direction: 'CREDIT', amountCents: 1_110 }, { account: 'ORG_DEBT_WRITE_OFFS', direction: 'CREDIT', amountCents: 100 }]]
    ];
    for (const [breachKind, lines] of wrongLines) {
      const breachReason = breachKind === 'COMMISSION' ? 'EXEMPT_PURPOSE_MISUSE' : 'OTHER_BREACH';
      await expect(
        db.$transaction(async (tx) => {
          const { journal } = await postJournal(tx as unknown as Db, { idempotencyKey: uniqueId('breach-cuenta'), kind: 'ENTITY_BREACH_DEBT', description: 'Cuenta de ingreso equivocada', organizationId, initiativeId: initiative.id, occurredAt: now, lines: lines.map((line) => ({ ...line, organizationId })) });
          await tx.entityDebt.create({
            data: { organizationId, initiativeId: initiative.id, origin: 'BREACH', originalCents: 1_210, outstandingCents: 1_210, noticeAt: now, dueAt: due, originalDueAt: due, originalFullCollectionAt: new Date(now.getTime() + 60 * DAY), breachKind, breachReason, breachExplanation: EXPLANATION, breachJournalId: journal.id, breachCapCents: breachKind === 'COMMISSION' ? 5_000 : null }
          });
        })
      ).rejects.toThrow(/cuenta de ingreso de su tipo/);
    }
    // Una deuda que no es por incumplimiento tampoco guarda un tope: sin motivo, la comparación ya no da NULL y la regla no la deja pasar (primera revisión
    // del 5.20c3). Con los triggers en modo réplica, que también apagan las claves foráneas, solo responde la regla.
    await expect(
      db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`);
        await tx.$executeRawUnsafe(
          `INSERT INTO ${table('EntityDebt')} ("organizationId", "origin", "entityRefundChargeId", "initiativeId", "originalCents", "outstandingCents", "noticeAt", "dueAt", "originalDueAt", "originalFullCollectionAt", "breachCapCents", "updatedAt")
           VALUES ($1, 'REFUND_CHARGE', 2000000000, $2, 300, 300, $3, $4, $4, $5, 5000, $3)`,
          organizationId,
          initiative.id,
          now,
          due,
          new Date(now.getTime() + 60 * DAY)
        );
      })
    ).rejects.toThrow(/EntityDebt_breach_check/);
    const invoice = await db.invoice.findFirstOrThrow({ where: { entityDebtId: debt.id } });
    const otherDebt = await imposeBreachDebt(db, admin, organizationId, { initiativeId: initiative.id, reason: 'EXEMPT_PURPOSE_MISUSE', amountCents: 1_210, explanation: EXPLANATION, knownDebts: 1 }, new Date(Date.now() + 5), undefined, { invoicing: INVOICING });
    await expect(db.invoice.update({ where: { id: invoice.id }, data: { entityDebtId: otherDebt.debtId } })).rejects.toThrow(/ya está emitida/);
    // El asiento ajeno deja el libro distinto de las deudas: la conciliación lo ve (se cuadra con otro asiento que lo deshace).
    await checkBreachDebts(db, new Date());
    expect(await breachAlert(organizationId)).toMatchObject({ severity: 'CRITICAL', detailJson: expect.objectContaining({ kind: 'BREACH_DEBT_MISMATCH' }) });
    await postJournal(db, {
      idempotencyKey: uniqueId('pago-ajeno-deshecho'),
      kind: 'ENTITY_DEBT_ADJUSTMENT',
      description: 'Deshace el asiento ajeno de la prueba',
      organizationId,
      initiativeId: initiative.id,
      occurredAt: new Date(),
      lines: [
        { account: 'ORG_BREACH_RECEIVABLE', direction: 'DEBIT', amountCents: 100, organizationId },
        { account: 'ORG_DEBT_WRITE_OFFS', direction: 'CREDIT', amountCents: 100, organizationId }
      ]
    });
    await checkBreachDebts(db, new Date());
    expect(await breachAlert(organizationId)).toBeNull();
  });
});

describe('QA-PAY28 · se cobra como las demás deudas y la conciliación la vigila', () => {
  it('una liquidación la descuenta en su asiento, desde su propia cuenta; un asiento sin su deuda abre la alerta crítica', async () => {
    const { organization, director } = await team();
    const organizationId = organization.id;
    const closed = await closedInitiative(organizationId, 100_000);
    const { actor: admin } = await verifiedSuperadmin(db, new Date(), 'debt.breach');
    const penalty = await imposeBreachDebt(db, admin, organizationId, { initiativeId: closed.id, reason: 'OTHER_BREACH', amountCents: 5_000, explanation: EXPLANATION, knownDebts: 0 }, new Date());
    const campaign = await reachedCampaign(organizationId, [10_000, 10_000]);
    const now = new Date();
    // En plazo y por debajo del importe pequeño (100 €): entera.
    const { payout, figures } = await signedPayout(organizationId, campaign.id, director.userId, now);
    expect(figures).toMatchObject({ netPaidCents: 19_700 - 5_000, debt: { collectedCents: 5_000 } });
    expect(await approvePayout(db, payout.id, SECRET, now)).toMatchObject({ approved: true });
    const approval = await db.ledgerJournal.findFirstOrThrow({ where: { payoutId: payout.id, kind: 'PAYOUT_APPROVAL' } });
    expect(await linesOf(approval.id)).toMatchObject({ 'CREDIT:ORG_BREACH_RECEIVABLE': 5_000, 'CREDIT:ORG_PAYABLE': 19_700 - 5_000 });
    expect(await db.entityDebtMovement.findFirstOrThrow({ where: { debtId: penalty.debtId, payoutId: payout.id } })).toMatchObject({ kind: 'PAYOUT_COLLECTION', amountCents: 5_000, journalId: approval.id });
    expect((await db.entityDebt.findUniqueOrThrow({ where: { id: penalty.debtId } })).settledAt).not.toBeNull();
    expect(await executeApprovedPayout(db, mock, payout.id, now)).toMatchObject({ status: 'EXECUTED', doneCents: 19_700 - 5_000 });
    await checkBreachDebts(db, new Date());
    expect(await breachAlert(organizationId)).toBeNull();

    // Un asiento de deuda por incumplimiento sin su deuda: lo que dice el libro y lo que nació no cuadran con las deudas. Se prueba en una transacción que se deshace.
    const rollback = new Error('deshacer la prueba');
    await expect(
      db.$transaction(async (tx) => {
        await postJournal(tx as unknown as Db, { idempotencyKey: uniqueId('breach-sin-deuda'), kind: 'ENTITY_BREACH_DEBT', description: 'Sin deuda', organizationId, initiativeId: closed.id, occurredAt: new Date(), lines: breachDebtLines({ kind: 'PENALTY', organizationId, amountCents: 700 }) });
        expect(await checkBreachDebts(tx as unknown as Db, new Date())).toBeGreaterThanOrEqual(1);
        const alert = await tx.opsAlert.findFirstOrThrow({ where: { dedupeKey: `RECONCILIATION_MISMATCH:BREACH_DEBTS:${organizationId}`, status: 'OPEN' } });
        expect(alert).toMatchObject({ severity: 'CRITICAL', detailJson: { kind: 'BREACH_DEBT_MISMATCH', ledgerCents: 700, debtsOutstandingCents: 0, bornCents: 5_700, debtsOriginalCents: 5_000 } });
        throw rollback;
      })
    ).rejects.toBe(rollback);
    expect(await breachAlert(organizationId)).toBeNull();
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it('se paga desde el panel (pedido KE) desde su propia cuenta, la comisión y la penalización a la vez; un contracargo de ese pago la deja como estaba', async () => {
    const { organization, director } = await team();
    const organizationId = organization.id;
    const { actor: admin } = await verifiedSuperadmin(db, new Date(), 'debt.breach');
    const penalty = await imposeBreachDebt(db, admin, organizationId, { initiativeId: (await closedInitiative(organizationId, 100_000)).id, reason: 'OTHER_BREACH', amountCents: 3_000, explanation: EXPLANATION, knownDebts: 0 }, new Date());
    const commission = await imposeBreachDebt(db, admin, organizationId, { initiativeId: (await closedInitiative(organizationId, 100_000, EXEMPT)).id, reason: 'EXEMPT_PURPOSE_MISUSE', amountCents: 1_210, explanation: EXPLANATION, knownDebts: 0 }, new Date(Date.now() + 1), undefined, { invoicing: INVOICING });
    const total = 3_000 + 1_210;

    // Las dos de una vez, de la más antigua a la más nueva.
    const started = await startDebtPayment({ db, provider: mock, hmacSecret: SECRET }, director, organizationId, { payload: { debtId: null, amountCents: total, method: 'CARD', shownDebtIds: [penalty.debtId, commission.debtId] }, locale: 'es', ip: '10.0.0.9' });
    if (started.status !== 'REDIRECT') throw new Error(`El pago no arrancó: ${started.status}`);
    const order = /pedido=(KE[0-9A-F]{16})/.exec(started.url)?.[1];
    if (!order) throw new Error(`Sin pedido en ${started.url}`);
    const notify = (kind: 'PAYMENT' | 'CHARGEBACK', at: Date) => {
      const { rawBody, contentType } = mock.buildNotification({ kind, order, amountCents: total, bankDateTime: formatBankDateTime(at) });
      return handlePaymentWebhook(db, mock, rawBody, contentType, at);
    };
    expect(await notify('PAYMENT', new Date())).toMatchObject({ status: 200, outcome: 'PROCESSED' });
    const payin = await db.ledgerJournal.findFirstOrThrow({ where: { paycometReference: order, kind: 'ENTITY_DEBT_PAYMENT' } });
    expect(await linesOf(payin.id)).toEqual({ 'DEBIT:PSP_CLEARING': total, 'CREDIT:ORG_BREACH_RECEIVABLE': total });
    for (const debtId of [penalty.debtId, commission.debtId]) expect(await db.entityDebt.findUniqueOrThrow({ where: { id: debtId } })).toMatchObject({ outstandingCents: 0, settledAt: expect.any(Date) });
    expect((await getAccountBalance(db, 'ORG_BREACH_RECEIVABLE', { organizationId })).balanceCents).toBe(0);
    await checkBreachDebts(db, new Date());
    expect(await breachAlert(organizationId)).toBeNull();
    // La vuelta del pago dice si lo pagado lleva IVA: la comisión, en su factura; la penalización, ninguno (decisión 214).
    expect(await loadDebtPaymentResult(db, director, organizationId, order)).toMatchObject({ status: 'COMPLETED', appliedCents: total, outstandingCents: 0, paid: ['COMMISSION', 'PENALTY'] });
    // Ya pagadas, el panel sigue enseñando su factura o su justificante (revisión extra del 5.20c3).
    const closed = (await loadCampaignPayouts(db, SECRET, director, organizationId)).debts;
    expect(closed.debts).toHaveLength(0);
    expect(closed.closedBreaches).toEqual([
      expect.objectContaining({ id: commission.debtId, kind: 'COMMISSION', originalCents: 1_210, invoiceId: expect.any(Number), invoiceNumber: expect.stringMatching(/^FAC-/) }),
      expect.objectContaining({ id: penalty.debtId, kind: 'PENALTY', originalCents: 3_000, invoiceId: null })
    ]);

    // El banco lo devuelve: las dos deudas vuelven a como estaban, con su plazo, y la conciliación sigue cuadrando.
    expect(await notify('CHARGEBACK', new Date(Date.now() + 60_000))).toMatchObject({ status: 200, outcome: 'PROCESSED' });
    const chargeback = await db.ledgerJournal.findFirstOrThrow({ where: { paycometReference: order, kind: 'ENTITY_DEBT_PAYMENT_CHARGEBACK' } });
    expect(await linesOf(chargeback.id)).toEqual({ 'DEBIT:ORG_BREACH_RECEIVABLE': total, 'CREDIT:PSP_CLEARING': total });
    expect(await db.entityDebt.findUniqueOrThrow({ where: { id: penalty.debtId } })).toMatchObject({ outstandingCents: 3_000, settledAt: null });
    expect(await db.entityDebt.findUniqueOrThrow({ where: { id: commission.debtId } })).toMatchObject({ outstandingCents: 1_210, settledAt: null });
    expect((await getAccountBalance(db, 'ORG_BREACH_RECEIVABLE', { organizationId })).balanceCents).toBe(total);
    await checkBreachDebts(db, new Date());
    expect(await breachAlert(organizationId)).toBeNull();
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });
});

describe('QA-PAY28 · una campaña al 0 % nunca paga deudas (decisión 211) y la consola ve sus liquidaciones (N32)', () => {
  it('ni por etapas, ni con «Descontad toda la deuda», ni en la entrega automática; la base tampoco lo deja; la consola ve quién confirmó el destino', async () => {
    const { organization, director } = await team();
    const organizationId = organization.id;
    // Una penalización de hace 20 días: con 15 días de plazo, hoy está vencida.
    const past = new Date(Date.now() - 20 * DAY);
    const closed = await closedInitiative(organizationId, 100_000);
    const { actor: pastAdmin } = await verifiedSuperadmin(db, past, 'debt.breach');
    const overdue = await imposeBreachDebt(db, pastAdmin, organizationId, { initiativeId: closed.id, reason: 'OTHER_BREACH', amountCents: 15_000, explanation: EXPLANATION, knownDebts: 0 }, past);
    expect(await setDebtFullDeduction(db, director, organizationId, { on: true })).toEqual({ status: 'SAVED', on: true });
    const now = new Date();

    // Una campaña normal pagaría toda la deuda; una al 0 %, nada.
    const normal = await reachedCampaign(organizationId, [10_000, 10_000]);
    expect((await payoutFiguresWithCharge(db, normal, now)).figures).toMatchObject({ netPaidCents: 19_700 - 15_000, debt: { collectedCents: 15_000 } });
    const exempt = await reachedCampaign(organizationId, [10_000, 10_000], EXEMPT);
    const exemptFigures = (await payoutFiguresWithCharge(db, exempt, now)).figures;
    expect(exemptFigures.debt.collectedCents).toBe(0);
    expect(exemptFigures.netPaidCents).toBe(20_000 - 100);
    // La base no deja escribir lo descontado en una liquidación suya.
    await expect(
      db.escrowPayout.create({ data: { purposeConfirmedAt: now, organizationId, initiativeId: exempt.id, destinationType: 'ORGANIZATION', beneficiaryName: 'Entidad', netPaidCents: exemptFigures.netPaidCents - 100, korumFeeSettledCents: exemptFigures.korumFeeSettledCents, debtCollectedCents: 100 } })
    ).rejects.toThrow(/KORUM_EXEMPT_NO_DEBT/);
    const { payout } = await signedPayout(organizationId, exempt.id, director.userId, now);
    // Pedida y sin aprobar, no descuenta deuda: no impide quitar ni volver a poner «Descontad toda la deuda» y el panel no la da por pendiente (revisión extra del 5.20c3).
    expect((await loadCampaignPayouts(db, SECRET, director, organizationId, now)).debts.payoutPending).toBe(false);
    expect(await setDebtFullDeduction(db, director, organizationId, { on: false })).toEqual({ status: 'SAVED', on: false });
    expect(await setDebtFullDeduction(db, director, organizationId, { on: true })).toEqual({ status: 'SAVED', on: true });
    // Tampoco la de una campaña que ya no está conseguida (devuelta tras una suspensión): no se puede aprobar y el panel no la enseña (revisión extra del 5.20c3).
    const stale = await reachedCampaign(organizationId, [30_000]);
    await signedPayout(organizationId, stale.id, director.userId, now);
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`);
      await tx.$executeRawUnsafe(`UPDATE ${table('Initiative')} SET "status" = 'REFUNDED' WHERE id = $1`, stale.id);
    });
    expect((await loadCampaignPayouts(db, SECRET, director, organizationId, now)).debts.payoutPending).toBe(false);
    expect(await setDebtFullDeduction(db, director, organizationId, { on: false })).toEqual({ status: 'SAVED', on: false });
    expect(await setDebtFullDeduction(db, director, organizationId, { on: true })).toEqual({ status: 'SAVED', on: true });
    expect(await approvePayout(db, payout.id, SECRET, now)).toMatchObject({ approved: true });
    const approval = await db.ledgerJournal.findFirstOrThrow({ where: { payoutId: payout.id, kind: 'PAYOUT_APPROVAL' } });
    expect(Object.keys(await linesOf(approval.id)).some((key) => key.endsWith('_RECEIVABLE'))).toBe(false);
    expect(await executeApprovedPayout(db, mock, payout.id, now)).toMatchObject({ status: 'EXECUTED', doneCents: 20_000 - 100 });

    // La entrega automática del día 85 de otra campaña al 0 % tampoco descuenta nada.
    const automatic = await reachedCampaign(organizationId, [8_000], EXEMPT, AUTO_DELIVERY_DAY + 1);
    expect(await deliverCampaignAutomatically(db, mock, automatic.id, { secret: SECRET })).toMatchObject({ status: 'EXECUTED', automatic: true });
    expect(await db.escrowPayout.findUniqueOrThrow({ where: { initiativeId: automatic.id } })).toMatchObject({ debtCollectedCents: 0, netPaidCents: 8_000 - 100 });
    expect(await db.entityDebt.findUniqueOrThrow({ where: { id: overdue.debtId } })).toMatchObject({ outstandingCents: 15_000, settledAt: null });

    // Si el dinero no fue a lo declarado, KORUM pone la deuda; la consola ve cada liquidación con quién confirmó el destino o si salió sola, y sus deudas.
    const { actor: admin } = await verifiedSuperadmin(db, new Date(), 'debt.breach');
    const misuse = await imposeBreachDebt(db, admin, organizationId, { initiativeId: exempt.id, reason: 'EXEMPT_PURPOSE_MISUSE', amountCents: 100, explanation: EXPLANATION, knownDebts: 0 }, new Date(), undefined, { invoicing: INVOICING });
    const consoleView = await getConsoleExemptReviews(db, await superadminSession());
    expect(consoleView.payouts.find((row) => row.payoutId === payout.id)).toMatchObject({
      initiativeId: exempt.id,
      organizationId,
      purposeType: 'NGO_DONATION',
      payeeName: 'Banco de Alimentos',
      sealed: false,
      netPaidCents: 20_000 - 100,
      status: 'EXECUTED',
      confirmation: { kind: 'CONFIRMED', role: 'DIRECTOR' },
      breachDebts: [{ reference: misuse.reference, kind: 'COMMISSION', originalCents: 100, outstandingCents: 100 }]
    });
    expect(consoleView.payouts.find((row) => row.initiativeId === automatic.id)).toMatchObject({ confirmation: { kind: 'AUTOMATIC' }, breachDebts: [] });
    // Una campaña normal no sale en la lista.
    expect(consoleView.payouts.some((row) => row.initiativeId === normal.id)).toBe(false);
    await expect(getConsoleExemptReviews(db, director)).rejects.toBeInstanceOf(TenantAccessError);
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it('suspendida solo por una deuda vencida, una campaña al 0 % queda parada: no se pide su liquidación y el día 78 se devuelve; una normal espera', async () => {
    const { organization, director } = await team();
    const organizationId = organization.id;
    const past = new Date(Date.now() - 20 * DAY);
    const closed = await closedInitiative(organizationId, 100_000);
    const { actor: pastAdmin } = await verifiedSuperadmin(db, past, 'debt.breach');
    await imposeBreachDebt(db, pastAdmin, organizationId, { initiativeId: closed.id, reason: 'OTHER_BREACH', amountCents: 2_500, explanation: EXPLANATION, knownDebts: 0 }, past);
    const now = new Date();
    const firstPayinAt = new Date(now.getTime() - 80 * DAY);
    const exempt = await createInitiative(db, organizationId, { status: 'GOAL_REACHED', raisedCents: 0, firstPayinAt, ...EXEMPT });
    const normal = await createInitiative(db, organizationId, { status: 'GOAL_REACHED', raisedCents: 0, firstPayinAt });
    await suspendEntity(db, (await verifiedSuperadmin(db, now, 'organization.suspend')).actor, { organizationId, reason: 'OVERDUE_DEBT', facts: FACTS }, now);
    const suspension = await db.organizationSuspension.findFirstOrThrow({ where: { organizationId, reason: 'OVERDUE_DEBT' } });

    expect(await suspendedOnlyForDebt(db, organizationId, { initiativeId: normal.id }, now)).toBe(true);
    expect(await suspendedOnlyForDebt(db, organizationId, { initiativeId: exempt.id }, now)).toBe(false);
    expect(await findPayoutRequestBlockingSuspension(db, organizationId, normal.id, now)).toBeNull();
    expect(await findPayoutRequestBlockingSuspension(db, organizationId, exempt.id, now)).toMatchObject({ id: suspension.id });
    const attempt = requestCampaignPayout(db, { secret: SECRET }, director, organizationId, { initiativeId: exempt.id, invoiceFileId: null, purposeConfirmed: true }, now);
    await expect(attempt).rejects.toBeInstanceOf(TenantAccessError);
    await expect(attempt).rejects.toMatchObject({ reason: 'ENTITY_SUSPENDED' });
    expect(await db.escrowPayout.count({ where: { initiativeId: exempt.id } })).toBe(0);
    // El panel no ofrece pedirla: la tarjeta de la campaña al 0 % lo dice con su bloqueo, y la normal no lo lleva (auditoría financiera del 5.20c3).
    const view = await loadCampaignPayouts(db, SECRET, director, organizationId, now);
    expect(view.debts.suspendedForDebt).toBe(true);
    expect(view.ready.find((card) => card.id === exempt.id)?.blockers).toContain('EXEMPT_SUSPENDED');
    expect(view.ready.find((card) => card.id === exempt.id)?.autoDeliveryAt).toBeNull();
    expect(view.ready.find((card) => card.id === normal.id)?.blockers).not.toContain('EXEMPT_SUSPENDED');
    // Parada, tampoco anuncia el plazo de 90 días; la normal sí. Las reglas de la deuda son las de la entidad, aunque la primera tarjeta sea la campaña al 0 %,
    // que no paga deudas (revisión extra del 5.20c3).
    expect(view.ready.find((card) => card.id === exempt.id)?.window).toBeNull();
    expect(view.ready.find((card) => card.id === normal.id)?.window).not.toBeNull();
    expect(view.ready[0]?.id).toBe(exempt.id);
    expect(view.debts.rules).toEqual(RULES);

    await runEntityLifecycle(db, now, 1_000);
    expect(await db.suspensionFundsDecision.findUniqueOrThrow({ where: { suspensionId_initiativeId: { suspensionId: suspension.id, initiativeId: exempt.id } } })).toMatchObject({ choice: 'REFUND', decidedById: null });
    expect((await db.initiative.findUniqueOrThrow({ where: { id: exempt.id } })).status).not.toBe('GOAL_REACHED');
    expect((await db.initiative.findUniqueOrThrow({ where: { id: normal.id } })).status).toBe('GOAL_REACHED');
    expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `SUSPENDED_FUNDS_WINDOW:${suspension.id}:${normal.id}` } })).toMatchObject({ status: 'OPEN', detailJson: expect.objectContaining({ debtOnly: 1 }) });
  });
});
