import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SuperadminRequiredError } from '@/core/security/superadmin-guard';
import type { LedgerAccount } from '@/generated/prisma/enums';
import type { KorumPrismaClient } from '@/lib/prisma';
import { resolveChargebackCase } from '@/services/admin/chargeback-cases.service';
import { startSponsorship } from '@/services/checkout/sponsorship.service';
import { retryPendingInvoices } from '@/services/invoicing/invoice-retry';
import { purchaseInvoiceBalance } from '@/services/invoicing/purchase-invoices';
import { decideSponsorChargebackInvoice, SponsorInvoiceDecisionError } from '@/services/invoicing/sponsor-chargeback-invoice';
import { MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { handlePaymentWebhook } from '@/services/payments/paycomet-webhook.service';
import { cifSequence, INVOICING, ISSUER_NIF, QR_SECRET, restoreSettings, setIssuer, snapshotSettings, stubInvoicingEnv, type SettingsSnapshot } from './invoice-support';
import { acceptedTermsFor } from './payment-terms';
import { createInitiative, createOrganization, createTestClient, TEST_HMAC_SECRET, TEST_KEYRING, uniqueId, verifiedSuperadmin } from './test-database';
import { createPayout } from './payout-fixtures';

/**
 * QA-FIS12 · Sprint 5.20b (N41; decisiones 27, 181 y 182) · Contracargos y facturas contra PostgreSQL real.
 *
 * - **La factura de la gestión de un comercio con contracargo** se mantiene salvo que el banco indique fraude: lo decide el Super-Admin en su alerta
 *   `INVOICE_RECTIFY_PENDING`, con su segundo factor y auditoría. **El libro sigue a la factura:** mantenerla vuelve a reconocer la gestión con su cuota contra la
 *   pérdida de KORUM; anularla la saca de sus cuentas y emite la rectificativa (`R1`). Con el caso de contracargo abierto no se anula hasta cerrarlo, y uno ganado
 *   ante el banco no era fraude. Un cobro ya devuelto que después se contracarga sigue el camino de la devolución (su R1 la reintenta la tarea) y no se mantiene.
 * - **N41:** al cerrar perdido el caso de una compra ya liquidada (lo asume KORUM o se reclama a la entidad), la gestión deja de ser ingreso con su cuota y la
 *   factura simplificada se rectifica (`R5`).
 */

const secrets = { accountCode: 'KORUMOCK', terminal: '1', password: 'contraseña-de-integración-contracargos-y-facturas' };
const EXPLANATION = 'Revisado con PAYCOMET: el banco mantuvo el contracargo y no hay más pruebas que aportar.';
/** Un comercio en modo donación (por defecto) con el nivel de 250 €: 37,50 € de gestión y 7,88 € de su IVA encima. */
const FEE = { baseCents: 3_750, vatCents: 788 };
const nextCif = cifSequence(5_400_000);
let db: KorumPrismaClient;
let mock: MockPaycometProvider;
let snapshot: SettingsSnapshot;
let sponsorTerms: Awaited<ReturnType<typeof acceptedTermsFor>>;
let ipSequence = 0;
const created: string[] = [];

beforeAll(async () => {
  stubInvoicingEnv();
  db = createTestClient();
  mock = new MockPaycometProvider({ secrets });
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
  snapshot = await snapshotSettings(db);
  await setIssuer(db, true);
  sponsorTerms = await acceptedTermsFor(db, 'SPONSOR');
});

afterAll(async () => {
  await db.outboxMessage.deleteMany({ where: { organizationId: { in: created }, status: 'PENDING' } });
  await db.opsAlert.updateMany({ where: { organizationId: { in: created }, status: 'OPEN' }, data: { status: 'RESOLVED', resolvedAt: new Date() } });
  await restoreSettings(db, snapshot);
  vi.unstubAllEnvs();
  await db.$disconnect();
});

// Rango propio de subredes (10.81–10.85.x.x): el límite de intentos del pago de comercios agrupa por /24.
const freshIp = () => {
  ipSequence += 1;
  return `10.${81 + (Math.floor(ipSequence / 250) % 5)}.${ipSequence % 250}.9`;
};

const deliver = (kind: 'PAYMENT' | 'CHARGEBACK', order: string, amountCents: number) => {
  const { rawBody, contentType } = mock.buildNotification({ kind, order, amountCents });
  return handlePaymentWebhook(db, mock, rawBody, contentType, new Date(), { qrSecret: QR_SECRET, invoicing: INVOICING, documentsSecret: TEST_HMAC_SECRET });
};

/** Como el webhook real sin los datos del emisor configurados: no le llega ningún contexto de facturación. */
const deliverWithoutIssuer = (kind: 'REFUND' | 'CHARGEBACK', order: string, amountCents: number) => {
  const { rawBody, contentType } = mock.buildNotification({ kind, order, amountCents });
  return handlePaymentWebhook(db, mock, rawBody, contentType, new Date(), { qrSecret: QR_SECRET, documentsSecret: TEST_HMAC_SECRET });
};

async function entity() {
  const organization = await createOrganization(db, { paycometSplitId: uniqueId('split'), kybStatus: 'VERIFIED', cif: nextCif() });
  created.push(organization.id);
  return organization;
}

/** Un comercio en modo donación que paga 250 € por el checkout: entra directo y KORUM le factura la gestión (F1 con el IVA encima). */
async function paidSponsor() {
  const organization = await entity();
  const initiative = await createInitiative(db, organization.id, { status: 'FUNDRAISING', format: 'BUDGET', goalCents: 1_000_000, title: 'Material de la biblioteca' });
  const result = await startSponsorship(
    { db, provider: mock, keyring: TEST_KEYRING, hmacSecret: TEST_HMAC_SECRET },
    {
      orgSlug: organization.slug, initiativeId: initiative.id, locale: 'es', method: 'CARD', tierCents: 25_000, matchingPool: false, businessName: 'Ferretería Sol', taxId: 'B-12345674',
      contactPerson: 'Ana Soler', phone: '600 11 22 33', email: 'tienda@sol.example', sector: 'Ferretería', promo: '10 % en herramientas', promoCode: 'sol10', autoRenew: true,
      address: 'Calle Mayor 12, 28013 Madrid', terms: sponsorTerms
    },
    { session: null, ip: freshIp() }
  );
  if (result.status !== 'REDIRECT') throw new Error(`El pago del comercio no arrancó: ${result.status}`);
  const order = new URL(result.url, 'http://localhost').searchParams.get('pedido')!;
  const contribution = await db.contribution.findUniqueOrThrow({ where: { paycometOrder: order } });
  expect(await deliver('PAYMENT', order, contribution.totalChargedCents)).toMatchObject({ status: 200, outcome: 'PROCESSED' });
  const invoice = await db.invoice.findFirstOrThrow({ where: { sponsorId: contribution.sponsorId!, invoiceType: 'F1' } });
  expect(invoice).toMatchObject({ baseAmountCents: FEE.baseCents, taxAmountCents: FEE.vatCents, totalAmountCents: FEE.baseCents + FEE.vatCents });
  return { organization, initiative, contribution, order, invoice };
}

/** La campaña ya se liquidó: el dinero ya no está en la hucha y el contracargo abre su caso en «Contracargos». */
const settle = (organizationId: string, initiativeId: number, netPaidCents: number) =>
  createPayout(db, { purposeConfirmedAt: new Date(), organizationId, initiativeId, destinationType: 'ORGANIZATION', beneficiaryName: 'AMPA', netPaidCents, korumFeeSettledCents: 0, status: 'EXECUTED' });

async function chargedBack(sponsor: Awaited<ReturnType<typeof paidSponsor>>) {
  expect(await deliver('CHARGEBACK', sponsor.order, sponsor.contribution.totalChargedCents)).toMatchObject({ status: 200 });
  const alert = await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `INVOICE_RECTIFY_PENDING:${sponsor.invoice.id}` } });
  expect(alert).toMatchObject({
    type: 'INVOICE_RECTIFY_PENDING', status: 'OPEN', organizationId: sponsor.organization.id, targetType: 'Invoice', targetId: String(sponsor.invoice.id),
    detailJson: { invoiceNumber: sponsor.invoice.invoiceNumber, contributionId: sponsor.contribution.id, cause: 'CHARGEBACK' }
  });
  return alert;
}

/** Gestión y cuota que el libro reconoce hoy de un cobro, y lo que KORUM asume como pérdida. */
async function feeOnLedger(contributionId: number) {
  const rows = await db.escrowLedgerEntry.groupBy({ by: ['account', 'direction'], where: { journal: { contributionId }, account: { in: ['KORUM_REVENUE_SPONSOR_FEE', 'TAX_PAYABLE_VAT', 'CHARGEBACK_LOSSES'] } }, _sum: { amountCents: true } });
  const credit = (account: LedgerAccount) => rows.filter((row) => row.account === account).reduce((sum, row) => sum + (row.direction === 'CREDIT' ? 1 : -1) * (row._sum.amountCents ?? 0), 0);
  return { baseCents: credit('KORUM_REVENUE_SPONSOR_FEE'), vatCents: credit('TAX_PAYABLE_VAT'), lossCents: 0 - credit('CHARGEBACK_LOSSES') };
}

/** Lo mismo, leído por la iniciativa de cada asiento, como el BI de la consola: debe coincidir con lo del cobro (la campaña solo tiene este comercio). */
async function feeOnInitiative(initiativeId: number) {
  const rows = await db.escrowLedgerEntry.groupBy({ by: ['account', 'direction'], where: { journal: { initiativeId }, account: { in: ['KORUM_REVENUE_SPONSOR_FEE', 'TAX_PAYABLE_VAT', 'CHARGEBACK_LOSSES'] } }, _sum: { amountCents: true } });
  const credit = (account: LedgerAccount) => rows.filter((row) => row.account === account).reduce((sum, row) => sum + (row.direction === 'CREDIT' ? 1 : -1) * (row._sum.amountCents ?? 0), 0);
  return { baseCents: credit('KORUM_REVENUE_SPONSOR_FEE'), vatCents: credit('TAX_PAYABLE_VAT'), lossCents: 0 - credit('CHARGEBACK_LOSSES') };
}

async function decisionJournal(invoiceId: number) {
  const journal = await db.ledgerJournal.findUnique({ where: { idempotencyKey: `invoice:chargeback-decision:${invoiceId}` }, include: { entries: true } });
  return journal ? { kind: journal.kind, entries: Object.fromEntries(journal.entries.map((entry) => [`${entry.direction}:${entry.account}`, entry.amountCents])) } : null;
}

const invoicesOfSponsor = (sponsorId: number) => db.invoice.findMany({ where: { sponsorId }, orderBy: { id: 'asc' } });
const decisionError = (code: string) => (error: unknown) => error instanceof SponsorInvoiceDecisionError && error.code === code;

describe('QA-FIS12 · factura de un comercio con contracargo, con el dinero aún en la hucha', () => {
  it('mantenerla: la gestión vuelve a ser ingreso con su cuota contra la pérdida de KORUM; sin rectificativa, alerta cerrada y auditoría', async () => {
    const sponsor = await paidSponsor();
    const alert = await chargedBack(sponsor);
    // El contracargo sacó de la hucha y de los ingresos el cobro entero, también la gestión y su IVA; no hay caso que revisar.
    expect(await db.chargebackCase.count({ where: { contributionId: sponsor.contribution.id } })).toBe(0);
    expect(await feeOnLedger(sponsor.contribution.id)).toEqual({ baseCents: 0, vatCents: 0, lossCents: 0 });

    const { actor, admin } = await verifiedSuperadmin(db);
    await decideSponsorChargebackInvoice(db, actor, alert.id, 'KEEP');
    expect(await decisionJournal(sponsor.invoice.id)).toEqual({ kind: 'INVOICE_VAT', entries: { 'DEBIT:CHARGEBACK_LOSSES': 4_538, 'CREDIT:KORUM_REVENUE_SPONSOR_FEE': 3_750, 'CREDIT:TAX_PAYABLE_VAT': 788 } });
    expect(await feeOnLedger(sponsor.contribution.id)).toEqual({ baseCents: 3_750, vatCents: 788, lossCents: 4_538 });
    // El asiento de la decisión lleva la campaña: la fila de la iniciativa en el BI cuadra con el libro.
    expect((await db.ledgerJournal.findUniqueOrThrow({ where: { idempotencyKey: `invoice:chargeback-decision:${sponsor.invoice.id}` } })).initiativeId).toBe(sponsor.initiative.id);
    expect(await feeOnInitiative(sponsor.initiative.id)).toEqual(await feeOnLedger(sponsor.contribution.id));
    expect((await invoicesOfSponsor(sponsor.contribution.sponsorId!)).map((invoice) => invoice.invoiceType)).toEqual(['F1']);
    expect(await db.opsAlert.findUniqueOrThrow({ where: { id: alert.id } })).toMatchObject({ status: 'RESOLVED' });
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: 'invoice.chargeback_kept', targetType: 'Invoice', targetId: String(sponsor.invoice.id) } });
    expect(audit).toMatchObject({ actorType: 'USER', actorUserId: admin.id, organizationId: sponsor.organization.id, metadataJson: { invoiceNumber: sponsor.invoice.invoiceNumber, contributionId: sponsor.contribution.id, ledgerAdjusted: true } });
    // Quien llega segundo la encuentra ya decidida.
    await expect(decideSponsorChargebackInvoice(db, actor, alert.id, 'VOID')).rejects.toSatisfy(decisionError('NOT_OPEN'));
    expect(await decisionJournal(sponsor.invoice.id)).toMatchObject({ entries: { 'DEBIT:CHARGEBACK_LOSSES': 4_538 } });
  });

  it('anularla (el banco indica fraude): R1 por la factura entera; el libro ya no tenía la gestión y no se mueve', async () => {
    const sponsor = await paidSponsor();
    const alert = await chargedBack(sponsor);
    const { actor } = await verifiedSuperadmin(db);
    await decideSponsorChargebackInvoice(db, actor, alert.id, 'VOID');
    expect(await decisionJournal(sponsor.invoice.id)).toBeNull();
    expect(await feeOnLedger(sponsor.contribution.id)).toEqual({ baseCents: 0, vatCents: 0, lossCents: 0 });
    const [f1, r1, ...rest] = await invoicesOfSponsor(sponsor.contribution.sponsorId!);
    expect(rest).toHaveLength(0);
    expect(r1).toMatchObject({ invoiceType: 'R1', series: 'REC', rectifiesInvoiceId: f1!.id, baseAmountCents: -3_750, taxAmountCents: -788, totalAmountCents: -4_538, issuerTaxId: ISSUER_NIF, recipientName: f1!.recipientName });
    expect(await db.auditLog.count({ where: { action: 'invoice.rectified', targetId: String(r1!.id) } })).toBe(1);
    expect(await db.auditLog.findFirstOrThrow({ where: { action: 'invoice.chargeback_voided', targetId: String(sponsor.invoice.id) } })).toMatchObject({ metadataJson: { ledgerAdjusted: false } });
    expect(await db.opsAlert.findUniqueOrThrow({ where: { id: alert.id } })).toMatchObject({ status: 'RESOLVED' });
    await expect(decideSponsorChargebackInvoice(db, actor, alert.id, 'KEEP')).rejects.toSatisfy(decisionError('NOT_OPEN'));
  });

  it('solo un Super-Admin con el segundo factor reciente: si caducó no se decide nada', async () => {
    const sponsor = await paidSponsor();
    const alert = await chargedBack(sponsor);
    const { actor } = await verifiedSuperadmin(db);
    await expect(decideSponsorChargebackInvoice(db, actor, alert.id, 'VOID', new Date(Date.now() + 30 * 60_000))).rejects.toBeInstanceOf(SuperadminRequiredError);
    expect(await db.opsAlert.findUniqueOrThrow({ where: { id: alert.id } })).toMatchObject({ status: 'OPEN' });
    expect(await invoicesOfSponsor(sponsor.contribution.sponsorId!)).toHaveLength(1);
    // Una alerta que no es de esta decisión no se puede usar para ella.
    const other = await db.opsAlert.create({ data: { type: 'INVOICE_PENDING', severity: 'WARNING', status: 'OPEN', dedupeKey: uniqueId('INVOICE_PENDING:prueba'), organizationId: sponsor.organization.id, targetType: 'Invoice', targetId: String(sponsor.invoice.id), detailJson: { cause: 'CHARGEBACK', contributionId: sponsor.contribution.id } } });
    await expect(decideSponsorChargebackInvoice(db, actor, other.id, 'VOID')).rejects.toSatisfy(decisionError('NOT_FOUND'));
    await db.opsAlert.update({ where: { id: other.id }, data: { status: 'RESOLVED', resolvedAt: new Date() } });
  });
});

describe('QA-FIS12 · factura de un comercio con contracargo tras liquidar (caso en revisión)', () => {
  it('con el caso abierto no se anula (CASE_OPEN); ganado ante el banco no era fraude (CHARGEBACK_WON) y se mantiene sin mover el libro', async () => {
    const sponsor = await paidSponsor();
    await settle(sponsor.organization.id, sponsor.initiative.id, 25_000);
    const alert = await chargedBack(sponsor);
    const chargebackCase = await db.chargebackCase.findUniqueOrThrow({ where: { contributionId: sponsor.contribution.id } });
    expect(chargebackCase).toMatchObject({ status: 'OPEN', kind: 'SETTLED' });
    // Lo que estaba fuera de la hucha espera en revisión: la gestión sigue en el libro hasta cerrar el caso.
    expect(await feeOnLedger(sponsor.contribution.id)).toEqual({ baseCents: 3_750, vatCents: 788, lossCents: 0 });
    const { actor } = await verifiedSuperadmin(db);
    await expect(decideSponsorChargebackInvoice(db, actor, alert.id, 'VOID')).rejects.toSatisfy(decisionError('CASE_OPEN'));
    expect(await db.opsAlert.findUniqueOrThrow({ where: { id: alert.id } })).toMatchObject({ status: 'OPEN' });

    expect(await resolveChargebackCase(db, actor, chargebackCase.id, { outcome: 'WON', explanation: EXPLANATION })).toMatchObject({ outcome: 'WON' });
    // La gestión de un comercio no se toca al cerrar el caso: solo con su decisión (decisión 182).
    expect(await feeOnLedger(sponsor.contribution.id)).toEqual({ baseCents: 3_750, vatCents: 788, lossCents: 0 });
    await expect(decideSponsorChargebackInvoice(db, actor, alert.id, 'VOID')).rejects.toSatisfy(decisionError('CHARGEBACK_WON'));
    await decideSponsorChargebackInvoice(db, actor, alert.id, 'KEEP');
    expect(await decisionJournal(sponsor.invoice.id)).toBeNull();
    expect(await db.auditLog.findFirstOrThrow({ where: { action: 'invoice.chargeback_kept', targetId: String(sponsor.invoice.id) } })).toMatchObject({ metadataJson: { ledgerAdjusted: false } });
    expect((await invoicesOfSponsor(sponsor.contribution.sponsorId!)).map((invoice) => invoice.invoiceType)).toEqual(['F1']);
  });

  it('perdido y asumido por KORUM: anularla saca la gestión y su cuota de la pérdida y emite la R1', async () => {
    const sponsor = await paidSponsor();
    await settle(sponsor.organization.id, sponsor.initiative.id, 25_000);
    const alert = await chargedBack(sponsor);
    const chargebackCase = await db.chargebackCase.findUniqueOrThrow({ where: { contributionId: sponsor.contribution.id } });
    const { actor } = await verifiedSuperadmin(db);
    await resolveChargebackCase(db, actor, chargebackCase.id, { outcome: 'ASSUMED_BY_KORUM', korumReason: 'PLATFORM_ERROR', explanation: EXPLANATION });
    const lostBefore = (await feeOnLedger(sponsor.contribution.id)).lossCents;
    expect(lostBefore).toBe(chargebackCase.amountCents);
    await decideSponsorChargebackInvoice(db, actor, alert.id, 'VOID');
    expect(await decisionJournal(sponsor.invoice.id)).toEqual({ kind: 'INVOICE_VAT', entries: { 'CREDIT:CHARGEBACK_LOSSES': 4_538, 'DEBIT:KORUM_REVENUE_SPONSOR_FEE': 3_750, 'DEBIT:TAX_PAYABLE_VAT': 788 } });
    expect(await feeOnLedger(sponsor.contribution.id)).toEqual({ baseCents: 0, vatCents: 0, lossCents: lostBefore - 4_538 });
    expect((await db.ledgerJournal.findUniqueOrThrow({ where: { idempotencyKey: `invoice:chargeback-decision:${sponsor.invoice.id}` } })).initiativeId).toBe(sponsor.initiative.id);
    expect(await feeOnInitiative(sponsor.initiative.id)).toEqual(await feeOnLedger(sponsor.contribution.id));
    expect((await invoicesOfSponsor(sponsor.contribution.sponsorId!)).map((invoice) => [invoice.invoiceType, invoice.totalAmountCents])).toEqual([['F1', 4_538], ['R1', -4_538]]);
    expect(await db.auditLog.findFirstOrThrow({ where: { action: 'invoice.chargeback_voided', targetId: String(sponsor.invoice.id) } })).toMatchObject({ metadataJson: { ledgerAdjusted: true } });
  });
});

// ---------- N41: la gestión de una compra al cerrar perdido su caso ----------

async function settledTicket() {
  const organization = await entity();
  const event = await createInitiative(db, organization.id, { status: 'FUNDRAISING', format: 'TICKETING', ticketSubtype: 'EVENT', goalCents: 50_000, ticketMax: 100, ticketPriceCents: 500, title: 'Festival de primavera' });
  const ticket = await db.contribution.create({
    data: { organizationId: organization.id, initiativeId: event.id, fiscalYear: 2026, type: 'TICKET', ticketQuantity: 1, amountCents: 500, totalChargedCents: 555, paymentMethod: 'CARD', paycometOrder: uniqueId('ORD'), status: 'PENDING', guestEmail: `${uniqueId('comprador')}@pruebas.example` }
  });
  expect(await deliver('PAYMENT', ticket.paycometOrder!, 555)).toEqual({ status: 200, outcome: 'PROCESSED' });
  await settle(organization.id, event.id, 500);
  await deliver('CHARGEBACK', ticket.paycometOrder!, 555);
  const chargebackCase = await db.chargebackCase.findUniqueOrThrow({ where: { contributionId: ticket.id } });
  expect(chargebackCase).toMatchObject({ status: 'OPEN', kind: 'SETTLED', chargedCents: 555, amountCents: 555, claimableCents: 500 });
  // Mientras el caso está abierto la venta sigue: la gestión sigue facturada y en el libro.
  expect(await purchaseInvoiceBalance(db, ticket.id)).toEqual({ ledger: { baseCents: 45, vatCents: 10 }, invoiced: { baseCents: 45, vatCents: 10 } });
  return { organization, ticket, chargebackCase };
}

async function resolutionJournal(caseId: number) {
  const journal = await db.ledgerJournal.findUniqueOrThrow({ where: { idempotencyKey: `chargeback:resolution:${caseId}` }, include: { entries: true } });
  return Object.fromEntries(journal.entries.map((entry) => [`${entry.direction}:${entry.account}`, entry.amountCents]));
}

const purchaseInvoices = (contributionId: number) => db.invoice.findMany({ where: { contributionId }, orderBy: { id: 'asc' } });

describe('QA-FIS12 · N41: cerrar perdido el caso de una compra ya liquidada deshace su gestión y rectifica su factura', () => {
  it('lo asume KORUM: base y cuota de la gestión salen del libro, el resto es pérdida, y la R5 deja lo facturado a cero', async () => {
    const { ticket, chargebackCase } = await settledTicket();
    const { actor } = await verifiedSuperadmin(db);
    await resolveChargebackCase(db, actor, chargebackCase.id, { outcome: 'ASSUMED_BY_KORUM', korumReason: 'PLATFORM_ERROR', explanation: EXPLANATION });
    expect(await resolutionJournal(chargebackCase.id)).toEqual({ 'DEBIT:KORUM_REVENUE_TICKET_FEE': 45, 'DEBIT:TAX_PAYABLE_VAT': 10, 'DEBIT:CHARGEBACK_LOSSES': 500, 'CREDIT:CHARGEBACKS_IN_REVIEW': 555 });
    const [f2, r5, ...rest] = await purchaseInvoices(ticket.id);
    expect(rest).toHaveLength(0);
    expect(r5).toMatchObject({ invoiceType: 'R5', rectifiesInvoiceId: f2!.id, baseAmountCents: -45, taxAmountCents: -10, totalAmountCents: -55 });
    expect(await purchaseInvoiceBalance(db, ticket.id)).toEqual({ ledger: { baseCents: 0, vatCents: 0 }, invoiced: { baseCents: 0, vatCents: 0 } });
  });

  it('se reclama a la entidad: lo que llegó a la campaña es su deuda, la gestión sale del libro con su cuota (nunca se reclama) y la R5 la rectifica', async () => {
    const { ticket, chargebackCase } = await settledTicket();
    const { actor } = await verifiedSuperadmin(db);
    expect(await resolveChargebackCase(db, actor, chargebackCase.id, { outcome: 'CLAIMED_FROM_ENTITY', reason: 'EVENT_NOT_HELD', explanation: EXPLANATION })).toMatchObject({ claimedCents: 500 });
    expect(await resolutionJournal(chargebackCase.id)).toEqual({ 'DEBIT:ORG_CLAIMS_RECEIVABLE': 500, 'DEBIT:KORUM_REVENUE_TICKET_FEE': 45, 'DEBIT:TAX_PAYABLE_VAT': 10, 'CREDIT:CHARGEBACKS_IN_REVIEW': 555 });
    expect((await purchaseInvoices(ticket.id)).map((invoice) => [invoice.invoiceType, invoice.totalAmountCents])).toEqual([['F2', 55], ['R5', -55]]);
    expect(await purchaseInvoiceBalance(db, ticket.id)).toEqual({ ledger: { baseCents: 0, vatCents: 0 }, invoiced: { baseCents: 0, vatCents: 0 } });
  });

  it('ganado ante el banco: la venta sigue, la gestión sigue siendo ingreso y no hay rectificativa', async () => {
    const { ticket, chargebackCase } = await settledTicket();
    const { actor } = await verifiedSuperadmin(db);
    await resolveChargebackCase(db, actor, chargebackCase.id, { outcome: 'WON', explanation: EXPLANATION });
    expect(await resolutionJournal(chargebackCase.id)).toEqual({ 'DEBIT:PSP_CLEARING': 555, 'CREDIT:CHARGEBACKS_IN_REVIEW': 555 });
    expect((await purchaseInvoices(ticket.id)).map((invoice) => invoice.invoiceType)).toEqual(['F2']);
    expect(await purchaseInvoiceBalance(db, ticket.id)).toEqual({ ledger: { baseCents: 45, vatCents: 10 }, invoiced: { baseCents: 45, vatCents: 10 } });
  });
});

describe('QA-FIS12 · comercio devuelto y después contracargado', () => {
  /** Devolución desde el panel de PAYCOMET sin los datos del emisor: el dinero vuelve, la gestión sale del libro y la R1 queda pendiente. */
  async function refundedWithoutRectification() {
    const sponsor = await paidSponsor();
    expect(await deliverWithoutIssuer('REFUND', sponsor.order, sponsor.contribution.totalChargedCents)).toMatchObject({ status: 200 });
    expect(await db.contribution.findUniqueOrThrow({ where: { id: sponsor.contribution.id } })).toMatchObject({ status: 'REFUNDED' });
    expect(await feeOnLedger(sponsor.contribution.id)).toMatchObject({ baseCents: 0, vatCents: 0 });
    const alert = await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `INVOICE_RECTIFY_PENDING:${sponsor.invoice.id}` } });
    expect(alert).toMatchObject({ status: 'OPEN', detailJson: { contributionId: sponsor.contribution.id, cause: 'REFUND' } });
    return { sponsor, alert };
  }

  it('el contracargo no convierte la alerta en una decisión de contracargo: sigue siendo de la devolución y la R1 sale con el reintento', async () => {
    const { sponsor, alert } = await refundedWithoutRectification();
    expect(await deliverWithoutIssuer('CHARGEBACK', sponsor.order, sponsor.contribution.totalChargedCents)).toMatchObject({ status: 200 });
    expect(await db.opsAlert.findUniqueOrThrow({ where: { id: alert.id } })).toMatchObject({ status: 'OPEN', detailJson: { contributionId: sponsor.contribution.id, cause: 'REFUND' } });
    // No es una decisión del Super-Admin: «mantener» no puede volver a reconocer como ingreso una gestión ya devuelta.
    const { actor } = await verifiedSuperadmin(db);
    await expect(decideSponsorChargebackInvoice(db, actor, alert.id, 'KEEP')).rejects.toSatisfy(decisionError('NOT_FOUND'));
    expect(await decisionJournal(sponsor.invoice.id)).toBeNull();

    await retryPendingInvoices(db, new Date(), 5_000);
    expect((await invoicesOfSponsor(sponsor.contribution.sponsorId!)).map((invoice) => [invoice.invoiceType, invoice.totalAmountCents])).toEqual([['F1', 4_538], ['R1', -4_538]]);
    expect(await db.opsAlert.findUniqueOrThrow({ where: { id: alert.id } })).toMatchObject({ status: 'RESOLVED' });
    expect(await feeOnLedger(sponsor.contribution.id)).toMatchObject({ baseCents: 0, vatCents: 0 });
  });

  it('segunda barrera: una alerta de contracargo de un cobro ya devuelto no se mantiene (ALREADY_REFUNDED) y sí se anula, sin mover el libro', async () => {
    const { sponsor, alert } = await refundedWithoutRectification();
    // Como una alerta escrita antes de la corrección: la misma clave con la causa del contracargo.
    await db.opsAlert.update({ where: { id: alert.id }, data: { detailJson: { invoiceNumber: sponsor.invoice.invoiceNumber, contributionId: sponsor.contribution.id, cause: 'CHARGEBACK' } } });
    const { actor } = await verifiedSuperadmin(db);
    await expect(decideSponsorChargebackInvoice(db, actor, alert.id, 'KEEP')).rejects.toSatisfy(decisionError('ALREADY_REFUNDED'));
    expect(await db.opsAlert.findUniqueOrThrow({ where: { id: alert.id } })).toMatchObject({ status: 'OPEN' });
    expect(await decisionJournal(sponsor.invoice.id)).toBeNull();

    await decideSponsorChargebackInvoice(db, actor, alert.id, 'VOID');
    expect(await decisionJournal(sponsor.invoice.id)).toBeNull();
    expect(await feeOnLedger(sponsor.contribution.id)).toMatchObject({ baseCents: 0, vatCents: 0 });
    expect((await invoicesOfSponsor(sponsor.contribution.sponsorId!)).map((invoice) => [invoice.invoiceType, invoice.totalAmountCents])).toEqual([['F1', 4_538], ['R1', -4_538]]);
    expect(await db.opsAlert.findUniqueOrThrow({ where: { id: alert.id } })).toMatchObject({ status: 'RESOLVED' });
  });
});
