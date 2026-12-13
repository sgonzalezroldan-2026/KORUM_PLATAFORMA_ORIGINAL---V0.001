import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AUTO_DELIVERY_DAY } from '@/core/payouts/auto-delivery-rules';
import { completeSignature } from '@/core/security/double-check.service';
import { validateTaxId } from '@/core/tax/tax-id';
import { openInvoiceRecipientTaxId } from '@/core/tax/tax-id-vault';
import type { LedgerAccount } from '@/generated/prisma/enums';
import { inTransaction } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import type { SessionActor } from '@/repositories/tenant-guard';
import { DEMO_COMPANY } from '@/seed/legal-texts';
import { retryPendingInvoices } from '@/services/invoicing/invoice-retry';
import { recipientIncompleteKey } from '@/services/invoicing/organization-invoice';
import { issuePayoutInvoiceInTx, payoutPendingKey } from '@/services/invoicing/payout-invoice';
import { settleSignedCampaignPayout } from '@/services/payments/campaign-payout-settlement';
import { MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { handlePaymentWebhook } from '@/services/payments/paycomet-webhook.service';
import { deliverCampaignAutomatically } from '@/services/payouts/auto-delivery';
import { requestCampaignPayout } from '@/services/payouts/campaign-payout.service';
import { invalidateSettingsCache } from '@/services/settings/settings.service';
import { cifSequence, ensureCompanyAddress, INVOICING, ISSUER_NAME, ISSUER_NIF, QR_SECRET, registerPendingInSimulator, restoreSettings, setIssuer, setVerifactuSending, snapshotSettings, stubInvoicingEnv, type SettingsSnapshot } from './invoice-support';
import { closeReachedNow, createInitiative, createOrganization, createTestClient, createUser, TEST_HMAC_SECRET, TEST_KEYRING, uniqueId, openedPayload } from './test-database';

/**
 * QA-FIS11 · Sprint 5.20b (decisiones 50 y 183) · Factura completa de una liquidación a la entidad contra PostgreSQL real. Al aprobarla (firmada o entrega
 * automática) sale **una sola factura** por todo lo que KORUM retiene, con una línea por importe (comisión, mantenimiento y pasarela) que tiene la misma base y la
 * misma cuota que el asiento de la aprobación. Sin nada retenido no hay factura. **Nunca frena el dinero:** sin un NIF válido de la entidad o sin los datos del
 * emisor, la liquidación sale igual y queda `INVOICE_PENDING` con lo retenido, que el reintento emite; sin domicilio fiscal sale con lo que hay y la consola lo
 * avisa (`INVOICE_RECIPIENT_INCOMPLETE`). El NIF del destinatario va cifrado y el domicilio de KORUM sale de los datos de empresa de la consola.
 */

const DAY = 86_400_000;
const SECRET = TEST_HMAC_SECRET;
const secrets = { accountCode: 'KORUMOCK', terminal: '1', password: 'contraseña-de-integración-facturas-de-liquidaciones' };
const ADDRESS = { fiscalAddress: 'Carrer de la Pau, 12', postalCode: '08001', city: 'Barcelona' };
const FULL_ADDRESS = 'Carrer de la Pau, 12, 08001 Barcelona, Barcelona';
const RETAINED = { bracketFeeCents: 200, maintFeeCents: 150, gatewayInGoalCents: 100 };
/** 2,00 € de comisión, 1,50 € de mantenimiento y 1,00 € de pasarela, cada uno con su cuota del 21/121. */
const EXPECTED_LINES = [
  { kind: 'BRACKET_FEE', baseAmountCents: 165, taxRateBps: 2_100, taxAmountCents: 35, totalAmountCents: 200 },
  { kind: 'MAINTENANCE_FEE', baseAmountCents: 124, taxRateBps: 2_100, taxAmountCents: 26, totalAmountCents: 150 },
  { kind: 'GATEWAY_FEE', baseAmountCents: 83, taxRateBps: 2_100, taxAmountCents: 17, totalAmountCents: 100 }
];
const nextCif = cifSequence(5_300_000);
let db: KorumPrismaClient;
let mock: MockPaycometProvider;
let snapshot: SettingsSnapshot;
let companyAddress: string;
let chargeSequence = 0;
const created: string[] = [];

beforeAll(async () => {
  stubInvoicingEnv();
  db = createTestClient();
  mock = new MockPaycometProvider({ secrets });
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
  snapshot = await snapshotSettings(db);
  companyAddress = await ensureCompanyAddress(db);
  await setIssuer(db, true);
});

afterAll(async () => {
  await db.outboxMessage.deleteMany({ where: { organizationId: { in: created }, status: 'PENDING' } });
  await db.opsAlert.updateMany({ where: { organizationId: { in: created }, status: 'OPEN' }, data: { status: 'RESOLVED', resolvedAt: new Date() } });
  // Ninguna campaña de aquí debe quedar «por entregar» para las tareas diarias de otras pruebas.
  await db.initiative.updateMany({ where: { organizationId: { in: created }, status: 'GOAL_REACHED' }, data: { status: 'CANCELLED' } });
  await restoreSettings(db, snapshot);
  vi.unstubAllEnvs();
  await db.$disconnect();
});

const actorFor = (userId: string, organizationId: string): Extract<SessionActor, { kind: 'user' }> => ({ kind: 'user', userId, isSuperadmin: false, memberships: [{ organizationId, role: 'DIRECTOR' }], secondFactor: true });

/** CIF con la forma de uno real pero con el dígito de control mal. */
function invalidCif(): string {
  const valid = nextCif();
  for (const control of '0123456789') {
    const candidate = `${valid.slice(0, -1)}${control}`;
    if (!validateTaxId(candidate).valid) return candidate;
  }
  throw new Error('Sin dígito de control inválido');
}

/** Entidad con firma única (Dirección firma sola), su cuenta verificada, un CIF válido y su domicilio fiscal completo, salvo que se diga otra cosa. */
async function team(overrides: Parameters<typeof createOrganization>[1] = {}) {
  const organization = await createOrganization(db, { paycometSplitId: uniqueId('split'), kybStatus: 'VERIFIED', signatureMode: 'SINGLE', cif: nextCif(), ...ADDRESS, ...overrides });
  created.push(organization.id);
  const director = await createUser(db, { twoFactorEnabled: true });
  await db.organizationMember.create({ data: { organizationId: organization.id, userId: director.id, role: 'DIRECTOR' } });
  return { organization, director: actorFor(director.id, organization.id) };
}

const deliver = (order: string, amountCents: number) => {
  const { rawBody, contentType } = mock.buildNotification({ kind: 'PAYMENT', order, amountCents });
  return handlePaymentWebhook(db, mock, rawBody, contentType, new Date(), { qrSecret: QR_SECRET, invoicing: INVOICING, documentsSecret: SECRET });
};

/** Una donación de 10 € cobrada hace `ageDays` días (el reparto y la entrega automática se cuentan desde el cobro). */
async function paid(organizationId: string, initiativeId: number, ageDays = 1) {
  chargeSequence += 1;
  const contribution = await db.contribution.create({
    data: {
      organizationId, initiativeId, fiscalYear: 2026, type: 'DONATION', amountCents: 1_000, totalChargedCents: 1_000, paymentMethod: 'BIZUM', paycometOrder: uniqueId('ORD'), status: 'PENDING',
      guestEmail: `${uniqueId('familia')}@pruebas.example`, createdAt: new Date(Date.now() - ageDays * DAY + chargeSequence * 1_000)
    }
  });
  expect(await deliver(contribution.paycometOrder!, 1_000)).toMatchObject({ status: 200, outcome: 'PROCESSED' });
  return contribution;
}

/** Campaña conseguida y cerrada de 30 €: retiene 2,00 € de comisión, 1,50 € de mantenimiento y 1,00 € de pasarela (neto para la entidad: 25,50 €). */
async function reached(organizationId: string, fees: { bracketFeeCents?: number; gatewayFeeCents?: number; maintFeeCents?: number } = {}, ageDays = 1, title = 'Toldos para el patio') {
  const initiative = await createInitiative(db, organizationId, { status: 'FUNDRAISING', format: 'BUDGET', goalCents: 3_000, bracketFeeCents: 200, gatewayFeeCents: 100, maintFeeCents: 150, title, ...fees });
  for (let index = 0; index < 3; index += 1) await paid(organizationId, initiative.id, ageDays);
  await closeReachedNow(db, initiative.id);
  return initiative;
}

async function linkFor(userId: string) {
  const message = await db.outboxMessage.findFirstOrThrow({ where: { templateKey: 'doubleCheck.pending', userId }, orderBy: { id: 'desc' } });
  return openedPayload(message) as { token: string; otp: string };
}

/** Pedida, firmada por Dirección (firma única) y enviada por PAYCOMET: la aprobación factura en su misma transacción. */
async function settledPayout(context: Awaited<ReturnType<typeof team>>, initiativeId: number) {
  const { payoutId } = await requestCampaignPayout(db, { secret: SECRET }, context.director, context.organization.id, { initiativeId, invoiceFileId: null, purposeConfirmed: true });
  expect(await completeSignature(db, SECRET, context.director, await linkFor(context.director.userId))).toMatchObject({ status: 'SIGNED', complete: true });
  expect(await settleSignedCampaignPayout(db, async () => mock, payoutId, { secret: SECRET })).toEqual({ status: 'EXECUTED' });
  return payoutId;
}

const payoutInvoices = (payoutId: number) => db.invoice.findMany({ where: { payoutId }, orderBy: { id: 'asc' }, include: { lines: { orderBy: { position: 'asc' } } } });
const lineAmounts = (lines: Array<{ kind: string; baseAmountCents: number; taxRateBps: number; taxAmountCents: number; totalAmountCents: number }>) =>
  lines.map(({ kind, baseAmountCents, taxRateBps, taxAmountCents, totalAmountCents }) => ({ kind, baseAmountCents, taxRateBps, taxAmountCents, totalAmountCents }));

const REVENUE_KIND: Partial<Record<LedgerAccount, string>> = { KORUM_REVENUE_BRACKET: 'BRACKET_FEE', KORUM_REVENUE_MAINTENANCE: 'MAINTENANCE_FEE', GATEWAY_FEES_RECOVERED: 'GATEWAY_FEE' };

/** Lo que abonó el asiento de la aprobación: cada ingreso de KORUM seguido de su cuota, como una línea de factura. */
async function approvalLines(payoutId: number) {
  const journal = await db.ledgerJournal.findUniqueOrThrow({ where: { idempotencyKey: `payment:payout-approval:${payoutId}` }, include: { entries: { orderBy: { id: 'asc' } } } });
  const credits = journal.entries.filter((entry) => entry.direction === 'CREDIT');
  const lines = [];
  for (const [index, entry] of credits.entries()) {
    const kind = REVENUE_KIND[entry.account];
    if (!kind) continue;
    const vat = credits[index + 1];
    expect(vat?.account, `cuota de ${entry.account}`).toBe('TAX_PAYABLE_VAT');
    lines.push({ kind, baseAmountCents: entry.amountCents, taxRateBps: 2_100, taxAmountCents: vat!.amountCents, totalAmountCents: entry.amountCents + vat!.amountCents });
  }
  return lines;
}

const alertOf = (dedupeKey: string) => db.opsAlert.findUnique({ where: { dedupeKey } });

describe('QA-FIS11 · una factura completa por todo lo retenido al liquidar', () => {
  it('firmada: F1 a la entidad con una línea por importe retenido, igual que el asiento; NIF cifrado, domicilio completo y el de KORUM de la consola', async () => {
    const context = await team();
    const initiative = await reached(context.organization.id);
    const payoutId = await settledPayout(context, initiative.id);
    expect(await db.escrowPayout.findUniqueOrThrow({ where: { id: payoutId } })).toMatchObject({ netPaidCents: 2_550, korumFeeSettledCents: 350 });

    const [invoice, ...rest] = await payoutInvoices(payoutId);
    expect(rest).toHaveLength(0);
    expect(invoice).toMatchObject({
      invoiceType: 'F1', series: 'FAC', organizationId: context.organization.id, payoutId, contributionId: null, sponsorId: null, rectifiesInvoiceId: null,
      baseAmountCents: 372, taxRateBps: 2_100, taxAmountCents: 78, totalAmountCents: 450,
      recipientName: context.organization.legalName, recipientAddress: FULL_ADDRESS, recipientTaxIdKeyVersion: 1, purgedAt: null,
      issuerTaxId: ISSUER_NIF, issuerName: ISSUER_NAME, issuerAddress: companyAddress, verifactuStatus: 'NOT_SUBMITTED', verifactuEnvironment: null, verifactuQrUrl: null
    });
    expect(invoice!.invoiceNumber).toMatch(/^FAC-\d{4}-\d{4}$/);
    expect(invoice!.concept).toBe('Servicio de la plataforma KORUM · Liquidación de «Toldos para el patio»');
    expect(lineAmounts(invoice!.lines)).toEqual(EXPECTED_LINES);
    // La factura sigue al libro: cada línea es un ingreso del asiento de la aprobación con su propia cuota.
    expect(await approvalLines(payoutId)).toEqual(EXPECTED_LINES);
    // El NIF va cifrado con el número de la factura como contexto: no está en claro y se abre con la clave.
    expect(invoice!.recipientTaxIdEnc).not.toContain(context.organization.cif!);
    expect(openInvoiceRecipientTaxId(TEST_KEYRING, { invoiceNumber: invoice!.invoiceNumber, recipientTaxIdEnc: invoice!.recipientTaxIdEnc!, recipientTaxIdKeyVersion: invoice!.recipientTaxIdKeyVersion })).toBe(context.organization.cif);
    expect(await db.auditLog.count({ where: { action: 'invoice.issued', targetType: 'Invoice', targetId: String(invoice!.id) } })).toBe(1);
    expect(await alertOf(payoutPendingKey(payoutId))).toBeNull();
    expect(await alertOf(recipientIncompleteKey(context.organization.id))).toBeNull();
    // Volver a facturarla (el reintento, por ejemplo) no emite otra.
    expect(await inTransaction(db, (tx) => issuePayoutInvoiceInTx(tx, { payoutId, organizationId: context.organization.id, initiativeTitle: initiative.title, retained: RETAINED, invoicing: INVOICING }, new Date()))).toBe('ISSUED');
    expect(await payoutInvoices(payoutId)).toHaveLength(1);
  });

  it('el domicilio de KORUM es el de los datos de empresa de la consola en el momento de emitir', async () => {
    const moved = `Carrer de les Proves, ${chargeSequence}, 08002 Barcelona`;
    await db.platformSetting.update({ where: { key: 'platform.company' }, data: { valueJson: { ...DEMO_COMPANY, address: moved } } });
    invalidateSettingsCache('platform.company');
    try {
      const context = await team();
      const payoutId = await settledPayout(context, (await reached(context.organization.id)).id);
      expect((await payoutInvoices(payoutId))[0]).toMatchObject({ issuerAddress: moved });
    } finally {
      await restoreSettings(db, snapshot);
      await ensureCompanyAddress(db);
      await setIssuer(db, true);
    }
  });

  it('sin nada retenido (al 0 %, sin mantenimiento ni pasarela) no hay factura ni alerta', async () => {
    const context = await team();
    const initiative = await reached(context.organization.id, { bracketFeeCents: 0, gatewayFeeCents: 0, maintFeeCents: 0 });
    const payoutId = await settledPayout(context, initiative.id);
    expect(await db.escrowPayout.findUniqueOrThrow({ where: { id: payoutId } })).toMatchObject({ netPaidCents: 3_000, korumFeeSettledCents: 0 });
    expect(await payoutInvoices(payoutId)).toHaveLength(0);
    expect(await alertOf(payoutPendingKey(payoutId))).toBeNull();
    expect(await inTransaction(db, (tx) => issuePayoutInvoiceInTx(tx, { payoutId, organizationId: context.organization.id, initiativeTitle: initiative.title, retained: { bracketFeeCents: 0, maintFeeCents: 0, gatewayInGoalCents: 0 }, invoicing: INVOICING }, new Date()))).toBe('NONE');
  });

  it('la entrega automática también factura, en la misma transacción que su aprobación', async () => {
    const context = await team();
    const initiative = await reached(context.organization.id, {}, AUTO_DELIVERY_DAY + 1, 'Biblioteca de aula');
    expect(await deliverCampaignAutomatically(db, mock, initiative.id, { secret: SECRET })).toMatchObject({ status: 'EXECUTED', automatic: true });
    const payout = await db.escrowPayout.findUniqueOrThrow({ where: { initiativeId: initiative.id } });
    expect(payout.autoDeliveredAt).not.toBeNull();
    const [invoice, ...rest] = await payoutInvoices(payout.id);
    expect(rest).toHaveLength(0);
    expect(invoice).toMatchObject({ invoiceType: 'F1', organizationId: context.organization.id, totalAmountCents: 450, recipientAddress: FULL_ADDRESS });
    expect(invoice!.concept).toBe('Servicio de la plataforma KORUM · Liquidación de «Biblioteca de aula»');
    expect(lineAmounts(invoice!.lines)).toEqual(await approvalLines(payout.id));
  });
});

describe('QA-FIS15 · con el envío a la AEAT encendido, lo registrado es lo del libro (Sprint 5.23)', () => {
  it('la F1 de una liquidación queda registrada (simulador de la AEAT) con el NIF de la entidad y la base y la cuota del asiento de la aprobación', async () => {
    await setVerifactuSending(db, true);
    try {
      const context = await team();
      const initiative = await reached(context.organization.id);
      const payoutId = await settledPayout(context, initiative.id);
      const [invoice] = await payoutInvoices(payoutId);
      expect(invoice).toMatchObject({ invoiceType: 'F1', verifactuStatus: 'PENDING', verifactuEnvironment: 'TEST' });

      const simulator = await registerPendingInSimulator(db);
      expect((await payoutInvoices(payoutId))[0]!.verifactuStatus).toBe('ACCEPTED');
      const ledger = (await approvalLines(payoutId)).reduce((sum, line) => ({ tax: sum.tax + line.taxAmountCents, total: sum.total + line.totalAmountCents }), { tax: 0, total: 0 });
      expect(ledger).toEqual({ tax: 78, total: 450 });
      expect(simulator.records.get(`${ISSUER_NIF}|${invoice!.invoiceNumber}`)).toMatchObject({ state: 'Correcto', amountTotal: '4.50', taxTotal: '0.78' });
      const xml = simulator.received.find((entry) => entry.operation === 'REGISTER' && entry.xml.includes(`<sum1:NumSerieFactura>${invoice!.invoiceNumber}</sum1:NumSerieFactura>`))!.xml;
      expect(xml).toContain(`<sum1:NIF>${context.organization.cif}</sum1:NIF>`);
    } finally {
      await setVerifactuSending(db, false);
    }
  });
});

describe('QA-FIS11 · la factura nunca frena la liquidación', () => {
  it('con un CIF no válido el dinero sale igual: INVOICE_PENDING con lo retenido, y el reintento la emite cuando la entidad lo corrige', async () => {
    const context = await team({ cif: invalidCif() });
    const initiative = await reached(context.organization.id);
    const payoutId = await settledPayout(context, initiative.id);
    expect(await db.escrowPayout.findUniqueOrThrow({ where: { id: payoutId } })).toMatchObject({ status: 'EXECUTED', netPaidCents: 2_550 });
    expect(await payoutInvoices(payoutId)).toHaveLength(0);
    expect(await alertOf(payoutPendingKey(payoutId))).toMatchObject({
      type: 'INVOICE_PENDING', severity: 'WARNING', status: 'OPEN', organizationId: context.organization.id, targetType: 'EscrowPayout', targetId: String(payoutId),
      detailJson: { payoutId, reason: 'RECIPIENT_TAX_ID', retained: RETAINED, initiativeTitle: 'Toldos para el patio' }
    });
    // Mientras siga mal, el reintento no la emite.
    await retryPendingInvoices(db, new Date(), 5_000);
    expect(await payoutInvoices(payoutId)).toHaveLength(0);
    expect(await alertOf(payoutPendingKey(payoutId))).toMatchObject({ status: 'OPEN' });

    const cif = nextCif();
    await db.organization.update({ where: { id: context.organization.id }, data: { cif } });
    await retryPendingInvoices(db, new Date(), 5_000);
    const [invoice] = await payoutInvoices(payoutId);
    expect(invoice).toMatchObject({ invoiceType: 'F1', recipientName: context.organization.legalName, recipientAddress: FULL_ADDRESS, totalAmountCents: 450 });
    expect(lineAmounts(invoice!.lines)).toEqual(await approvalLines(payoutId));
    expect(openInvoiceRecipientTaxId(TEST_KEYRING, { invoiceNumber: invoice!.invoiceNumber, recipientTaxIdEnc: invoice!.recipientTaxIdEnc!, recipientTaxIdKeyVersion: invoice!.recipientTaxIdKeyVersion })).toBe(cif);
    expect(await alertOf(payoutPendingKey(payoutId))).toMatchObject({ status: 'RESOLVED' });
  });

  it('sin CIF tampoco se para: queda pendiente por el NIF de la entidad', async () => {
    const context = await team({ cif: null });
    const payoutId = await settledPayout(context, (await reached(context.organization.id)).id);
    expect(await payoutInvoices(payoutId)).toHaveLength(0);
    expect(await alertOf(payoutPendingKey(payoutId))).toMatchObject({ status: 'OPEN', detailJson: { reason: 'RECIPIENT_TAX_ID' } });
  });

  it('sin los datos del emisor: el dinero sale, queda ISSUER_MISSING y el reintento la emite cuando se configuran', async () => {
    const context = await team();
    const initiative = await reached(context.organization.id);
    await setIssuer(db, false);
    let payoutId: number;
    try {
      payoutId = await settledPayout(context, initiative.id);
      expect(await payoutInvoices(payoutId)).toHaveLength(0);
      expect(await alertOf(payoutPendingKey(payoutId))).toMatchObject({ status: 'OPEN', detailJson: { payoutId, reason: 'ISSUER_MISSING', retained: RETAINED, initiativeTitle: initiative.title } });
      expect(await retryPendingInvoices(db, new Date(), 5_000)).toMatchObject({ issued: 0 });
    } finally {
      await setIssuer(db, true);
    }
    await retryPendingInvoices(db, new Date(), 5_000);
    const [invoice] = await payoutInvoices(payoutId);
    expect(invoice).toMatchObject({ invoiceType: 'F1', issuerTaxId: ISSUER_NIF, issuerName: ISSUER_NAME, totalAmountCents: 450 });
    expect(lineAmounts(invoice!.lines)).toEqual(EXPECTED_LINES);
    expect(await alertOf(payoutPendingKey(payoutId))).toMatchObject({ status: 'RESOLVED' });
  });

  it('sin domicilio fiscal la factura sale con lo que hay y la consola avisa (INFO); el reintento cierra el aviso cuando la entidad lo completa', async () => {
    const context = await team({ fiscalAddress: null, postalCode: null, city: null });
    const payoutId = await settledPayout(context, (await reached(context.organization.id)).id);
    const [invoice] = await payoutInvoices(payoutId);
    expect(invoice).toMatchObject({ invoiceType: 'F1', recipientName: context.organization.legalName, recipientAddress: null, totalAmountCents: 450 });
    expect(invoice!.recipientTaxIdEnc).not.toBeNull();
    expect(await alertOf(payoutPendingKey(payoutId))).toBeNull();
    const incomplete = recipientIncompleteKey(context.organization.id);
    expect(await alertOf(incomplete)).toMatchObject({ type: 'INVOICE_RECIPIENT_INCOMPLETE', severity: 'INFO', status: 'OPEN', organizationId: context.organization.id, targetType: 'Organization', detailJson: { payoutId } });
    await retryPendingInvoices(db, new Date(), 5_000);
    expect(await alertOf(incomplete)).toMatchObject({ status: 'OPEN' });
    await db.organization.update({ where: { id: context.organization.id }, data: ADDRESS });
    await retryPendingInvoices(db, new Date(), 5_000);
    expect(await alertOf(incomplete)).toMatchObject({ status: 'RESOLVED' });
    // La factura ya emitida no cambia: el domicilio es el que había al emitirla.
    expect((await payoutInvoices(payoutId))[0]).toMatchObject({ recipientAddress: null });
  });
});
