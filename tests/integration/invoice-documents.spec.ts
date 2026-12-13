import { madridYear } from '@/core/privacy/retention-policy';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { purgeInvoiceRecipients } from '@/core/privacy/retention-sponsors';
import { readPurchaseInvoiceLink } from '@/core/tax/purchase-invoice-link';
import type { MemberRole } from '@/generated/prisma/enums';
import type { Db } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { downloadConsoleInvoice, downloadPayoutInvoice } from '@/repositories/invoice-document.repository';
import { TenantAccessError, type SessionActor } from '@/repositories/tenant-guard';
import { startSponsorship } from '@/services/checkout/sponsorship.service';
import { dispatchOutbox, type OutboxDeps } from '@/services/email/outbox-processor';
import { PreviewEmailProvider } from '@/services/email/preview-email-provider';
import { renderPurchaseInvoicePdf } from '@/services/invoicing/invoice-document.service';
import { issueCompleteInvoice, verifyInvoiceChain } from '@/services/invoicing/invoice.service';
import { MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { handlePaymentWebhook } from '@/services/payments/paycomet-webhook.service';
import { refundContribution } from '@/services/payments/payment-reversals';
import { cifSequence, INVOICING, invoiceDocumentTexts, ISSUER_NAME, ISSUER_NIF, QR_SECRET, restoreSettings, setIssuer, snapshotSettings, stubInvoicingEnv, type SettingsSnapshot } from './invoice-support';
import { acceptedTermsFor } from './payment-terms';
import { createInitiative, createOrganization, createTestClient, createUser, TEST_HMAC_SECRET, TEST_KEYRING, uniqueId } from './test-database';
import es from '../../messages/es.json';
import { createPayout } from './payout-fixtures';

/**
 * QA-FIS11 · Sprint 5.20b (decisiones 21 y 183; tabla de plazos §3.1) · Las facturas como documentos, contra PostgreSQL real:
 *
 * - El PDF de la compra (la simplificada con sus rectificativas) y el email del recibo, con el bloque de la factura y su enlace firmado (o «se está preparando»).
 * - Quién descarga cuál: en el panel, solo quien firma por la entidad, con su segundo factor y solo las facturas de sus liquidaciones; en la consola, el
 *   Super-Admin con su segundo factor (también la de una entidad cerrada: es de KORUM y no forma parte de la copia bloqueada). Cada descarga y cada sondeo
 *   quedan en la auditoría.
 * - El destinatario de una factura completa se borra 6 años después del cierre de su ejercicio, y la base no deja tocarlo para nada más.
 */

const secrets = { accountCode: 'KORUMOCK', terminal: '1', password: 'contraseña-de-integración-documentos-de-facturas' };
const t = invoiceDocumentTexts();
const nextCif = cifSequence(5_500_000);
const ADDRESS = { fiscalAddress: 'Carrer de la Pau, 12', postalCode: '08001', city: 'Barcelona' };
const PAYOUT_LINES = [
  { kind: 'BRACKET_FEE' as const, baseAmountCents: 165, taxRateBps: 2_100, taxAmountCents: 35, totalAmountCents: 200 },
  { kind: 'GATEWAY_FEE' as const, baseAmountCents: 83, taxRateBps: 2_100, taxAmountCents: 17, totalAmountCents: 100 }
];
let db: KorumPrismaClient;
let mock: MockPaycometProvider;
let snapshot: SettingsSnapshot;
let sponsorTerms: Awaited<ReturnType<typeof acceptedTermsFor>>;
let ipSequence = 0;
const created: string[] = [];
/** Facturas completas con destinatario creadas aquí: la prueba del borrado las mira. */
const withRecipient: number[] = [];
const ROLLBACK = new Error('rollback de la prueba');
/** Lo que recorre toda la base (la purga de destinatarios) se prueba en una transacción que se deshace al final. */
async function inRollback(fn: (tx: Db) => Promise<void>): Promise<void> {
  await expect(
    db.$transaction(
      async (tx) => {
        await fn(tx);
        throw ROLLBACK;
      },
      { timeout: 180_000, maxWait: 30_000 }
    )
  ).rejects.toBe(ROLLBACK);
}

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

// Rango propio de subredes (10.86–10.90.x.x): el límite de intentos del pago de comercios agrupa por /24.
const freshIp = () => {
  ipSequence += 1;
  return `10.${86 + (Math.floor(ipSequence / 250) % 5)}.${ipSequence % 250}.9`;
};

const deliver = (kind: 'PAYMENT' | 'REFUND', order: string, amountCents: number, invoicing: typeof INVOICING | null = INVOICING) => {
  const { rawBody, contentType } = mock.buildNotification({ kind, order, amountCents });
  return handlePaymentWebhook(db, mock, rawBody, contentType, new Date(), { qrSecret: QR_SECRET, documentsSecret: TEST_HMAC_SECRET, ...(invoicing ? { invoicing } : {}) });
};

/** El texto del PDF tal como se lee: las cadenas escapan los paréntesis y los caracteres que no son ASCII (en octal, WinAnsi). */
const pdfText = (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1').replace(/\\([0-7]{3}|[()\\])/g, (_match, code: string) => (code.length === 3 ? String.fromCharCode(parseInt(code, 8)) : code));
const signer = (userId: string, organizationId: string, role: MemberRole = 'DIRECTOR', secondFactor = true): Extract<SessionActor, { kind: 'user' }> => ({ kind: 'user', userId, isSuperadmin: false, memberships: [{ organizationId, role }], secondFactor });

async function entity(overrides: Parameters<typeof createOrganization>[1] = {}) {
  const organization = await createOrganization(db, { paycometSplitId: uniqueId('split'), kybStatus: 'VERIFIED', cif: nextCif(), ...ADDRESS, ...overrides });
  created.push(organization.id);
  const director = await createUser(db, { twoFactorEnabled: true });
  const cosigner = await createUser(db, { twoFactorEnabled: true });
  await db.organizationMember.createMany({ data: [{ organizationId: organization.id, userId: director.id, role: 'DIRECTOR' }, { organizationId: organization.id, userId: cosigner.id, role: 'COSIGNER' }] });
  return { organization, director: signer(director.id, organization.id), cosigner: signer(cosigner.id, organization.id, 'COSIGNER') };
}

/** Una entrada de 5 € con 0,55 € de Gastos de gestión digital, cobrada (con o sin los datos del emisor). */
async function boughtTicket(organizationId: string, invoicing: typeof INVOICING | null = INVOICING) {
  const event = await createInitiative(db, organizationId, { status: 'FUNDRAISING', format: 'TICKETING', ticketSubtype: 'EVENT', goalCents: 50_000, ticketMax: 100, ticketPriceCents: 500, title: 'Festival de primavera' });
  const ticket = await db.contribution.create({
    data: { organizationId, initiativeId: event.id, fiscalYear: 2026, type: 'TICKET', ticketQuantity: 1, amountCents: 500, totalChargedCents: 555, paymentMethod: 'CARD', paycometOrder: uniqueId('ORD'), status: 'PENDING', guestEmail: `${uniqueId('comprador')}@pruebas.example` }
  });
  expect(await deliver('PAYMENT', ticket.paycometOrder!, 555, invoicing)).toEqual({ status: 200, outcome: 'PROCESSED' });
  return { event, ticket };
}

/** Factura completa de una liquidación ya hecha a la entidad (lo que emite la aprobación), con su NIF y su domicilio. */
async function payoutInvoice(organization: { id: string; legalName: string; cif: string | null }) {
  const initiative = await createInitiative(db, organization.id, { status: 'CLOSED', format: 'BUDGET', goalCents: 3_000, title: 'Toldos para el patio' });
  const payout = await createPayout(db, { purposeConfirmedAt: new Date(), organizationId: organization.id, initiativeId: initiative.id, destinationType: 'ORGANIZATION', beneficiaryName: organization.legalName, netPaidCents: 2_700, korumFeeSettledCents: 200, status: 'EXECUTED' });
  const invoice = await issueCompleteInvoice(db, {
    idempotencyKey: `invoice:payout:${payout.id}`, organizationId: organization.id, issuer: { taxId: ISSUER_NIF, name: ISSUER_NAME }, keyring: TEST_KEYRING, payoutId: payout.id,
    recipient: { name: organization.legalName, taxId: organization.cif!, address: 'Carrer de la Pau, 12, 08001 Barcelona, Barcelona' },
    concept: 'Servicio de la plataforma KORUM · Liquidación de «Toldos para el patio»', lines: PAYOUT_LINES
  });
  withRecipient.push(invoice.id);
  return invoice;
}

/** Un comercio en modo donación que paga: KORUM le factura la gestión (una factura completa de la entidad, pero no de sus liquidaciones). */
async function sponsorInvoice(organizationSlug: string, organizationId: string) {
  const initiative = await createInitiative(db, organizationId, { status: 'FUNDRAISING', format: 'BUDGET', goalCents: 1_000_000 });
  const result = await startSponsorship(
    { db, provider: mock, keyring: TEST_KEYRING, hmacSecret: TEST_HMAC_SECRET },
    {
      orgSlug: organizationSlug, initiativeId: initiative.id, locale: 'es', method: 'CARD', tierCents: 10_000, matchingPool: false, businessName: 'Ferretería Sol', taxId: 'B-12345674',
      contactPerson: 'Ana Soler', phone: '600 11 22 33', email: 'tienda@sol.example', sector: 'Ferretería', promo: '10 % en herramientas', promoCode: 'sol10', autoRenew: false,
      address: 'Calle Mayor 12, 28013 Madrid', terms: sponsorTerms
    },
    { session: null, ip: freshIp() }
  );
  if (result.status !== 'REDIRECT') throw new Error(`El pago del comercio no arrancó: ${result.status}`);
  const order = new URL(result.url, 'http://localhost').searchParams.get('pedido')!;
  const contribution = await db.contribution.findUniqueOrThrow({ where: { paycometOrder: order } });
  expect(await deliver('PAYMENT', order, contribution.totalChargedCents)).toMatchObject({ status: 200, outcome: 'PROCESSED' });
  const invoice = await db.invoice.findFirstOrThrow({ where: { sponsorId: contribution.sponsorId!, invoiceType: 'F1' } });
  withRecipient.push(invoice.id);
  return invoice;
}

async function consoleActor(secondFactor = true): Promise<Extract<SessionActor, { kind: 'user' }>> {
  const admin = await createUser(db, { isSuperadmin: true, twoFactorEnabled: true });
  return { kind: 'user', userId: admin.id, isSuperadmin: true, memberships: [], secondFactor };
}

const auditsOf = (actorUserId: string, action: string) => db.auditLog.findMany({ where: { actorUserId, action }, orderBy: { id: 'asc' } });

describe('QA-FIS11 · el PDF de la factura de una compra', () => {
  it('la simplificada y su rectificativa en un solo PDF, con «IVA incluido» y sin datos de quien compra', async () => {
    const { organization } = await entity();
    const { event, ticket } = await boughtTicket(organization.id);
    await db.initiative.update({ where: { id: event.id }, data: { status: 'REFUNDING' } });
    expect(await refundContribution(db, mock, ticket.id, '10.0.0.1')).toMatchObject({ refunded: true });
    const [f2, r5] = await db.invoice.findMany({ where: { contributionId: ticket.id }, orderBy: { id: 'asc' } });

    const pdf = await renderPurchaseInvoicePdf(db, ticket.id, 'es', t);
    expect(pdf).toMatchObject({ invoiceNumber: f2!.invoiceNumber, organizationId: organization.id });
    const text = pdfText(pdf!.bytes);
    expect(text.startsWith('%PDF')).toBe(true);
    for (const expected of [f2!.invoiceNumber, r5!.invoiceNumber, 'Factura simplificada', 'Factura rectificativa simplificada', 'IVA incluido', ISSUER_NIF, 'Gastos de gestión digital']) expect(text).toContain(expected);
    expect(text).not.toContain('Destinatario');
    expect(text).not.toContain(ticket.guestEmail!);
  });

  it('una compra sin factura (una donación, o con la factura aún pendiente) no tiene PDF', async () => {
    const { organization } = await entity();
    const campaign = await createInitiative(db, organization.id, { status: 'FUNDRAISING', format: 'BUDGET', goalCents: 100_000 });
    const donation = await db.contribution.create({ data: { organizationId: organization.id, initiativeId: campaign.id, fiscalYear: 2026, type: 'DONATION', amountCents: 2_500, totalChargedCents: 2_500, paymentMethod: 'BIZUM', paycometOrder: uniqueId('ORD'), status: 'PENDING' } });
    expect(await deliver('PAYMENT', donation.paycometOrder!, 2_500)).toEqual({ status: 200, outcome: 'PROCESSED' });
    expect(await renderPurchaseInvoicePdf(db, donation.id, 'es', t)).toBeNull();
    await setIssuer(db, false);
    try {
      const { ticket } = await boughtTicket(organization.id, null);
      expect(await renderPurchaseInvoicePdf(db, ticket.id, 'es', t)).toBeNull();
    } finally {
      await setIssuer(db, true);
    }
  });
});

describe('QA-FIS11 · el email del recibo lleva la factura simplificada', () => {
  const deps = (provider: PreviewEmailProvider): OutboxDeps => ({
    keyring: () => TEST_KEYRING,
    provider: async () => provider,
    sender: async () => ({ fromAddress: 'no-responder@korum.test', fromName: 'KORUM', replyTo: 'ayuda@korum.test' }),
    appUrl: () => 'https://korum.test',
    qrSecret: () => QR_SECRET,
    documentsSecret: () => TEST_HMAC_SECRET
  });

  async function sentPass(contributionId: number) {
    const message = await db.outboxMessage.findUniqueOrThrow({ where: { idempotencyKey: `ticket.pass:${contributionId}` } });
    expect(message.payloadJson).toMatchObject({ contributionId });
    const provider = new PreviewEmailProvider({ writeFiles: false });
    expect(await dispatchOutbox(db, deps(provider), { limit: 5, ids: [message.id] })).toMatchObject({ sent: 1 });
    expect(provider.sent).toHaveLength(1);
    return provider.sent[0]!;
  }

  const linkIn = (text: string) => {
    const match = /https:\/\/korum\.test\/api\/factura\?t=([^&\s]+)&lang=es/.exec(text);
    expect(match, 'enlace a la factura').not.toBeNull();
    return decodeURIComponent(match![1]!);
  };

  it('con la factura emitida: su número, sus importes y el enlace firmado al PDF, que solo abre esa compra', async () => {
    const { organization } = await entity();
    const { ticket } = await boughtTicket(organization.id);
    const f2 = await db.invoice.findFirstOrThrow({ where: { contributionId: ticket.id, invoiceType: 'F2' } });
    const email = await sentPass(ticket.id);
    expect(email.text).toContain(es.email.invoice.title);
    expect(email.text).toContain(f2.invoiceNumber);
    expect(email.text).toContain(es.email.invoice.line.DIGITAL_FEE);
    expect(email.html).toContain(es.email.invoice.title);
    const token = linkIn(email.text);
    expect(readPurchaseInvoiceLink(TEST_HMAC_SECRET, token)).toBe(ticket.id);
    // Con la firma tocada, o la de otra compra, no abre nada.
    const [id, signature] = token.split('.');
    expect(readPurchaseInvoiceLink(TEST_HMAC_SECRET, `${Number(id) + 1}.${signature}`)).toBeNull();
    expect(readPurchaseInvoiceLink(TEST_HMAC_SECRET, `${id}.${'0'.repeat(64)}`)).toBeNull();
    expect(readPurchaseInvoiceLink('otro-secreto-de-pruebas-0123456789abcdef', token)).toBeNull();
    // Un solo email y la factura por enlace: no va adjunta (los adjuntos son los del pase).
    expect((email.attachments ?? []).filter((attachment) => attachment.contentType === 'application/pdf' || attachment.filename.toLowerCase().endsWith('.pdf'))).toEqual([]);
  });

  it('con la factura pendiente (faltan los datos del emisor): dice que se está preparando y deja el mismo enlace', async () => {
    const { organization } = await entity();
    await setIssuer(db, false);
    let contributionId: number;
    try {
      contributionId = (await boughtTicket(organization.id, null)).ticket.id;
    } finally {
      await setIssuer(db, true);
    }
    expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `INVOICE_PENDING:Contribution:${contributionId}` } })).toMatchObject({ status: 'OPEN' });
    const email = await sentPass(contributionId);
    expect(email.text).toContain(es.email.invoice.pending);
    expect(email.text).not.toContain(es.email.invoice.line.DIGITAL_FEE);
    expect(readPurchaseInvoiceLink(TEST_HMAC_SECRET, linkIn(email.text))).toBe(contributionId);
  });
});

describe('QA-FIS11 · descargar la factura de una liquidación desde el panel', () => {
  it('quien firma por la entidad, con su segundo factor: el PDF con su NIF y su domicilio, y la descarga en la auditoría', async () => {
    const { organization, director, cosigner } = await entity();
    const invoice = await payoutInvoice(organization);
    for (const actor of [director, cosigner]) {
      const pdf = await downloadPayoutInvoice(db, actor, organization.id, invoice.id, 'es', t);
      expect(pdf).toMatchObject({ invoiceNumber: invoice.invoiceNumber, organizationId: organization.id });
      const text = pdfText(pdf!.bytes);
      expect(text.startsWith('%PDF')).toBe(true);
      for (const expected of [invoice.invoiceNumber, 'Destinatario', organization.cif!, 'Carrer de la Pau, 12', 'Comisión de la plataforma por la campaña', 'Coste de la pasarela de pago']) expect(text).toContain(expected);
      expect(text).not.toContain('IVA incluido');
      const [audit] = await auditsOf(actor.userId, 'invoice.downloaded');
      expect(audit).toMatchObject({ organizationId: organization.id, targetType: 'Invoice', targetId: String(invoice.id), metadataJson: { invoiceNumber: invoice.invoiceNumber, scope: 'entity' } });
    }
  });

  it('sin el segundo factor no se descarga y queda el intento', async () => {
    const { organization, director } = await entity();
    const invoice = await payoutInvoice(organization);
    const noSecondFactor = { ...director, secondFactor: false };
    await expect(downloadPayoutInvoice(db, noSecondFactor, organization.id, invoice.id, 'es', t)).rejects.toBeInstanceOf(TenantAccessError);
    const [denied] = await auditsOf(director.userId, 'tenant.access_denied');
    expect(denied).toMatchObject({ organizationId: organization.id, metadataJson: { reason: 'SECOND_FACTOR_REQUIRED', attempted: 'invoice.read' } });
    expect(await auditsOf(director.userId, 'invoice.downloaded')).toHaveLength(0);
  });

  it('la de otra entidad, la de un comercio, una simplificada o una que no existe responden igual (nada) y la auditoría distingue cada sondeo', async () => {
    const mine = await entity();
    const other = await entity();
    const foreign = await payoutInvoice(other.organization);
    const sponsor = await sponsorInvoice(mine.organization.slug, mine.organization.id);
    const { ticket } = await boughtTicket(mine.organization.id);
    const simplified = await db.invoice.findFirstOrThrow({ where: { contributionId: ticket.id, invoiceType: 'F2' } });
    const missing = (await db.invoice.aggregate({ _max: { id: true } }))._max.id! + 10_000;
    const actor = mine.director;
    for (const invoiceId of [foreign.id, sponsor.id, simplified.id, missing]) expect(await downloadPayoutInvoice(db, actor, mine.organization.id, invoiceId, 'es', t)).toBeNull();
    expect(await auditsOf(actor.userId, 'invoice.downloaded')).toHaveLength(0);
    const outside = await auditsOf(actor.userId, 'tenant.resource_outside_tenant');
    expect(outside).toHaveLength(1);
    expect(outside[0]).toMatchObject({ organizationId: mine.organization.id, targetType: 'Invoice', targetId: String(foreign.id), metadataJson: { ownerOrganizationId: other.organization.id } });
    const notFound = await auditsOf(actor.userId, 'tenant.resource_not_found');
    expect(notFound.map((row) => row.targetId)).toEqual([String(sponsor.id), String(simplified.id), String(missing)]);
    // Y pedirla en nombre de una entidad de la que no se es firmante no llega ni a mirarla.
    await expect(downloadPayoutInvoice(db, actor, other.organization.id, foreign.id, 'es', t)).rejects.toBeInstanceOf(TenantAccessError);
  });
});

describe('QA-FIS11 · descargar una factura desde la consola', () => {
  it('el Super-Admin con su segundo factor abre cualquiera (completa, de comercio o simplificada) y queda el acceso a esa entidad', async () => {
    const { organization } = await entity();
    const payout = await payoutInvoice(organization);
    const sponsor = await sponsorInvoice(organization.slug, organization.id);
    const { ticket } = await boughtTicket(organization.id);
    const simplified = await db.invoice.findFirstOrThrow({ where: { contributionId: ticket.id, invoiceType: 'F2' } });
    const actor = await consoleActor();
    for (const invoice of [payout, sponsor, simplified]) {
      const pdf = await downloadConsoleInvoice(db, actor, invoice.id, 'es', t);
      expect(pdf).toMatchObject({ invoiceNumber: invoice.invoiceNumber, organizationId: organization.id });
      expect(pdfText(pdf!.bytes)).toContain(invoice.invoiceNumber);
    }
    expect(pdfText((await downloadConsoleInvoice(db, actor, sponsor.id, 'es', t))!.bytes)).toContain('B12345674');
    const downloads = await auditsOf(actor.userId, 'invoice.downloaded');
    expect(downloads.slice(0, 3).map((row) => [row.targetId, row.organizationId, (row.metadataJson as { scope: string }).scope])).toEqual([payout, sponsor, simplified].map((invoice) => [String(invoice.id), organization.id, 'console']));
    const access = await db.auditLog.count({ where: { actorUserId: actor.userId, action: 'superadmin.access', organizationId: organization.id, targetType: 'Invoice' } });
    expect(access).toBeGreaterThanOrEqual(3);
    expect(await downloadConsoleInvoice(db, actor, payout.id + 1_000_000, 'es', t)).toBeNull();
  });

  it('sin el segundo factor, o sin ser Super-Admin, no se abre', async () => {
    const { organization, director } = await entity();
    const invoice = await payoutInvoice(organization);
    const stale = await consoleActor(false);
    await expect(downloadConsoleInvoice(db, stale, invoice.id, 'es', t)).rejects.toBeInstanceOf(TenantAccessError);
    expect((await auditsOf(stale.userId, 'tenant.access_denied'))[0]).toMatchObject({ metadataJson: { reason: 'SECOND_FACTOR_REQUIRED' } });
    await expect(downloadConsoleInvoice(db, director, invoice.id, 'es', t)).rejects.toBeInstanceOf(TenantAccessError);
    expect(await auditsOf(stale.userId, 'invoice.downloaded')).toHaveLength(0);
    expect(await auditsOf(director.userId, 'invoice.downloaded')).toHaveLength(0);
  });

  it('la de una entidad cerrada se sigue abriendo sin la copia bloqueada: es de KORUM (condiciones §15.3), y queda anotada', async () => {
    const { organization } = await entity();
    const invoice = await payoutInvoice(organization);
    await db.organization.update({ where: { id: organization.id }, data: { archivedAt: new Date() } });
    const actor = await consoleActor();
    expect(await downloadConsoleInvoice(db, actor, invoice.id, 'es', t)).toMatchObject({ invoiceNumber: invoice.invoiceNumber });
    expect(await auditsOf(actor.userId, 'tenant.access_denied')).toHaveLength(0);
    expect((await auditsOf(actor.userId, 'invoice.downloaded'))[0]).toMatchObject({ organizationId: organization.id, targetId: String(invoice.id), metadataJson: { scope: 'console' } });
  });
});

describe('QA-FIS11 · el destinatario de una factura completa se borra a los 6 años del cierre de su ejercicio', () => {
  it('antes del plazo no se toca; cumplido, se borran nombre, NIF y domicilio y la cadena sigue intacta; la base no deja tocarlo para nada más', async () => {
    const { organization } = await entity();
    const invoice = await payoutInvoice(organization);
    // Fuera del borrado, el destinatario no se cambia nunca.
    await expect(db.invoice.update({ where: { id: invoice.id }, data: { recipientAddress: 'Otra dirección, 1' } })).rejects.toThrow();
    await expect(db.invoice.update({ where: { id: invoice.id }, data: { recipientName: null, recipientTaxIdEnc: null, recipientTaxIdKeyVersion: null, recipientAddress: null } })).rejects.toThrow();

    // El ejercicio de la factura es el de la hora de España (N49): una emitida el 31 de diciembre a las 23:30 UTC ya es del año siguiente.
    const year = madridYear(invoice.issuedAt);
    const actor = await consoleActor();
    // La purga recorre toda la base: va en una transacción que se deshace al final, para no vaciar el destinatario de las facturas de la semilla ni de otros
    // archivos (`seed.spec.ts` lee el NIF cifrado de las de la semilla: N100).
    await inRollback(async (tx) => {
      // El último día del sexto año tras el ejercicio: aún se conserva.
      await purgeInvoiceRecipients(tx, new Date(Date.UTC(year + 6, 11, 31, 12)), 10_000);
      expect(await tx.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).toMatchObject({ purgedAt: null, recipientName: organization.legalName });

      // Desde el 1 de enero del séptimo: se borra (por lotes, hasta llegar a esta).
      const due = new Date(Date.UTC(year + 7, 0, 1, 12));
      for (let round = 0; round < 50 && (await tx.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).purgedAt === null; round += 1) {
        if ((await purgeInvoiceRecipients(tx, due, 1_000)) === 0) break;
      }
      const purged = await tx.invoice.findUniqueOrThrow({ where: { id: invoice.id }, include: { lines: true } });
      expect(purged).toMatchObject({ purgedAt: due, recipientName: null, recipientTaxIdEnc: null, recipientTaxIdKeyVersion: null, recipientAddress: null, invoiceNumber: invoice.invoiceNumber, totalAmountCents: invoice.totalAmountCents, verifactuHash: invoice.verifactuHash });
      expect(purged.lines).toHaveLength(2);
      // Las de este archivo con destinatario y emitidas antes: todas borradas igual.
      expect(await tx.invoice.count({ where: { id: { in: withRecipient }, issuedAt: { lt: new Date(Date.UTC(year, 11, 31, 23)) }, purgedAt: null } })).toBe(0);
      // La huella no lleva el destinatario: la cadena sigue cuadrando.
      const chain = await verifyInvoiceChain(tx);
      expect(chain.wrongHashes).not.toContain(invoice.invoiceNumber);
      expect(chain.brokenLinks).not.toContain(invoice.invoiceNumber);
      // El PDF lo dice y ya no lleva el NIF.
      const pdf = await downloadConsoleInvoice(tx as unknown as KorumPrismaClient, actor, invoice.id, 'es', t);
      const text = pdfText(pdf!.bytes);
      expect(text).toContain(invoice.invoiceNumber);
      expect(text).toContain('Los datos del destinatario se borraron');
      expect(text).not.toContain(organization.cif!);
      // Ni volver a ponerlo (lo último: el rechazo de la base deja la transacción sin uso).
      await expect(tx.invoice.update({ where: { id: invoice.id }, data: { recipientName: organization.legalName } })).rejects.toThrow();
    });
  });
});
