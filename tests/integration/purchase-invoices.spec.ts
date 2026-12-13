import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { signPaymentSimulator } from '@/core/checkout/checkout-rules';
import { getTrialBalance } from '@/core/finance/ledger.service';
import { reserveInitiativeQuotas } from '@/core/finance/quota-reservation';
import { raiseAlert, resolveAlert } from '@/core/jobs/ops-alerts';
import { madridIsoDate } from '@/core/studio/studio-draft';
import { openGateSession, setGatePin } from '@/core/ticketing/gate-session.service';
import { buildPassQrPayload, signPassView } from '@/core/ticketing/qr-signature';
import { redeemVouchers } from '@/core/ticketing/voucher-redemption.service';
import { reserveVouchers } from '@/core/ticketing/voucher-reservation.service';
import type { LedgerAccount } from '@/generated/prisma/enums';
import { inTransaction } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import type { SessionActor } from '@/repositories/tenant-guard';
import { reviewHeldRefund } from '@/services/admin/held-refunds.service';
import { settleSimulatedPayment } from '@/services/checkout/payment-simulator';
import { issueCompleteInvoice, rectifyByDifference, verifyInvoiceChain } from '@/services/invoicing/invoice.service';
import { retryPendingInvoices } from '@/services/invoicing/invoice-retry';
import { purchaseInvoiceBalance, purchasePendingKey, syncPurchaseInvoiceInTx } from '@/services/invoicing/purchase-invoices';
import { MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { handlePaymentWebhook } from '@/services/payments/paycomet-webhook.service';
import type { PaymentProvider } from '@/services/payments/payment-provider';
import { refundContribution } from '@/services/payments/payment-reversals';
import { cancelPledge, startPledge, type PledgeStart } from '@/services/pledges/pledge.service';
import { invalidateSettingsCache } from '@/services/settings/settings.service';
import { claimVoucherRefund } from '@/services/ticketing/voucher-refund.service';
import { changeVoucherDates } from '@/services/ticketing/voucher-sale.service';
import { acceptedTermsFor } from './payment-terms';
import { VERIFACTU_QR_TEST_BASE_URL } from '@/core/tax/verifactu/huella';
import { cifSequence, ensureCompanyAddress, INVOICING, ISSUER_NAME, ISSUER_NIF, QR_SECRET, registerPendingInSimulator, restoreSettings, setIssuer, setVerifactuSending, snapshotSettings, stubInvoicingEnv, type SettingsSnapshot } from './invoice-support';
import { createInitiative, createOrganization, createTestClient, createUser, TEST_HMAC_SECRET, TEST_KEYRING, uniqueId, verifiedSuperadmin } from './test-database';
import { createPayout } from './payout-fixtures';

/**
 * QA-FIS11 · Sprint 5.20b (N5, N41; decisiones 21 y 181 a 183) · Factura simplificada de una compra contra PostgreSQL real. Los Gastos de gestión digital de unas
 * entradas o unos vales y la gestión de Mi Hucha llevan el IVA dentro, y **la factura sigue al libro**: al cobrar sale la simplificada (`F2`) con la base y la
 * cuota del asiento; cada devolución, contracargo o devolución anulada la rectifica por diferencias (`R5`), en la misma transacción. Sin los datos del emisor el
 * dinero sigue y queda la alerta `INVOICE_PENDING`, que el reintento diario cierra al emitirla. Un cobro anterior al sprint no recibe factura retroactiva.
 */

const DAY = 86_400_000;
const secrets = { accountCode: 'KORUMOCK', terminal: '1', password: 'contraseña-de-integración-facturas-de-compras' };
const PIN_SECRET = 'secreto-de-integracion-del-puesto-facturas-0123456789';
const NOTE = 'Revisado con PAYCOMET: el banco retiró el cobro entero tras liquidar.';
const nextCif = cifSequence(5_200_000);
let db: KorumPrismaClient;
let mock: MockPaycometProvider;
let snapshot: SettingsSnapshot;
let companyAddress: string;
let pledgeTerms: Awaited<ReturnType<typeof acceptedTermsFor>>;
let ipSequence = 0;
const created: string[] = [];
/** Compras de este archivo que deben quedar con lo facturado igual que su libro (todas menos la «anterior al sprint»). */
const tracked: number[] = [];

beforeAll(async () => {
  stubInvoicingEnv();
  db = createTestClient();
  mock = new MockPaycometProvider({ secrets });
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
  snapshot = await snapshotSettings(db);
  companyAddress = await ensureCompanyAddress(db);
  await setIssuer(db, true);
  await db.platformSetting.upsert({ where: { key: 'hucha.mode' }, create: { key: 'hucha.mode', valueJson: 'PLEDGE' }, update: { valueJson: 'PLEDGE' } });
  invalidateSettingsCache('hucha.mode');
  pledgeTerms = await acceptedTermsFor(db, 'PLEDGE');
});

afterAll(async () => {
  await db.walletSubscription.updateMany({ where: { organizationId: { in: created }, status: { in: ['PENDING', 'ACTIVE', 'PAUSED'] } }, data: { status: 'CANCELLED' } });
  await db.outboxMessage.deleteMany({ where: { organizationId: { in: created }, status: 'PENDING' } });
  await db.opsAlert.updateMany({ where: { organizationId: { in: created }, status: 'OPEN' }, data: { status: 'RESOLVED', resolvedAt: new Date() } });
  await restoreSettings(db, snapshot);
  vi.unstubAllEnvs();
  await db.$disconnect();
});

// Rango propio de subredes (10.71–10.75.x.x): el límite de intentos agrupa por /24 y la base se comparte con las demás pruebas.
const freshIp = () => {
  ipSequence += 1;
  return `10.${71 + (Math.floor(ipSequence / 250) % 5)}.${ipSequence % 250}.9`;
};

const deliver = (kind: 'PAYMENT' | 'CHARGEBACK' | 'REFUND', order: string, amountCents: number, invoicing: typeof INVOICING | null = INVOICING) => {
  const { rawBody, contentType } = mock.buildNotification({ kind, order, amountCents });
  return handlePaymentWebhook(db, mock, rawBody, contentType, new Date(), { qrSecret: QR_SECRET, ...(invoicing ? { invoicing } : {}) });
};

const actorFor = (userId: string, organizationId: string): Extract<SessionActor, { kind: 'user' }> => ({ kind: 'user', userId, isSuperadmin: false, memberships: [{ organizationId, role: 'DIRECTOR' }], secondFactor: true });

async function entity(overrides: Parameters<typeof createOrganization>[1] = {}) {
  const organization = await createOrganization(db, { paycometSplitId: uniqueId('split'), kybStatus: 'VERIFIED', cif: nextCif(), ...overrides });
  created.push(organization.id);
  return organization;
}

async function event(title = 'Festival de primavera') {
  const organization = await entity();
  const initiative = await createInitiative(db, organization.id, { status: 'FUNDRAISING', format: 'TICKETING', ticketSubtype: 'EVENT', goalCents: 50_000, ticketMax: 100, ticketPriceCents: 500, title });
  return { organization, initiative };
}

function pendingTicket(organizationId: string, initiativeId: number, feeCents = 55) {
  return db.contribution.create({
    data: { organizationId, initiativeId, fiscalYear: 2026, type: 'TICKET', ticketQuantity: 1, amountCents: 500, totalChargedCents: 500 + feeCents, paymentMethod: 'CARD', paycometOrder: uniqueId('ORD'), status: 'PENDING', guestEmail: `${uniqueId('comprador')}@pruebas.example` }
  });
}

/** Una entrada de 5 € con 0,55 € de Gastos de gestión digital (o los que se digan), cobrada. */
async function boughtTicket(organizationId: string, initiativeId: number, options: { feeCents?: number; invoicing?: typeof INVOICING | null; track?: boolean } = {}) {
  const ticket = await pendingTicket(organizationId, initiativeId, options.feeCents ?? 55);
  expect(await deliver('PAYMENT', ticket.paycometOrder!, ticket.totalChargedCents, options.invoicing === undefined ? INVOICING : options.invoicing)).toEqual({ status: 200, outcome: 'PROCESSED' });
  if (options.track !== false) tracked.push(ticket.id);
  return ticket;
}

/** La campaña ya se liquidó: basta una liquidación hecha (el dinero ya no está en la hucha). */
const settle = (organizationId: string, initiativeId: number, netPaidCents: number) =>
  createPayout(db, { purposeConfirmedAt: new Date(), organizationId, initiativeId, destinationType: 'ORGANIZATION', beneficiaryName: 'AMPA', netPaidCents, korumFeeSettledCents: 0, status: 'EXECUTED' });

const invoicesOf = (contributionId: number) => db.invoice.findMany({ where: { contributionId }, orderBy: { id: 'asc' }, include: { lines: { orderBy: { position: 'asc' } } } });

/** Saldo natural (abonos menos cargos) de una cuenta en los asientos de una compra. */
async function netOf(account: LedgerAccount, contributionId: number): Promise<number> {
  const rows = await db.escrowLedgerEntry.groupBy({ by: ['direction'], where: { account, journal: { contributionId } }, _sum: { amountCents: true } });
  const sum = (direction: 'DEBIT' | 'CREDIT') => rows.find((row) => row.direction === direction)?._sum.amountCents ?? 0;
  return sum('CREDIT') - sum('DEBIT');
}

const pendingAlert = (contributionId: number) => db.opsAlert.findUnique({ where: { dedupeKey: purchasePendingKey(contributionId) } });

// ---------- Vales ----------

/** Venta de vales de 2 € con su propia gestión: 0,45 € por compra + 2 % (Sprint 5.14a). */
async function voucherSale() {
  const organization = await entity({ customRules: true, maintAnnualCapCents: 100_000, voucherFeeFixedCents: 45, voucherFeeBps: 200, ticketFeeFixedCents: 30, ticketFeeBps: 0 });
  const director = await createUser(db, { twoFactorEnabled: true });
  await db.organizationMember.create({ data: { organizationId: organization.id, userId: director.id, role: 'DIRECTOR' } });
  const initiative = await createInitiative(db, organization.id, {
    status: 'FUNDRAISING', format: 'TICKETING', category: 'Taquilla', title: 'Fichas de la feria', ticketSubtype: 'VOUCHER', ticketPriceCents: 200, ticketMax: 100, ticketFeeMode: 'ADD',
    goalCents: 20_000, voucherValidUntil: new Date(Date.now() + 40 * DAY), maintFeeCents: 3_000
  });
  await reserveInitiativeQuotas(db, initiative.id);
  return { organization, initiative, director: actorFor(director.id, organization.id) };
}

async function boughtVouchers(initiativeId: number, quantity = 4) {
  const reservation = await reserveVouchers(db, { initiativeId, quantity, mode: 'VOUCHERS', buyer: { guestEmail: `${uniqueId('familia')}@pruebas.example` }, paymentMethod: 'BIZUM' });
  expect(await deliver('PAYMENT', reservation.paycometOrder, reservation.totalChargedCents)).toEqual({ status: 200, outcome: 'PROCESSED' });
  tracked.push(reservation.contributionId);
  return reservation;
}

// ---------- Mi Hucha ----------

function orderOf(result: PledgeStart): string {
  if (result.status !== 'REDIRECT') throw new Error(`sin redirección: ${result.status}`);
  return new URL(result.url, 'http://localhost').searchParams.get('pedido') ?? '';
}

/** Alta de Mi Hucha con su primer mes pagado: 10 € para la campaña y 0,25 € de gestión. */
async function pledgeFirstMonth() {
  const organization = await entity();
  const campaign = await createInitiative(db, organization.id, { status: 'FUNDRAISING', format: 'BUDGET', goalCents: 1_000_000, closesAt: new Date(Date.now() + 120 * DAY), title: 'Biblioteca de aula' });
  const family = await createUser(db);
  const order = orderOf(await startPledge({ db, provider: mock, keyring: TEST_KEYRING, hmacSecret: TEST_HMAC_SECRET }, { orgSlug: organization.slug, initiativeId: null, amountCents: 1_000, months: 9, fiscal: null, locale: 'es', terms: pledgeTerms }, { session: { userId: family.id, email: family.email }, ip: freshIp() }));
  expect(await settleSimulatedPayment(db, mock, { orgSlug: organization.slug, initiativeId: campaign.id, order, signature: signPaymentSimulator(TEST_HMAC_SECRET, order), approve: true }, { hmacSecret: TEST_HMAC_SECRET, qrSecret: QR_SECRET, keyring: TEST_KEYRING, invoicing: INVOICING })).toBe('SETTLED');
  const pledge = await db.walletSubscription.findFirstOrThrow({ where: { userId: family.id, organizationId: organization.id } });
  const charge = await db.contribution.findUniqueOrThrow({ where: { paycometOrder: order } });
  tracked.push(charge.id);
  return { organization, campaign, family, pledge, charge, order };
}

const cancelInFourteenDays = (userId: string, pledgeId: number) => cancelPledge({ db, keyring: TEST_KEYRING, paymentProvider: async () => mock as PaymentProvider }, userId, pledgeId);

describe('QA-FIS11 · la factura simplificada sale con el cobro', () => {
  it('una entrada: F2 con una línea de Gastos de gestión digital (0,45 € + 0,10 € de IVA = 0,55 €), la misma base y cuota que el libro, sin destinatario', async () => {
    const { organization, initiative } = await event();
    const ticket = await boughtTicket(organization.id, initiative.id);
    const invoices = await invoicesOf(ticket.id);
    expect(invoices).toHaveLength(1);
    const f2 = invoices[0]!;
    expect(f2).toMatchObject({
      invoiceType: 'F2', series: 'FS', organizationId: organization.id, contributionId: ticket.id, payoutId: null, sponsorId: null, rectifiesInvoiceId: null,
      baseAmountCents: 45, taxRateBps: 2_100, taxAmountCents: 10, totalAmountCents: 55,
      recipientName: null, recipientTaxIdEnc: null, recipientAddress: null,
      issuerTaxId: ISSUER_NIF, issuerName: ISSUER_NAME, issuerAddress: companyAddress, verifactuStatus: 'NOT_SUBMITTED', verifactuEnvironment: null, verifactuQrUrl: null
    });
    expect(f2.invoiceNumber).toMatch(/^FS-\d{4}-\d{4}$/);
    expect(f2.concept).toBe('Gastos de gestión digital · Festival de primavera');
    expect(f2.lines.map(({ kind, baseAmountCents, taxRateBps, taxAmountCents, totalAmountCents }) => ({ kind, baseAmountCents, taxRateBps, taxAmountCents, totalAmountCents }))).toEqual([
      { kind: 'DIGITAL_FEE', baseAmountCents: 45, taxRateBps: 2_100, taxAmountCents: 10, totalAmountCents: 55 }
    ]);
    // Lo que dice el libro de esa compra: la base en su cuenta de ingreso y la cuota en la del IVA.
    expect(await netOf('KORUM_REVENUE_TICKET_FEE', ticket.id)).toBe(45);
    expect(await netOf('TAX_PAYABLE_VAT', ticket.id)).toBe(10);
    expect(await purchaseInvoiceBalance(db, ticket.id)).toEqual({ ledger: { baseCents: 45, vatCents: 10 }, invoiced: { baseCents: 45, vatCents: 10 } });
    expect(await db.auditLog.count({ where: { action: 'invoice.simplified_issued', targetId: String(f2.id) } })).toBe(1);
    expect(await pendingAlert(ticket.id)).toBeNull();
    // El mismo aviso otra vez no emite otra.
    expect(await deliver('PAYMENT', ticket.paycometOrder!, ticket.totalChargedCents)).toEqual({ status: 200, outcome: 'DUPLICATE' });
    expect(await invoicesOf(ticket.id)).toHaveLength(1);
  });

  it('una compra de vales: F2 con la gestión de la compra (0,45 € + 2 % = 0,61 €: 0,50 € de base y 0,11 € de IVA)', async () => {
    const { organization, initiative } = await voucherSale();
    const reservation = await boughtVouchers(initiative.id);
    expect(reservation.totalChargedCents).toBe(861);
    const [f2] = await invoicesOf(reservation.contributionId);
    expect(f2).toMatchObject({ invoiceType: 'F2', organizationId: organization.id, baseAmountCents: 50, taxAmountCents: 11, totalAmountCents: 61, recipientName: null });
    expect(f2!.concept).toBe('Gastos de gestión digital · Fichas de la feria');
    expect(f2!.lines).toEqual([expect.objectContaining({ kind: 'DIGITAL_FEE', baseAmountCents: 50, taxAmountCents: 11, totalAmountCents: 61 })]);
    expect(await purchaseInvoiceBalance(db, reservation.contributionId)).toEqual({ ledger: { baseCents: 50, vatCents: 11 }, invoiced: { baseCents: 50, vatCents: 11 } });
  });

  it('un mes de Mi Hucha: F2 con la gestión de Mi Hucha (0,21 € + 0,04 € de IVA = 0,25 €); la donación no se factura', async () => {
    const { organization, charge } = await pledgeFirstMonth();
    expect(charge).toMatchObject({ amountCents: 1_000, totalChargedCents: 1_025 });
    const [f2, ...rest] = await invoicesOf(charge.id);
    expect(rest).toHaveLength(0);
    expect(f2).toMatchObject({ invoiceType: 'F2', organizationId: organization.id, baseAmountCents: 21, taxAmountCents: 4, totalAmountCents: 25, recipientName: null });
    expect(f2!.concept).toBe('Gestión de Mi Hucha · Biblioteca de aula');
    expect(f2!.lines).toEqual([expect.objectContaining({ kind: 'PLEDGE_FEE', baseAmountCents: 21, taxAmountCents: 4, totalAmountCents: 25 })]);
    expect(await netOf('KORUM_REVENUE_TOPUP_FEE', charge.id)).toBe(21);
    expect(await purchaseInvoiceBalance(db, charge.id)).toEqual({ ledger: { baseCents: 21, vatCents: 4 }, invoiced: { baseCents: 21, vatCents: 4 } });
  });

  it('sin gestión no hay factura: ni una entrada sin gastos ni una donación', async () => {
    const { organization, initiative } = await event();
    const free = await boughtTicket(organization.id, initiative.id, { feeCents: 0, track: false });
    const campaign = await createInitiative(db, organization.id, { status: 'FUNDRAISING', format: 'BUDGET', goalCents: 100_000 });
    const donation = await db.contribution.create({ data: { organizationId: organization.id, initiativeId: campaign.id, fiscalYear: 2026, type: 'DONATION', amountCents: 2_500, guaranteeContributionCents: 180, totalChargedCents: 2_680, paymentMethod: 'BIZUM', paycometOrder: uniqueId('ORD'), status: 'PENDING', guestEmail: `${uniqueId('familia')}@pruebas.example` } });
    expect(await deliver('PAYMENT', donation.paycometOrder!, 2_680)).toEqual({ status: 200, outcome: 'PROCESSED' });
    for (const id of [free.id, donation.id]) {
      expect(await db.invoice.count({ where: { contributionId: id } })).toBe(0);
      expect(await purchaseInvoiceBalance(db, id)).toBeNull();
      expect(await pendingAlert(id)).toBeNull();
      expect(await inTransaction(db, (tx) => syncPurchaseInvoiceInTx(tx, id, new Date(), { mayIssue: true, invoicing: INVOICING }))).toBe('NONE');
    }
  });
});

describe('QA-FIS11 · rectificativa por diferencias (R5) con cada asiento que deshace la gestión', () => {
  it('devolver una entrada entera: R5 por −0,55 € (−0,45 € / −0,10 €) que rectifica la F2 y deja lo facturado igual que el libro', async () => {
    const { organization, initiative } = await event();
    const ticket = await boughtTicket(organization.id, initiative.id);
    await db.initiative.update({ where: { id: initiative.id }, data: { status: 'REFUNDING' } });
    expect(await refundContribution(db, mock, ticket.id, '10.0.0.1')).toMatchObject({ refunded: true });
    const [f2, r5, ...rest] = await invoicesOf(ticket.id);
    expect(rest).toHaveLength(0);
    expect(r5).toMatchObject({ invoiceType: 'R5', series: 'RFS', rectifiesInvoiceId: f2!.id, contributionId: ticket.id, organizationId: organization.id, baseAmountCents: -45, taxAmountCents: -10, totalAmountCents: -55, recipientName: null });
    expect(r5!.invoiceNumber).toMatch(/^RFS-\d{4}-\d{4}$/);
    expect(r5!.concept).toBe(`Anulación de la gestión · Gastos de gestión digital · Festival de primavera · Rectifica ${f2!.invoiceNumber}`);
    expect(r5!.lines).toEqual([expect.objectContaining({ kind: 'DIGITAL_FEE', baseAmountCents: -45, taxAmountCents: -10, totalAmountCents: -55 })]);
    expect(await netOf('KORUM_REVENUE_TICKET_FEE', ticket.id)).toBe(0);
    expect(await netOf('TAX_PAYABLE_VAT', ticket.id)).toBe(0);
    expect(await purchaseInvoiceBalance(db, ticket.id)).toEqual({ ledger: { baseCents: 0, vatCents: 0 }, invoiced: { baseCents: 0, vatCents: 0 } });
    expect(await db.auditLog.count({ where: { action: 'invoice.simplified_rectified', targetId: String(r5!.id) } })).toBe(1);
  });

  it('lo no gastado de unos vales: R5 por la parte de la gestión que se devuelve, la misma que deshace el libro', async () => {
    const { organization, initiative, director } = await voucherSale();
    const reservation = await boughtVouchers(initiative.id);
    const pass = await db.ticketPass.findUniqueOrThrow({ where: { contributionId: reservation.contributionId } });
    const { pin } = await setGatePin(db, PIN_SECRET, director, organization.id, initiative.id);
    const opened = await openGateSession(db, PIN_SECRET, { initiativeId: initiative.id, pin, requestMeta: { ipHash: uniqueId('ip') } });
    if (opened.status !== 'OPENED') throw new Error(`No se abrió el puesto: ${opened.status}`);
    const stand: SessionActor = { kind: 'gate', gateSessionId: opened.gateSessionId, organizationId: organization.id, initiativeId: initiative.id };
    await redeemVouchers(db, QR_SECRET, stand, { organizationId: organization.id, initiativeId: initiative.id }, buildPassQrPayload(QR_SECRET, pass.uuid), 1, uniqueId('canje'));
    // La entidad acorta la validez: lo no gastado se puede recuperar en 14 días (decisión 71).
    await db.initiative.update({ where: { id: initiative.id }, data: { closesAt: new Date(Date.now() + 10 * DAY) } });
    await changeVoucherDates(db, director, organization.id, { initiativeId: initiative.id, validDay: madridIsoDate(new Date(Date.now() + 20 * DAY)) });
    const before = { base: await netOf('KORUM_REVENUE_TICKET_FEE', reservation.contributionId), vat: await netOf('TAX_PAYABLE_VAT', reservation.contributionId) };
    expect(before).toEqual({ base: 50, vat: 11 });
    const receipt = await claimVoucherRefund(db, QR_SECRET, TEST_HMAC_SECRET, { orgSlug: organization.slug, passUuid: pass.uuid, sig: signPassView(QR_SECRET, pass.uuid) }, { ip: freshIp() });
    // 3 de 4 vales: 6,00 € de la hucha y 0,46 € de gestión.
    expect(receipt).toMatchObject({ partial: true, refundedCents: 646 });
    const after = { base: await netOf('KORUM_REVENUE_TICKET_FEE', reservation.contributionId), vat: await netOf('TAX_PAYABLE_VAT', reservation.contributionId) };
    expect(before.base + before.vat - after.base - after.vat).toBe(46);
    const [f2, r5, ...rest] = await invoicesOf(reservation.contributionId);
    expect(rest).toHaveLength(0);
    expect(r5).toMatchObject({ invoiceType: 'R5', rectifiesInvoiceId: f2!.id, baseAmountCents: after.base - before.base, taxAmountCents: after.vat - before.vat, totalAmountCents: -46 });
    expect(r5!.baseAmountCents).toBeLessThan(0);
    expect(r5!.taxAmountCents).toBeLessThan(0);
    expect(await purchaseInvoiceBalance(db, reservation.contributionId)).toEqual({ ledger: { baseCents: after.base, vatCents: after.vat }, invoiced: { baseCents: after.base, vatCents: after.vat } });
  });

  it('la gestión de Mi Hucha devuelta al cancelar en sus 14 días: R5 por −0,25 €; la donación del mes sigue igual', async () => {
    const { charge, family, pledge } = await pledgeFirstMonth();
    expect(await cancelInFourteenDays(family.id, pledge.id)).toMatchObject({ status: 'DONE', feeRefundCents: 25 });
    const [f2, r5, ...rest] = await invoicesOf(charge.id);
    expect(rest).toHaveLength(0);
    expect(r5).toMatchObject({ invoiceType: 'R5', rectifiesInvoiceId: f2!.id, baseAmountCents: -21, taxAmountCents: -4, totalAmountCents: -25 });
    expect(r5!.concept).toBe(`Anulación de la gestión · Gestión de Mi Hucha · Biblioteca de aula · Rectifica ${f2!.invoiceNumber}`);
    expect(await purchaseInvoiceBalance(db, charge.id)).toEqual({ ledger: { baseCents: 0, vatCents: 0 }, invoiced: { baseCents: 0, vatCents: 0 } });
    expect(await netOf('INITIATIVE_ESCROW', charge.id)).toBe(1_000);
  });

  it('anular una devolución parcial retenida (la gestión de Mi Hucha con un contracargo tras liquidar): R5 en positivo que vuelve a facturar la gestión', async () => {
    const { organization, campaign, charge, family, pledge, order } = await pledgeFirstMonth();
    await cancelInFourteenDays(family.id, pledge.id);
    expect(await purchaseInvoiceBalance(db, charge.id)).toEqual({ ledger: { baseCents: 0, vatCents: 0 }, invoiced: { baseCents: 0, vatCents: 0 } });
    // La campaña ya se liquidó y llega un contracargo del cobro entero: la devolución de la gestión queda retenida y el aviso, sin asentar.
    await settle(organization.id, campaign.id, 1_000);
    expect((await deliver('CHARGEBACK', order, charge.totalChargedCents)).status).toBe(500);
    expect(await db.partialRefund.findUniqueOrThrow({ where: { contributionId: charge.id } })).toMatchObject({ status: 'ON_HOLD' });
    const { actor } = await verifiedSuperadmin(db);
    expect(await reviewHeldRefund(db, actor, charge.id, { outcome: 'CANCELLED', note: NOTE })).toEqual({ outcome: 'CANCELLED', noticesSettled: 1 });
    // El contracargo de algo ya liquidado no deshace la gestión (queda en revisión): con la devolución anulada, KORUM vuelve a tenerla y la factura la sigue.
    expect(await db.chargebackCase.findUniqueOrThrow({ where: { contributionId: charge.id } })).toMatchObject({ status: 'OPEN' });
    expect(await netOf('KORUM_REVENUE_TOPUP_FEE', charge.id)).toBe(21);
    const invoices = await invoicesOf(charge.id);
    expect(invoices.map((invoice) => [invoice.invoiceType, invoice.totalAmountCents])).toEqual([['F2', 25], ['R5', -25], ['R5', 25]]);
    const positive = invoices[2]!;
    expect(positive).toMatchObject({ rectifiesInvoiceId: invoices[0]!.id, baseAmountCents: 21, taxAmountCents: 4 });
    expect(positive.concept).toBe(`Gestión facturada de nuevo · Gestión de Mi Hucha · Biblioteca de aula · Rectifica ${invoices[0]!.invoiceNumber}`);
    expect(await purchaseInvoiceBalance(db, charge.id)).toEqual({ ledger: { baseCents: 21, vatCents: 4 }, invoiced: { baseCents: 21, vatCents: 4 } });
  });

  it('un contracargo con el dinero aún en la hucha: R5 por la gestión entera, en la misma transacción que su asiento', async () => {
    const { organization, initiative } = await event();
    const ticket = await boughtTicket(organization.id, initiative.id);
    expect(await deliver('CHARGEBACK', ticket.paycometOrder!, ticket.totalChargedCents)).toMatchObject({ status: 200 });
    expect(await db.chargebackCase.count({ where: { contributionId: ticket.id } })).toBe(0);
    const [, r5] = await invoicesOf(ticket.id);
    expect(r5).toMatchObject({ invoiceType: 'R5', baseAmountCents: -45, taxAmountCents: -10, totalAmountCents: -55 });
    expect(await purchaseInvoiceBalance(db, ticket.id)).toEqual({ ledger: { baseCents: 0, vatCents: 0 }, invoiced: { baseCents: 0, vatCents: 0 } });
  });

  it('una devolución confirmada tras liquidar: base y cuota de la gestión salen del libro (N41) y la R5 la anula entera; KORUM asume solo lo que llegó a la entidad', async () => {
    const { organization, initiative } = await event();
    const ticket = await boughtTicket(organization.id, initiative.id);
    await settle(organization.id, initiative.id, 500);
    expect(await deliver('REFUND', ticket.paycometOrder!, ticket.totalChargedCents)).toEqual({ status: 200, outcome: 'PROCESSED' });
    const journal = await db.ledgerJournal.findUniqueOrThrow({ where: { idempotencyKey: `payment:refund-after-settlement:${ticket.id}` }, include: { entries: true } });
    const amountOf = (account: LedgerAccount, direction: 'DEBIT' | 'CREDIT') => journal.entries.filter((entry) => entry.account === account && entry.direction === direction).reduce((sum, entry) => sum + entry.amountCents, 0);
    expect(amountOf('KORUM_REVENUE_TICKET_FEE', 'DEBIT')).toBe(45);
    expect(amountOf('TAX_PAYABLE_VAT', 'DEBIT')).toBe(10);
    expect(amountOf('CHARGEBACK_LOSSES', 'DEBIT')).toBe(500);
    const [, r5] = await invoicesOf(ticket.id);
    expect(r5).toMatchObject({ invoiceType: 'R5', baseAmountCents: -45, taxAmountCents: -10, totalAmountCents: -55 });
    expect(await purchaseInvoiceBalance(db, ticket.id)).toEqual({ ledger: { baseCents: 0, vatCents: 0 }, invoiced: { baseCents: 0, vatCents: 0 } });
  });
});

describe('QA-FIS11 · sin los datos del emisor el dinero no se para', () => {
  it('el cobro entra igual y queda la alerta INVOICE_PENDING; el reintento la emite cuando se configuran y cierra la alerta', async () => {
    const { organization, initiative } = await event('Concierto de invierno');
    await setIssuer(db, false);
    let ticket;
    try {
      // Como el webhook real: lee los datos del emisor antes de la transacción y, sin ellos, no le pasa nada.
      ticket = await boughtTicket(organization.id, initiative.id, { invoicing: null });
      expect(await db.contribution.findUniqueOrThrow({ where: { id: ticket.id } })).toMatchObject({ status: 'COMPLETED' });
      expect(await netOf('KORUM_REVENUE_TICKET_FEE', ticket.id)).toBe(45);
      expect(await db.invoice.count({ where: { contributionId: ticket.id } })).toBe(0);
      expect(await pendingAlert(ticket.id)).toMatchObject({
        type: 'INVOICE_PENDING', severity: 'WARNING', status: 'OPEN', organizationId: organization.id, targetType: 'Contribution', targetId: String(ticket.id),
        detailJson: { contributionId: ticket.id, reason: 'ISSUER_MISSING', action: 'ISSUE' }
      });
      // Mientras siga sin configurar, el reintento no puede hacer nada.
      const idle = await retryPendingInvoices(db, new Date(), 5_000);
      expect(idle.issued).toBe(0);
      expect(idle.stillPending).toBeGreaterThanOrEqual(1);
      expect(await db.invoice.count({ where: { contributionId: ticket.id } })).toBe(0);
    } finally {
      await setIssuer(db, true);
    }
    const retried = await retryPendingInvoices(db, new Date(), 5_000);
    expect(retried.issued).toBeGreaterThanOrEqual(1);
    const [f2] = await invoicesOf(ticket.id);
    expect(f2).toMatchObject({ invoiceType: 'F2', baseAmountCents: 45, taxAmountCents: 10, totalAmountCents: 55, issuerTaxId: ISSUER_NIF });
    expect(await pendingAlert(ticket.id)).toMatchObject({ status: 'RESOLVED' });
  });

  it('una devolución sin los datos del emisor: el dinero vuelve igual, la rectificativa queda pendiente y el reintento la emite', async () => {
    const { organization, initiative } = await event();
    const ticket = await boughtTicket(organization.id, initiative.id);
    await db.initiative.update({ where: { id: initiative.id }, data: { status: 'REFUNDING' } });
    await setIssuer(db, false);
    try {
      expect(await refundContribution(db, mock, ticket.id, '10.0.0.1')).toMatchObject({ refunded: true });
      expect(await db.contribution.findUniqueOrThrow({ where: { id: ticket.id } })).toMatchObject({ status: 'REFUNDED' });
      expect(await invoicesOf(ticket.id)).toHaveLength(1);
      expect(await pendingAlert(ticket.id)).toMatchObject({ status: 'OPEN', detailJson: { contributionId: ticket.id, reason: 'ISSUER_MISSING', action: 'RECTIFY' } });
    } finally {
      await setIssuer(db, true);
    }
    await retryPendingInvoices(db, new Date(), 5_000);
    expect((await invoicesOf(ticket.id)).map((invoice) => [invoice.invoiceType, invoice.totalAmountCents])).toEqual([['F2', 55], ['R5', -55]]);
    expect(await pendingAlert(ticket.id)).toMatchObject({ status: 'RESOLVED' });
    expect(await purchaseInvoiceBalance(db, ticket.id)).toEqual({ ledger: { baseCents: 0, vatCents: 0 }, invoiced: { baseCents: 0, vatCents: 0 } });
  });

  it('un cobro anterior al sprint (sin simplificada ni alerta) no recibe factura retroactiva: lo que se deshaga de él tampoco lleva rectificativa', async () => {
    const { organization, initiative } = await event();
    await setIssuer(db, false);
    let ticket;
    try {
      ticket = await boughtTicket(organization.id, initiative.id, { invoicing: null, track: false });
    } finally {
      await setIssuer(db, true);
    }
    // Como era antes del Sprint 5.20b: la gestión en el libro, sin factura y sin nada pendiente.
    await resolveAlert(db, purchasePendingKey(ticket.id), new Date());
    expect(await inTransaction(db, (tx) => syncPurchaseInvoiceInTx(tx, ticket.id, new Date(), { mayIssue: false, invoicing: INVOICING }))).toBe('NONE');
    await db.initiative.update({ where: { id: initiative.id }, data: { status: 'REFUNDING' } });
    expect(await refundContribution(db, mock, ticket.id, '10.0.0.1')).toMatchObject({ refunded: true });
    expect(await db.invoice.count({ where: { contributionId: ticket.id } })).toBe(0);
    expect(await pendingAlert(ticket.id)).toMatchObject({ status: 'RESOLVED' });
    await retryPendingInvoices(db, new Date(), 5_000);
    expect(await db.invoice.count({ where: { contributionId: ticket.id } })).toBe(0);
  });
});

describe('QA-FIS11 · el NIF emisor cambia entre el cobro y la devolución', () => {
  it('el dinero vuelve igual, la rectificativa queda pendiente (ISSUER_CHANGED) y sale cuando vuelve el NIF con el que se emitió la factura', async () => {
    const { organization, initiative } = await event();
    const ticket = await boughtTicket(organization.id, initiative.id);
    await db.initiative.update({ where: { id: initiative.id }, data: { status: 'REFUNDING' } });
    await db.platformSetting.update({ where: { key: 'invoicing.issuerNif' }, data: { valueJson: nextCif() } });
    invalidateSettingsCache();
    try {
      expect(await refundContribution(db, mock, ticket.id, '10.0.0.1')).toMatchObject({ refunded: true });
      expect(await db.contribution.findUniqueOrThrow({ where: { id: ticket.id } })).toMatchObject({ status: 'REFUNDED' });
      expect(await netOf('KORUM_REVENUE_TICKET_FEE', ticket.id)).toBe(0);
      expect((await invoicesOf(ticket.id)).map((invoice) => invoice.invoiceType)).toEqual(['F2']);
      expect(await pendingAlert(ticket.id)).toMatchObject({ status: 'OPEN', detailJson: { contributionId: ticket.id, reason: 'ISSUER_CHANGED', action: 'RECTIFY' } });
      // El reintento no puede emitirla y la pasa al final de la cola, para que no deje sin turno a las que vienen detrás. La rectificativa del contracargo de un
      // comercio no se reintenta (la decide el Super-Admin) y no se toca.
      const chargebackKey = `INVOICE_RECTIFY_PENDING:${uniqueId('cb')}`;
      const before = new Date(Date.now() - DAY);
      await raiseAlert(db, { type: 'INVOICE_RECTIFY_PENDING', severity: 'WARNING', dedupeKey: chargebackKey, organizationId: organization.id, targetType: 'Invoice', targetId: '0', detail: { cause: 'CHARGEBACK' } }, before);
      const later = new Date(Date.now() + 60_000);
      await retryPendingInvoices(db, later, 5_000);
      expect(await pendingAlert(ticket.id)).toMatchObject({ status: 'OPEN', lastSeenAt: later });
      expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: chargebackKey } })).toMatchObject({ status: 'OPEN', lastSeenAt: before });
      await resolveAlert(db, chargebackKey);
    } finally {
      await setIssuer(db, true);
    }
    await retryPendingInvoices(db, new Date(), 5_000);
    expect((await invoicesOf(ticket.id)).map((invoice) => [invoice.invoiceType, invoice.totalAmountCents])).toEqual([['F2', 55], ['R5', -55]]);
    expect(await pendingAlert(ticket.id)).toMatchObject({ status: 'RESOLVED' });
  });
});

describe('QA-FIS11 · emisiones a la vez', () => {
  it('dos rectificativas distintas de la misma simplificada a la vez que juntas pasarían de lo facturado: solo entra una', async () => {
    const { organization, initiative } = await event();
    const ticket = await boughtTicket(organization.id, initiative.id, { track: false });
    const [f2] = await invoicesOf(ticket.id);
    const rectify = (key: string) =>
      rectifyByDifference(db, { invoiceId: f2!.id, idempotencyKey: key, ...INVOICING, concept: 'Prueba de concurrencia', lines: [{ kind: 'DIGITAL_FEE', baseAmountCents: -33, taxRateBps: 2100, taxAmountCents: -7, totalAmountCents: -40 }] });
    const results = await Promise.allSettled([rectify(`invoice:test:${ticket.id}:a`), rectify(`invoice:test:${ticket.id}:b`)]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect((results.find((result) => result.status === 'rejected') as PromiseRejectedResult).reason).toBeInstanceOf(RangeError);
    expect((await invoicesOf(ticket.id)).map((invoice) => [invoice.invoiceType, invoice.totalAmountCents])).toEqual([['F2', 55], ['R5', -40]]);
  });

  it('cobros y devoluciones simultáneos: números correlativos y sin huecos en cada serie, y la cadena intacta', async () => {
    const events = await Promise.all([event(), event(), event(), event()]);
    const tickets = await Promise.all(events.map(({ organization, initiative }) => pendingTicket(organization.id, initiative.id)));
    const paid = await Promise.all(tickets.map((ticket) => deliver('PAYMENT', ticket.paycometOrder!, ticket.totalChargedCents)));
    expect(paid.every((result) => result.status === 200 && result.outcome === 'PROCESSED')).toBe(true);
    tracked.push(...tickets.map((ticket) => ticket.id));
    // Dos devoluciones y dos facturas completas a la vez, también en otras series.
    for (const { initiative } of events.slice(0, 2)) await db.initiative.update({ where: { id: initiative.id }, data: { status: 'REFUNDING' } });
    const organization = events[0]!.organization;
    const complete = (index: number) =>
      issueCompleteInvoice(db, { idempotencyKey: uniqueId(`factura-${index}`), organizationId: organization.id, issuer: { taxId: ISSUER_NIF, name: ISSUER_NAME }, recipient: { name: 'AFA CEIP de pruebas', taxId: organization.cif!, address: null }, keyring: TEST_KEYRING, concept: 'Servicio de la plataforma KORUM', lines: [{ kind: 'BRACKET_FEE', baseAmountCents: 165, taxRateBps: 2_100, taxAmountCents: 35, totalAmountCents: 200 }] });
    const [refundA, refundB, fullA, fullB] = await Promise.all([refundContribution(db, mock, tickets[0]!.id, '10.0.0.1'), refundContribution(db, mock, tickets[1]!.id, '10.0.0.1'), complete(1), complete(2)]);
    expect([refundA.refunded, refundB.refunded]).toEqual([true, true]);
    expect(fullA.id).not.toBe(fullB.id);

    const mine = await db.invoice.findMany({ where: { OR: [{ contributionId: { in: tickets.map((ticket) => ticket.id) } }, { id: { in: [fullA.id, fullB.id] } }] }, select: { id: true, invoiceNumber: true, series: true } });
    expect(mine.filter((invoice) => invoice.series === 'FS')).toHaveLength(4);
    expect(mine.filter((invoice) => invoice.series === 'RFS')).toHaveLength(2);
    expect(mine.filter((invoice) => invoice.series === 'FAC')).toHaveLength(2);
    expect(new Set(mine.map((invoice) => invoice.invoiceNumber)).size).toBe(mine.length);

    // En cada serie, las de esta prueba llevan números seguidos, en el orden en que se emitieron (sin repetir ni saltar), y nadie más tiene esos números.
    const bySeries = new Map<string, Array<{ id: number; year: string; sequence: number }>>();
    for (const invoice of mine) {
      const [series, year, sequence] = invoice.invoiceNumber.split('-');
      expect(series).toBe(invoice.series);
      bySeries.set(invoice.series, [...(bySeries.get(invoice.series) ?? []), { id: invoice.id, year: year!, sequence: Number(sequence) }]);
    }
    for (const [series, rows] of bySeries) {
      const ordered = [...rows].sort((a, b) => a.id - b.id);
      expect(new Set(ordered.map((row) => row.year)).size, series).toBe(1);
      expect(ordered.map((row) => row.sequence), series).toEqual(ordered.map((_, index) => ordered[0]!.sequence + index));
    }
    expect(await db.invoice.count({ where: { invoiceNumber: { in: mine.map((invoice) => invoice.invoiceNumber) } } })).toBe(mine.length);

    const chain = await verifyInvoiceChain(db);
    const numbers = mine.map((invoice) => invoice.invoiceNumber);
    expect(chain.brokenLinks.filter((number) => numbers.includes(number))).toEqual([]);
    expect(chain.wrongHashes.filter((number) => numbers.includes(number))).toEqual([]);
    expect(chain.wrongLines.filter((number) => numbers.includes(number))).toEqual([]);
  });
});

describe('QA-FIS15 · con el envío a la AEAT encendido, lo registrado es lo del libro (Sprint 5.23)', () => {
  it('una entrada y su devolución: la F2 y su R5 quedan registradas (simulador de la AEAT) con la base y la cuota del libro; la R5, por diferencias, rectifica la F2', async () => {
    await setVerifactuSending(db, true);
    // El NIF tecleado en la consola en minúsculas y con guion se guarda y se lee normalizado: es el que llevan la huella, el QR y el registro.
    await db.platformSetting.update({ where: { key: 'invoicing.issuerNif' }, data: { valueJson: `${ISSUER_NIF.slice(0, 1).toLowerCase()}-${ISSUER_NIF.slice(1)}` } });
    invalidateSettingsCache();
    try {
      const { organization, initiative } = await event('Concierto de invierno');
      const ticket = await boughtTicket(organization.id, initiative.id);
      await db.initiative.update({ where: { id: initiative.id }, data: { status: 'REFUNDING' } });
      expect(await refundContribution(db, mock, ticket.id, '10.0.0.1')).toMatchObject({ refunded: true });
      const [f2, r5] = await invoicesOf(ticket.id);
      for (const invoice of [f2!, r5!]) {
        expect(invoice).toMatchObject({ verifactuStatus: 'PENDING', verifactuEnvironment: 'TEST' });
        expect(invoice.verifactuQrUrl!.startsWith(`${VERIFACTU_QR_TEST_BASE_URL}?nif=${ISSUER_NIF}&numserie=${invoice.invoiceNumber}&`)).toBe(true);
      }

      const simulator = await registerPendingInSimulator(db);
      const after = await invoicesOf(ticket.id);
      expect(after.map((invoice) => invoice.verifactuStatus)).toEqual(['ACCEPTED', 'ACCEPTED']);
      // Lo registrado de cada una es su importe y su cuota, y entre las dos suman lo que el libro reconoce hoy de la compra: nada.
      expect(simulator.records.get(`${ISSUER_NIF}|${f2!.invoiceNumber}`)).toMatchObject({ state: 'Correcto', amountTotal: '0.55', taxTotal: '0.10' });
      expect(simulator.records.get(`${ISSUER_NIF}|${r5!.invoiceNumber}`)).toMatchObject({ state: 'Correcto', amountTotal: '-0.55', taxTotal: '-0.10' });
      expect(await purchaseInvoiceBalance(db, ticket.id)).toEqual({ ledger: { baseCents: 0, vatCents: 0 }, invoiced: { baseCents: 0, vatCents: 0 } });
      const r5Xml = simulator.received.find((entry) => entry.operation === 'REGISTER' && entry.xml.includes(`<sum1:NumSerieFactura>${r5!.invoiceNumber}</sum1:NumSerieFactura>`))!.xml;
      expect(r5Xml).toContain('<sum1:TipoFactura>R5</sum1:TipoFactura>');
      expect(r5Xml).toContain('<sum1:TipoRectificativa>I</sum1:TipoRectificativa>');
      expect(r5Xml).toMatch(new RegExp(`<sum1:FacturasRectificadas>[\\s\\S]*<sum1:NumSerieFactura>${f2!.invoiceNumber}</sum1:NumSerieFactura>[\\s\\S]*</sum1:FacturasRectificadas>`));
      expect([f2!.issuerTaxId, r5!.issuerTaxId]).toEqual([ISSUER_NIF, ISSUER_NIF]);
    } finally {
      await setVerifactuSending(db, false);
      await setIssuer(db, true);
    }
  });
});

describe('QA-FIS11 · cuadre de lo facturado con el libro', () => {
  it('cada compra de este archivo: la F2 más sus R5 suman, base y cuota, lo mismo que su libro mayor; y el libro sigue cuadrado', async () => {
    expect(tracked.length).toBeGreaterThanOrEqual(10);
    for (const contributionId of tracked) {
      const balance = await purchaseInvoiceBalance(db, contributionId);
      expect(balance, `compra ${contributionId}`).not.toBeNull();
      expect(balance!.invoiced, `compra ${contributionId}`).toEqual(balance!.ledger);
      const invoices = await invoicesOf(contributionId);
      expect(invoices[0]?.invoiceType, `compra ${contributionId}`).toBe('F2');
      for (const invoice of invoices) {
        const sums = invoice.lines.reduce((total, line) => ({ base: total.base + line.baseAmountCents, tax: total.tax + line.taxAmountCents, total: total.total + line.totalAmountCents }), { base: 0, tax: 0, total: 0 });
        expect(sums, invoice.invoiceNumber).toEqual({ base: invoice.baseAmountCents, tax: invoice.taxAmountCents, total: invoice.totalAmountCents });
      }
    }
    const trial = await getTrialBalance(db);
    expect(trial.debitCents).toBe(trial.creditCents);
  });
});
