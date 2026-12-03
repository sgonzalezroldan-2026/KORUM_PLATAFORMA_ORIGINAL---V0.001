import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptedTermsFor } from './payment-terms';
import { signPaymentSimulator } from '@/core/checkout/checkout-rules';
import { reserveInitiativeQuotas } from '@/core/finance/quota-reservation';
import { campaignExpiryHandler } from '@/core/jobs/handlers/campaign-expiry';
import { massRefundHandler } from '@/core/jobs/handlers/mass-refund';
import { raiseAlert, resolveAlert } from '@/core/jobs/ops-alerts';
import type { JobDeps } from '@/core/jobs/job-types';
import { SuperadminRequiredError } from '@/core/security/superadmin-guard';
import { madridIsoDate } from '@/core/studio/studio-draft';
import { openGateSession, setGatePin } from '@/core/ticketing/gate-session.service';
import { buildPassQrPayload, signPassView } from '@/core/ticketing/qr-signature';
import { redeemVouchers } from '@/core/ticketing/voucher-redemption.service';
import { reserveVouchers } from '@/core/ticketing/voucher-reservation.service';
import type { LedgerAccount } from '@/generated/prisma/enums';
import type { KorumPrismaClient } from '@/lib/prisma';
import type { SessionActor } from '@/repositories/tenant-guard';
import { resolveOpsAlertById } from '@/services/admin/console-alerts.service';
import { HeldRefundReviewInputError, loadHeldRefunds, reviewHeldRefund } from '@/services/admin/held-refunds.service';
import { settleSimulatedPayment } from '@/services/checkout/payment-simulator';
import { MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { executePartialRefund, holdPartialRefundForReview } from '@/services/payments/partial-refunds';
import { resolveUnknownPartialRefund } from '@/services/payments/manual-resolutions';
import { approveRefundInTx } from '@/services/payments/payment-reversals';
import { inTransaction } from '@/lib/db';
import { handlePaymentWebhook } from '@/services/payments/paycomet-webhook.service';
import type { PaymentProvider } from '@/services/payments/payment-provider';
import { payoutBlockers } from '@/services/payouts/payout-readiness';
import { cancelPledge, startPledge, type PledgeStart } from '@/services/pledges/pledge.service';
import { invalidateSettingsCache } from '@/services/settings/settings.service';
import { claimVoucherRefund } from '@/services/ticketing/voucher-refund.service';
import { changeVoucherDates } from '@/services/ticketing/voucher-sale.service';
import { createInitiative, createOrganization, createTestClient, createUser, TEST_HMAC_SECRET, TEST_KEYRING, testJobDeps, uniqueId, verifiedSuperadmin } from './test-database';

/**
 * QA-PAY23 (Sprint 5.19c, N27, decisión 156) · Devoluciones parciales retenidas por un contracargo, contra PostgreSQL real:
 *
 * - La retenida no se envía sola y el aviso de PAYCOMET queda pendiente sin asentarse; mientras tanto, la campaña no se liquida.
 * - Anularla deja su contra-asiento, devuelve a la campaña lo recaudado, lo vendido y el pase y, en la misma transacción, asienta el aviso por el camino de siempre.
 * - Si el aviso no se puede asentar, no cambia nada. Con un aviso pendiente no se libera (devolvería dos veces).
 * - Liberarla la envía una sola vez; la base solo deja salir de `ON_HOLD` con la marca de la revisión, y una anulada no cambia nunca.
 * - Todo con el Super-Admin verificado y su auditoría; la alerta se cierra con la revisión, no con el botón de siempre.
 */

const secrets = { accountCode: 'KORUMOCK', terminal: '1', password: 'contraseña-de-integración-retenidas' };
const QR_SECRET = 'secreto-de-integracion-de-los-pases-qr-retenidas-0001';
const PIN_SECRET = 'secreto-de-integracion-del-puesto-retenidas-01234567';
const DAY = 86_400_000;
const NOTE = 'Revisado con PAYCOMET: el banco retiró el cobro entero.';
let db: KorumPrismaClient;
let mock: MockPaycometProvider;
let jobDeps: JobDeps;
let terms: Awaited<ReturnType<typeof acceptedTermsFor>>;
const created: string[] = [];

async function setHuchaMode(mode: 'PLEDGE' | 'DISABLED'): Promise<void> {
  await db.platformSetting.upsert({ where: { key: 'hucha.mode' }, create: { key: 'hucha.mode', valueJson: mode }, update: { valueJson: mode } });
  invalidateSettingsCache('hucha.mode');
}

beforeAll(async () => {
  db = createTestClient();
  mock = new MockPaycometProvider({ secrets });
  jobDeps = { ...testJobDeps(), paymentProvider: async () => mock, invoicingProvider: () => { throw new Error('sin facturación'); }, refundOriginalIp: async () => '10.0.0.1' };
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
  await setHuchaMode('PLEDGE');
  terms = await acceptedTermsFor(db, 'PLEDGE');
});

afterAll(async () => {
  await db.walletSubscription.updateMany({ where: { organizationId: { in: created }, status: { in: ['PENDING', 'ACTIVE', 'PAUSED'] } }, data: { status: 'CANCELLED' } });
  await db.outboxMessage.deleteMany({ where: { organizationId: { in: created }, status: 'PENDING' } });
  await db.opsAlert.updateMany({ where: { organizationId: { in: created }, status: 'OPEN' }, data: { status: 'RESOLVED', resolvedAt: new Date() } });
  await db.platformSetting.deleteMany({ where: { key: 'hucha.mode' } });
  invalidateSettingsCache('hucha.mode');
  await db.$disconnect();
});

const actorFor = (userId: string, organizationId: string, role: 'DIRECTOR' | 'COSIGNER'): Extract<SessionActor, { kind: 'user' }> => ({ kind: 'user', userId, isSuperadmin: false, memberships: [{ organizationId, role }], secondFactor: true });

/** Venta de vales de 2 € (gestión 45 cts por compra + 2 %) en una entidad propia, a la venta. */
async function voucherSale(ticketMax = 100) {
  const organization = await createOrganization(db, { customRules: true, paycometSplitId: uniqueId('split'), kybStatus: 'VERIFIED', maintAnnualCapCents: 100_000, voucherFeeFixedCents: 45, voucherFeeBps: 200, ticketFeeFixedCents: 30, ticketFeeBps: 0 });
  created.push(organization.id);
  const director = await createUser(db, { twoFactorEnabled: true });
  await db.organizationMember.create({ data: { organizationId: organization.id, userId: director.id, role: 'DIRECTOR' } });
  const initiative = await createInitiative(db, organization.id, {
    status: 'FUNDRAISING', format: 'TICKETING', category: 'Taquilla', title: 'Fichas de la feria', ticketSubtype: 'VOUCHER', ticketPriceCents: 200, ticketMax, ticketFeeMode: 'ADD',
    goalCents: 20_000, voucherValidUntil: new Date(Date.now() + 40 * DAY), maintFeeCents: 3_000
  });
  await reserveInitiativeQuotas(db, initiative.id);
  return { organization, initiative, director: actorFor(director.id, organization.id, 'DIRECTOR'), sale: { organizationId: organization.id, initiativeId: initiative.id } };
}

const notify = (kind: 'PAYMENT' | 'CHARGEBACK' | 'REFUND', order: string, amountCents: number) => {
  const { rawBody, contentType } = mock.buildNotification({ kind, order, amountCents });
  return handlePaymentWebhook(db, mock, rawBody, contentType, new Date(), { qrSecret: QR_SECRET });
};

/**
 * Compra de 4 vales con uno gastado, la validez acortada y lo no gastado aprobado para devolver (3 vales: 600 de la hucha y 46 de gestión), sin enviar aún. Después
 * llega un contracargo de `chargebackCents` (por defecto, el cobro entero): el aviso no se asienta y la devolución queda retenida.
 */
async function heldVoucherRefund(options: { chargebackCents?: number | null; ticketMax?: number; resell?: number } = {}) {
  const { organization, initiative, sale, director } = await voucherSale(options.ticketMax);
  const reservation = await reserveVouchers(db, { initiativeId: initiative.id, quantity: 4, mode: 'VOUCHERS', buyer: { guestEmail: `${uniqueId('familia')}@pruebas.example` }, paymentMethod: 'BIZUM' });
  expect(await notify('PAYMENT', reservation.paycometOrder, reservation.totalChargedCents)).toEqual({ status: 200, outcome: 'PROCESSED' });
  const pass = await db.ticketPass.findUniqueOrThrow({ where: { contributionId: reservation.contributionId } });
  const { pin } = await setGatePin(db, PIN_SECRET, director, organization.id, initiative.id);
  const opened = await openGateSession(db, PIN_SECRET, { initiativeId: initiative.id, pin, requestMeta: { ipHash: uniqueId('ip') } });
  if (opened.status !== 'OPENED') throw new Error(`No se abrió el puesto: ${opened.status}`);
  const stand: SessionActor = { kind: 'gate', gateSessionId: opened.gateSessionId, organizationId: organization.id, initiativeId: initiative.id };
  await redeemVouchers(db, QR_SECRET, stand, sale, buildPassQrPayload(QR_SECRET, pass.uuid), 1, uniqueId('canje'));
  await db.initiative.update({ where: { id: initiative.id }, data: { closesAt: new Date(Date.now() + 10 * DAY) } });
  await changeVoucherDates(db, director, organization.id, { initiativeId: initiative.id, validDay: madridIsoDate(new Date(Date.now() + 20 * DAY)) });
  const receipt = await claimVoucherRefund(db, QR_SECRET, TEST_HMAC_SECRET, { orgSlug: organization.slug, passUuid: pass.uuid, sig: signPassView(QR_SECRET, pass.uuid) }, { ip: '10.0.0.9' });
  expect(receipt).toMatchObject({ partial: true, refundedCents: 646 });
  expect(await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).toMatchObject({ raisedCents: 200, ticketsSold: 1 });
  // Los vales que se liberaron se vuelven a vender a otra familia.
  if (options.resell) {
    const other = await reserveVouchers(db, { initiativeId: initiative.id, quantity: options.resell, mode: 'VOUCHERS', buyer: { guestEmail: `${uniqueId('familia')}@pruebas.example` }, paymentMethod: 'BIZUM' });
    expect(await notify('PAYMENT', other.paycometOrder, other.totalChargedCents)).toEqual({ status: 200, outcome: 'PROCESSED' });
  }
  if (options.chargebackCents !== null) expect((await notify('CHARGEBACK', reservation.paycometOrder, options.chargebackCents ?? reservation.totalChargedCents)).status).toBe(500);
  return { organization, initiative, reservation, pass, contributionId: reservation.contributionId };
}

/** Saldo natural (abonos menos cargos) de una cuenta en los asientos de un cobro. */
async function netOf(account: LedgerAccount, contributionId: number): Promise<number> {
  const rows = await db.escrowLedgerEntry.groupBy({ by: ['direction'], where: { account, journal: { contributionId } }, _sum: { amountCents: true } });
  const sum = (direction: 'DEBIT' | 'CREDIT') => rows.find((row) => row.direction === direction)?._sum.amountCents ?? 0;
  return sum('CREDIT') - sum('DEBIT');
}

const readiness = async (initiativeId: number, now: Date) => {
  const initiative = await db.initiative.findUniqueOrThrow({ where: { id: initiativeId } });
  const organization = await db.organization.findUniqueOrThrow({ where: { id: initiative.organizationId } });
  return payoutBlockers(db, initiative, organization, { payoutId: null, now });
};

const consoleActor = (userId: string): SessionActor => ({ kind: 'user', userId, isSuperadmin: true, memberships: [], secondFactor: true });

describe('QA-PAY23 · vales: un contracargo de una compra con lo no gastado pendiente de devolver', () => {
  it('queda retenida sin asentar el aviso; la campaña no se liquida; no se libera con el aviso pendiente; anularla lo deshace y asienta el contracargo, una sola vez', async () => {
    const { initiative, reservation, pass, contributionId } = await heldVoucherRefund();
    expect(await db.partialRefund.findUniqueOrThrow({ where: { contributionId } })).toMatchObject({ status: 'ON_HOLD', reviewedAt: null });
    expect(await db.contribution.findUniqueOrThrow({ where: { id: contributionId } })).toMatchObject({ status: 'COMPLETED' });
    const failed = await db.webhookEvent.findMany({ where: { status: 'FAILED', payloadJson: { path: ['Order'], equals: reservation.paycometOrder } } });
    expect(failed).toHaveLength(1);
    // Ni la tarea ni el pase la envían.
    await massRefundHandler({ db, now: new Date(), batchSize: 50, deps: jobDeps });
    expect(mock.calls.filter((call) => call.operation === 'refund' && call.order === reservation.paycometOrder)).toHaveLength(0);
    // Cerrada la venta y pasados los 14 días, la liquidación sigue esperando a la revisión.
    await db.initiative.update({ where: { id: initiative.id }, data: { closesAt: new Date(Date.now() - 60_000) } });
    await campaignExpiryHandler({ db, now: new Date(), batchSize: 50, deps: jobDeps });
    const later = new Date(Date.now() + 15 * DAY);
    expect(await readiness(initiative.id, later)).toContain('REFUND_UNDER_REVIEW');

    // La consola la enseña con su aviso pendiente: liberarla no se puede (devolvería dos veces); anularla, sí.
    const view = (await loadHeldRefunds(db)).find((item) => item.contributionId === contributionId);
    expect(view).toMatchObject({ status: 'ON_HOLD', vouchers: 3, amountCents: 646, escrowCents: 600, outcomes: ['CANCELLED'], blocks: { RELEASED: 'NOTICE_PENDING' }, none: null });
    expect(view?.notices).toEqual([expect.objectContaining({ kind: 'CHARGEBACK', amountCents: reservation.totalChargedCents })]);
    const { admin, actor } = await verifiedSuperadmin(db);
    // La alerta no se cierra con el botón de siempre mientras siga retenida.
    const alert = await db.opsAlert.findFirstOrThrow({ where: { dedupeKey: `PARTIAL_REFUND_HELD:${contributionId}`, status: 'OPEN' } });
    expect(await resolveOpsAlertById(db, consoleActor(admin.id), alert.id)).toEqual({ status: 'USE_RESOLVER' });
    await expect(reviewHeldRefund(db, actor, contributionId, { outcome: 'RELEASED', note: NOTE })).rejects.toMatchObject({ reason: 'NOT_ALLOWED', block: 'NOTICE_PENDING' });
    // Sin una nota válida, nada.
    await expect(reviewHeldRefund(db, actor, contributionId, { outcome: 'CANCELLED', note: 'corta' })).rejects.toBeInstanceOf(HeldRefundReviewInputError);

    const before = await db.ledgerJournal.count({ where: { contributionId } });
    expect(await reviewHeldRefund(db, actor, contributionId, { outcome: 'CANCELLED', note: NOTE })).toEqual({ outcome: 'CANCELLED', noticesSettled: 1 });
    expect(await db.partialRefund.findUniqueOrThrow({ where: { contributionId } })).toMatchObject({ status: 'CANCELLED', reviewOutcome: 'CANCELLED' });
    // Contra-asiento de la aprobación, y el contracargo asentado por el camino de siempre (con la campaña sin liquidar, sale de la hucha).
    const journals = await db.ledgerJournal.findMany({ where: { contributionId, id: { gt: 0 } }, orderBy: { id: 'asc' }, select: { kind: true, reversesJournalId: true } });
    expect(journals.length).toBeGreaterThan(before);
    expect(journals.filter((journal) => journal.kind === 'REVERSAL' && journal.reversesJournalId !== null)).toHaveLength(1);
    expect(journals.filter((journal) => journal.kind === 'CHARGEBACK')).toHaveLength(1);
    expect(await db.contribution.findUniqueOrThrow({ where: { id: contributionId } })).toMatchObject({ status: 'CHARGEBACK' });
    // Lo recaudado y lo vendido volvieron y el contracargo los quitó: la compra entera fuera de la venta, el pase anulado y nada pendiente de devolver.
    expect(await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).toMatchObject({ raisedCents: 0, ticketsSold: 0 });
    expect((await db.ticketPass.findUniqueOrThrow({ where: { id: pass.id } })).revokedAt).not.toBeNull();
    expect(await netOf('INITIATIVE_ESCROW', contributionId)).toBe(0);
    expect(await netOf('REFUNDS_PAYABLE', contributionId)).toBe(0);
    expect(await netOf('KORUM_REVENUE_TICKET_FEE', contributionId)).toBe(0);
    // La cuota de IVA de la gestión también se deshace entera con el contracargo (Sprint 5.20a).
    expect(await netOf('TAX_PAYABLE_VAT', contributionId)).toBe(0);
    expect(await db.webhookEvent.findUniqueOrThrow({ where: { id: failed[0]!.id } })).toMatchObject({ status: 'PROCESSED', errorMessage: null });
    expect(await db.opsAlert.findFirst({ where: { dedupeKey: `PARTIAL_REFUND_HELD:${contributionId}`, status: 'OPEN' } })).toBeNull();
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: 'payment.partial_refund_reviewed', targetId: String(contributionId) } });
    expect(audit).toMatchObject({ actorUserId: admin.id, metadataJson: expect.objectContaining({ outcome: 'CANCELLED', noticesSettled: 1, amountCents: 646 }) });
    expect(await readiness(initiative.id, later)).not.toContain('REFUND_UNDER_REVIEW');

    // Una nueva entrega del mismo aviso no hace nada; otra revisión tampoco; y nunca se envió la devolución.
    expect(await notify('CHARGEBACK', reservation.paycometOrder, reservation.totalChargedCents)).toEqual({ status: 200, outcome: 'DUPLICATE' });
    await expect(reviewHeldRefund(db, actor, contributionId, { outcome: 'CANCELLED', note: NOTE })).rejects.toMatchObject({ reason: 'NOT_HELD' });
    expect(mock.calls.filter((call) => call.operation === 'refund' && call.order === reservation.paycometOrder)).toHaveLength(0);
    // Una anulada no cambia nunca, ni con la marca de una revisión.
    await expect(db.partialRefund.update({ where: { contributionId }, data: { status: 'PENDING', reviewedAt: new Date(Date.now() + 1_000), reviewOutcome: 'RELEASED' } })).rejects.toThrow();
  });

  it('un contracargo por otro importe no se puede asentar: no se ofrece nada, anularla no cambia nada, la liquidación no espera y la alerta se cierra a mano', async () => {
    const { reservation, contributionId, initiative } = await heldVoucherRefund({ chargebackCents: 500 });
    const { admin, actor } = await verifiedSuperadmin(db);
    expect((await loadHeldRefunds(db)).find((item) => item.contributionId === contributionId)).toMatchObject({ outcomes: [], none: 'NOTICE_UNMATCHED', notices: [expect.objectContaining({ matches: false })] });
    const before = await db.ledgerJournal.count({ where: { contributionId } });
    await expect(reviewHeldRefund(db, actor, contributionId, { outcome: 'CANCELLED', note: NOTE })).rejects.toMatchObject({ reason: 'NOT_ALLOWED', block: 'NOTICE_UNMATCHED' });
    expect(await readiness(initiative.id, new Date(Date.now() + 15 * DAY))).not.toContain('REFUND_UNDER_REVIEW');
    const alert = await db.opsAlert.findFirstOrThrow({ where: { dedupeKey: `PARTIAL_REFUND_HELD:${contributionId}`, status: 'OPEN' } });
    expect(await resolveOpsAlertById(db, consoleActor(admin.id), alert.id)).toEqual({ status: 'RESOLVED' });
    expect(await db.partialRefund.findUniqueOrThrow({ where: { contributionId } })).toMatchObject({ status: 'ON_HOLD', reviewedAt: null });
    expect(await db.ledgerJournal.count({ where: { contributionId } })).toBe(before);
    expect(await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).toMatchObject({ raisedCents: 200, ticketsSold: 1 });
    expect(await db.webhookEvent.count({ where: { status: 'FAILED', payloadJson: { path: ['Order'], equals: reservation.paycometOrder } } })).toBe(1);
    expect(await db.auditLog.count({ where: { action: { startsWith: 'payment.partial_refund_reviewed' }, targetId: String(contributionId) } })).toBe(0);
  });

  it('venta agotada y revendida: anularla no se pasa del tope (lo vendido baja solo por lo gastado) y el libro cuadra', async () => {
    const { initiative, contributionId } = await heldVoucherRefund({ ticketMax: 4, resell: 3 });
    expect(await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).toMatchObject({ ticketsSold: 4, raisedCents: 800 });
    const { actor } = await verifiedSuperadmin(db);
    expect(await reviewHeldRefund(db, actor, contributionId, { outcome: 'CANCELLED', note: NOTE })).toEqual({ outcome: 'CANCELLED', noticesSettled: 1 });
    expect(await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).toMatchObject({ ticketsSold: 3, raisedCents: 600 });
    expect(await netOf('INITIATIVE_ESCROW', contributionId)).toBe(0);
    expect(await netOf('REFUNDS_PAYABLE', contributionId)).toBe(0);
  });

  it('mientras lo no gastado de unos vales esté pendiente de enviar, la liquidación espera; enviado, deja de esperar', async () => {
    const { initiative, contributionId } = await heldVoucherRefund({ chargebackCents: null });
    await db.initiative.update({ where: { id: initiative.id }, data: { closesAt: new Date(Date.now() - 60_000) } });
    await campaignExpiryHandler({ db, now: new Date(), batchSize: 50, deps: jobDeps });
    const later = new Date(Date.now() + 15 * DAY);
    expect(await readiness(initiative.id, later)).toContain('REFUND_UNDER_REVIEW');
    // Una que PAYCOMET rechaza hasta agotar los reintentos (con su alerta abierta) deja de hacerla esperar: lo retenido ya no se reparte.
    await raiseAlert(db, { type: 'REFUND_REJECTED', severity: 'WARNING', dedupeKey: `REFUND_REJECTED:partial:${contributionId}`, organizationId: initiative.organizationId, targetType: 'Contribution', targetId: String(contributionId), detail: { partial: true } }, new Date());
    // Mientras se reintenta, sigue esperando: aún puede salir.
    expect(await readiness(initiative.id, later)).toContain('REFUND_UNDER_REVIEW');
    await db.opsAlert.updateMany({ where: { dedupeKey: `REFUND_REJECTED:partial:${contributionId}` }, data: { occurrences: 5 } });
    expect(await readiness(initiative.id, later)).not.toContain('REFUND_UNDER_REVIEW');
    await resolveAlert(db, `REFUND_REJECTED:partial:${contributionId}`);
    expect(await readiness(initiative.id, later)).toContain('REFUND_UNDER_REVIEW');
    expect(await executePartialRefund(db, mock, contributionId, '10.0.0.1')).toMatchObject({ refunded: true });
    expect(await readiness(initiative.id, later)).not.toContain('REFUND_UNDER_REVIEW');
  });

  it('solo un Super-Admin verificado: con el segundo factor caducado no se revisa', async () => {
    const { contributionId } = await heldVoucherRefund();
    const { actor } = await verifiedSuperadmin(db);
    await expect(reviewHeldRefund(db, actor, contributionId, { outcome: 'CANCELLED', note: NOTE }, new Date(Date.now() + 30 * 60_000))).rejects.toBeInstanceOf(SuperadminRequiredError);
    expect(await db.partialRefund.findUniqueOrThrow({ where: { contributionId } })).toMatchObject({ status: 'ON_HOLD' });
  });
});

function orderOf(result: PledgeStart): string {
  if (result.status !== 'REDIRECT') throw new Error(`sin redirección: ${result.status}`);
  return new URL(result.url, 'http://localhost').searchParams.get('pedido') ?? '';
}

/** Alta de Mi Hucha con su primer mes pagado (10 € + 0,25 € de gestión), cancelada en sus 14 días: la gestión queda aprobada para devolver, sin enviar. */
async function pledgeFeePending() {
  const org = await createOrganization(db, { paycometSplitId: uniqueId('split'), kybStatus: 'VERIFIED' });
  created.push(org.id);
  const campaign = await createInitiative(db, org.id, { status: 'FUNDRAISING', format: 'BUDGET', goalCents: 1_000_000, closesAt: new Date(Date.now() + 120 * DAY) });
  const family = await createUser(db);
  const order = orderOf(await startPledge({ db, provider: mock, keyring: TEST_KEYRING, hmacSecret: TEST_HMAC_SECRET }, { orgSlug: org.slug, initiativeId: null, amountCents: 1_000, months: 9, fiscal: null, locale: 'es', terms }, { session: { userId: family.id, email: family.email }, ip: `10.92.${Math.floor(Math.random() * 250)}.9` }));
  expect(await settleSimulatedPayment(db, mock, { orgSlug: org.slug, initiativeId: campaign.id, order, signature: signPaymentSimulator(TEST_HMAC_SECRET, order), approve: true }, { hmacSecret: TEST_HMAC_SECRET, qrSecret: QR_SECRET, keyring: TEST_KEYRING })).toBe('SETTLED');
  const pledge = await db.walletSubscription.findFirstOrThrow({ where: { userId: family.id, organizationId: org.id } });
  const charge = await db.contribution.findUniqueOrThrow({ where: { paycometOrder: order } });
  await cancelPledge({ db, keyring: TEST_KEYRING, paymentProvider: async () => mock as PaymentProvider }, family.id, pledge.id);
  expect(await db.partialRefund.findUniqueOrThrow({ where: { contributionId: charge.id } })).toMatchObject({ reason: 'PLEDGE_FEE_WITHDRAWAL', status: 'PENDING', amountCents: 25 });
  return { org, campaign, charge, order };
}

describe('QA-PAY23 · la gestión de Mi Hucha retenida', () => {
  it('sin ningún aviso pendiente se libera: vuelve a pendiente con su marca y se envía una sola vez', async () => {
    const { charge, order } = await pledgeFeePending();
    // Retenida para revisarla (como la que deja una liquidación que ya repartió el cobro, `PLEDGE_FEE_AFTER_SPLIT`).
    await holdPartialRefundForReview(db, charge.id, new Date());
    expect(await db.partialRefund.findUniqueOrThrow({ where: { contributionId: charge.id } })).toMatchObject({ status: 'ON_HOLD' });
    expect(await executePartialRefund(db, mock, charge.id, '10.0.0.1')).toMatchObject({ refunded: false });
    const view = (await loadHeldRefunds(db)).find((item) => item.contributionId === charge.id);
    expect(view).toMatchObject({ outcomes: ['RELEASED'], blocks: { CANCELLED: 'NO_NOTICE' }, notices: [] });

    const { actor } = await verifiedSuperadmin(db);
    // Sin aviso no se anula: la familia perdería la devolución de su gestión.
    await expect(reviewHeldRefund(db, actor, charge.id, { outcome: 'CANCELLED', note: NOTE })).rejects.toMatchObject({ reason: 'NOT_ALLOWED', block: 'NO_NOTICE' });
    // Un aviso que otra entrega está procesando ahora mismo cuenta como pendiente: liberarla a la vez devolvería dos veces.
    const inFlight = await db.webhookEvent.create({ data: { provider: 'paycomet', externalEventId: uniqueId('evt'), signatureValid: true, status: 'RECEIVED', payloadJson: { TransactionType: '106', Order: order, Amount: String(charge.totalChargedCents), Currency: 'EUR', BankDateTime: '20261201101500', Response: 'OK' } } });
    await expect(reviewHeldRefund(db, actor, charge.id, { outcome: 'RELEASED', note: NOTE })).rejects.toMatchObject({ reason: 'NOT_ALLOWED', block: 'NOTICE_IN_FLIGHT' });
    await db.webhookEvent.update({ where: { id: inFlight.id }, data: { status: 'PROCESSED' } });
    expect(await reviewHeldRefund(db, actor, charge.id, { outcome: 'RELEASED', note: 'PAYCOMET confirma que el cobro admite devolver la gestión.' })).toEqual({ outcome: 'RELEASED', noticesSettled: 0 });
    expect(await db.partialRefund.findUniqueOrThrow({ where: { contributionId: charge.id } })).toMatchObject({ status: 'PENDING', reviewOutcome: 'RELEASED' });
    await expect(reviewHeldRefund(db, actor, charge.id, { outcome: 'RELEASED', note: NOTE })).rejects.toMatchObject({ reason: 'NOT_HELD' });
    expect(await executePartialRefund(db, mock, charge.id, '10.0.0.1')).toEqual({ refunded: true, outcome: 'REFUNDED' });
    expect(await executePartialRefund(db, mock, charge.id, '10.0.0.1')).toMatchObject({ refunded: false, outcome: 'ALREADY_REFUNDED' });
    expect(mock.calls.filter((call) => call.operation === 'refund' && call.order === order)).toHaveLength(1);
  });

  it('con un contracargo pendiente se anula: la gestión vuelve a KORUM y el contracargo deshace el cobro entero desde la hucha y los ingresos', async () => {
    const { charge, order, campaign } = await pledgeFeePending();
    expect((await notify('CHARGEBACK', order, charge.totalChargedCents)).status).toBe(500);
    expect(await db.partialRefund.findUniqueOrThrow({ where: { contributionId: charge.id } })).toMatchObject({ status: 'ON_HOLD' });
    // Con la campaña conseguida, la liquidación espera: sin anularla, la donación que el banco ya retiró se repartiría a la entidad.
    await db.initiative.update({ where: { id: campaign.id }, data: { status: 'GOAL_REACHED', goalCents: 1_000 } });
    expect(await readiness(campaign.id, new Date())).toContain('REFUND_UNDER_REVIEW');
    const { actor } = await verifiedSuperadmin(db);
    expect(await reviewHeldRefund(db, actor, charge.id, { outcome: 'CANCELLED', note: NOTE })).toEqual({ outcome: 'CANCELLED', noticesSettled: 1 });
    expect(await readiness(campaign.id, new Date())).not.toContain('REFUND_UNDER_REVIEW');
    expect(await db.contribution.findUniqueOrThrow({ where: { id: charge.id } })).toMatchObject({ status: 'CHARGEBACK' });
    expect(await netOf('KORUM_REVENUE_TOPUP_FEE', charge.id)).toBe(0);
    expect(await netOf('INITIATIVE_ESCROW', charge.id)).toBe(0);
    expect(await netOf('REFUNDS_PAYABLE', charge.id)).toBe(0);
    expect(await db.initiative.findUniqueOrThrow({ where: { id: campaign.id }, select: { raisedCents: true } })).toEqual({ raisedCents: 0 });
    // La gestión de Mi Hucha no cambia nada de la entidad: su registro no la enseña (contaría que la familia se dio de baja); KORUM guarda la nota.
    expect(await db.auditLog.count({ where: { action: 'payment.partial_refund_reviewed', targetId: String(charge.id) } })).toBe(0);
    expect(await db.auditLog.count({ where: { action: 'payment.partial_refund_reviewed_internal', targetId: String(charge.id) } })).toBe(1);
    // La familia recibe el aviso de que ya tiene la gestión de vuelta, con el cobro entero (decisión 160).
    expect(await db.outboxMessage.findUniqueOrThrow({ where: { idempotencyKey: `pledge.feeRefundCancelled:${charge.id}` } })).toMatchObject({ templateKey: 'pledge.feeRefundCancelled', payloadJson: { feeCents: 25, chargedCents: charge.totalChargedCents, via: 'CHARGEBACK' } });
  });

  it('un aviso que se quedó a medio procesar (recibido hace más de 10 minutos) cuenta como pendiente y se asienta al anular', async () => {
    const { charge, order } = await pledgeFeePending();
    await holdPartialRefundForReview(db, charge.id, new Date());
    const stuck = await db.webhookEvent.create({ data: { provider: 'paycomet', externalEventId: uniqueId('evt'), signatureValid: true, status: 'RECEIVED', receivedAt: new Date(Date.now() - 20 * 60_000), payloadJson: { TransactionType: '106', Order: order, Amount: String(charge.totalChargedCents), Currency: 'EUR', BankDateTime: '20261201101500', Response: 'OK' } } });
    expect((await loadHeldRefunds(db)).find((item) => item.contributionId === charge.id)).toMatchObject({ outcomes: ['CANCELLED'] });
    const { actor } = await verifiedSuperadmin(db);
    expect(await reviewHeldRefund(db, actor, charge.id, { outcome: 'CANCELLED', note: NOTE })).toEqual({ outcome: 'CANCELLED', noticesSettled: 1 });
    expect(await db.webhookEvent.findUniqueOrThrow({ where: { id: stuck.id } })).toMatchObject({ status: 'PROCESSED' });
    expect(await db.contribution.findUniqueOrThrow({ where: { id: charge.id } })).toMatchObject({ status: 'CHARGEBACK' });
  });

  it('con el resto del cobro ya aprobado para devolver (campaña fallida), anularla no se ofrece: descuadraría las devoluciones pendientes', async () => {
    const { charge, order, campaign } = await pledgeFeePending();
    await db.initiative.update({ where: { id: campaign.id }, data: { status: 'REFUNDING' } });
    await inTransaction(db, (tx) => approveRefundInTx(tx, charge.id, { cause: 'CAMPAIGN_FAILED' }));
    expect((await notify('CHARGEBACK', order, charge.totalChargedCents)).status).toBe(500);
    const { actor } = await verifiedSuperadmin(db);
    await expect(reviewHeldRefund(db, actor, charge.id, { outcome: 'CANCELLED', note: NOTE })).rejects.toMatchObject({ reason: 'NOT_ALLOWED', block: 'REST_REFUND_PENDING' });
    expect(await db.partialRefund.findUniqueOrThrow({ where: { contributionId: charge.id } })).toMatchObject({ status: 'ON_HOLD' });
  });

  it('una retenida mientras se enviaba se resuelve primero en su alerta de devolución atascada; sin la reserva, vuelve a la revisión', async () => {
    const { charge } = await pledgeFeePending();
    await db.partialRefund.update({ where: { contributionId: charge.id }, data: { sendingAt: new Date() } });
    await holdPartialRefundForReview(db, charge.id, new Date());
    expect((await loadHeldRefunds(db)).find((item) => item.contributionId === charge.id)).toMatchObject({ outcomes: [], none: 'SENDING_UNKNOWN' });
    const { actor } = await verifiedSuperadmin(db, new Date(), 'payment.resolve_unknown_refund');
    await resolveUnknownPartialRefund(db, actor, charge.id, { refunded: false });
    expect(await db.partialRefund.findUniqueOrThrow({ where: { contributionId: charge.id } })).toMatchObject({ status: 'ON_HOLD', sendingAt: null });
    expect((await loadHeldRefunds(db)).find((item) => item.contributionId === charge.id)).toMatchObject({ outcomes: ['RELEASED'] });
    // Una retenida no se vuelve a reservar para enviarse.
    await expect(db.partialRefund.update({ where: { contributionId: charge.id }, data: { sendingAt: new Date() } })).rejects.toThrow();
  });

  it('la base de datos solo deja salir de retenida con la marca de una revisión nueva', async () => {
    const { charge } = await pledgeFeePending();
    await holdPartialRefundForReview(db, charge.id, new Date());
    await expect(db.partialRefund.update({ where: { contributionId: charge.id }, data: { status: 'CANCELLED' } })).rejects.toThrow();
    await expect(db.partialRefund.update({ where: { contributionId: charge.id }, data: { status: 'PENDING', reviewedAt: new Date(), reviewOutcome: 'CANCELLED' } })).rejects.toThrow();
    await expect(db.partialRefund.update({ where: { contributionId: charge.id }, data: { reviewedAt: new Date(), reviewOutcome: 'RELEASED' } })).rejects.toThrow();
    const reviewedAt = new Date();
    await db.partialRefund.update({ where: { contributionId: charge.id }, data: { status: 'PENDING', reviewedAt, reviewOutcome: 'RELEASED' } });
    // Retenida otra vez, una revisión con la misma fecha no vale: tiene que ser posterior.
    await holdPartialRefundForReview(db, charge.id, new Date());
    await expect(db.partialRefund.update({ where: { contributionId: charge.id }, data: { status: 'PENDING', reviewedAt } })).rejects.toThrow();
    await db.partialRefund.update({ where: { contributionId: charge.id }, data: { status: 'PENDING', reviewedAt: new Date(reviewedAt.getTime() + 1_000) } });
  });
});
