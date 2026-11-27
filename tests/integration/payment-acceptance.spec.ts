import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptedTermsFor } from './payment-terms';
import { signPaymentSimulator } from '@/core/checkout/checkout-rules';
import { unlinkExpiredContributions } from '@/core/privacy/retention-unlink';
import type { KorumPrismaClient } from '@/lib/prisma';
import { startCheckout, type CheckoutStart } from '@/services/checkout/checkout.service';
import { settleSimulatedPayment } from '@/services/checkout/payment-simulator';
import { MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { createInitiative, createOrganization, createTestClient, createUser, TEST_HMAC_SECRET, TEST_KEYRING, uniqueId } from './test-database';

/**
 * QA-LEG06 y QA-PAY12 (Sprint 5.15) · la casilla de las condiciones en cada pago contra PostgreSQL real (decisiones 48 y 73):
 * - sin la casilla, o con otra versión que la vigente, no se cobra ni se crea nada;
 * - cada pago guarda la versión aceptada (también sin cuenta), apuntando al texto archivado;
 * - el recibo de la donación, el pase de las entradas y el de los vales llevan la versión y lo que aplica;
 * - una donación de menos de 5 € se rechaza; la aportación voluntaria sigue desde 0 €;
 * - a los 6 años, la aceptación deja de estar unida a la cuenta con su pago.
 */

const QR_SECRET = 'secreto-de-integracion-de-los-pases-qr-0123456789';
const secrets = { accountCode: 'KORUMOCK', terminal: '1', password: 'contraseña-de-integración-aceptación' };
const DAY_MS = 86_400_000;
let db: KorumPrismaClient;
let mock: MockPaycometProvider;
let ipSequence = 0;
let donationTerms: Awaited<ReturnType<typeof acceptedTermsFor>>;
let purchaseTerms: Awaited<ReturnType<typeof acceptedTermsFor>>;
const createdOrganizations: string[] = [];

beforeAll(async () => {
  db = createTestClient();
  mock = new MockPaycometProvider({ secrets });
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
  donationTerms = await acceptedTermsFor(db, 'DONATION');
  purchaseTerms = await acceptedTermsFor(db, 'TICKET');
});

afterAll(async () => {
  await db.outboxMessage.deleteMany({ where: { organizationId: { in: createdOrganizations }, status: 'PENDING' } });
  await db.$disconnect();
});

const freshIp = () => {
  ipSequence += 1;
  return `10.93.${ipSequence % 250}.9`;
};
const deps = () => ({ db, provider: mock, keyring: TEST_KEYRING, hmacSecret: TEST_HMAC_SECRET });
const guest = () => ({ session: null, ip: freshIp() });

async function organization() {
  const org = await createOrganization(db, { paycometSplitId: uniqueId('split'), kybStatus: 'VERIFIED' });
  createdOrganizations.push(org.id);
  return org;
}

function orderOf(result: CheckoutStart): string {
  if (result.status !== 'REDIRECT') throw new Error(`sin redirección: ${result.status}`);
  return new URL(result.url, 'http://localhost').searchParams.get('pedido') ?? '';
}

const pay = (orgSlug: string, initiativeId: number, order: string) =>
  settleSimulatedPayment(db, mock, { orgSlug, initiativeId, order, signature: signPaymentSimulator(TEST_HMAC_SECRET, order), approve: true }, { hmacSecret: TEST_HMAC_SECRET, qrSecret: QR_SECRET });

const donation = (orgSlug: string, initiativeId: number, extra: Record<string, unknown> = {}) => ({
  kind: 'DONATION',
  orgSlug,
  initiativeId,
  locale: 'es',
  method: 'BIZUM',
  groupName: null,
  email: 'madre@familia.example',
  amountCents: 2_500,
  guaranteeCents: 0,
  fiscal: null,
  terms: donationTerms,
  ...extra
});

describe('La casilla de las condiciones (decisión 48)', () => {
  it('sin la casilla, o con otra versión, no se cobra ni se crea nada', async () => {
    const org = await organization();
    const init = await createInitiative(db, org.id, { status: 'FUNDRAISING', format: 'BUDGET', goalCents: 100_000 });
    const before = await db.contribution.count({ where: { initiativeId: init.id } });
    expect(await startCheckout(deps(), donation(org.slug, init.id, { terms: null }), guest())).toEqual({ status: 'INVALID', field: 'terms' });
    expect(await startCheckout(deps(), donation(org.slug, init.id, { terms: { ...donationTerms, accepted: false } }), guest())).toEqual({ status: 'INVALID', field: 'terms' });
    expect(await startCheckout(deps(), donation(org.slug, init.id, { terms: { ...donationTerms, version: '2020-01-01' } }), guest())).toEqual({ status: 'TERMS_CHANGED', terms: { document: 'terminos', version: donationTerms.version, locale: donationTerms.locale } });
    expect(await db.contribution.count({ where: { initiativeId: init.id } })).toBe(before);
  });

  it('cada donación guarda la versión aceptada, también sin cuenta, y su recibo la lleva con lo que aplica', async () => {
    const org = await organization();
    const init = await createInitiative(db, org.id, { status: 'FUNDRAISING', format: 'BUDGET', goalCents: 100_000 });
    const order = orderOf(await startCheckout(deps(), donation(org.slug, init.id), guest()));
    const contribution = await db.contribution.findUniqueOrThrow({ where: { paycometOrder: order }, select: { id: true } });
    expect(await db.legalAcceptance.findUniqueOrThrow({ where: { contributionId: contribution.id } })).toMatchObject({ source: 'pago', userId: null, organizationId: null, document: 'terminos', version: donationTerms.version, locale: donationTerms.locale });
    // La versión aceptada es un texto archivado (clave foránea): no se puede aceptar una que no esté publicada.
    expect(await db.legalDocumentVersion.count({ where: { document: 'terminos', version: donationTerms.version } })).toBeGreaterThan(0);

    expect(await pay(org.slug, init.id, order)).toBe('SETTLED');
    const receipt = await db.outboxMessage.findUniqueOrThrow({ where: { idempotencyKey: `contribution.receipt:${contribution.id}` }, select: { payloadJson: true } });
    expect(receipt.payloadJson).toMatchObject({ termsVersion: donationTerms.version });
    // Sin enlace para recuperar la aportación voluntaria (decisión 80): el recibo no trae ninguno.
    expect(JSON.stringify(receipt.payloadJson)).not.toMatch(/recuperar|voluntaryRefund|refundUrl/i);
  });

  it('con cuenta, la aceptación queda unida a la cuenta y, a los 6 años, deja de estarlo con su pago', async () => {
    const org = await organization();
    const init = await createInitiative(db, org.id, { status: 'FUNDRAISING', format: 'BUDGET', goalCents: 100_000 });
    const family = await createUser(db);
    const order = orderOf(await startCheckout(deps(), donation(org.slug, init.id, { email: null }), { session: { userId: family.id, email: family.email }, ip: freshIp() }));
    const contribution = await db.contribution.findUniqueOrThrow({ where: { paycometOrder: order }, select: { id: true } });
    expect(await db.legalAcceptance.findUniqueOrThrow({ where: { contributionId: contribution.id } })).toMatchObject({ userId: family.id, source: 'pago' });
    await db.contribution.update({ where: { id: contribution.id }, data: { fiscalYear: 2015 } });
    await unlinkExpiredContributions(db, new Date(), 500);
    expect(await db.contribution.findUniqueOrThrow({ where: { id: contribution.id }, select: { userId: true } })).toEqual({ userId: null });
    expect(await db.legalAcceptance.findUniqueOrThrow({ where: { contributionId: contribution.id }, select: { userId: true, version: true } })).toEqual({ userId: null, version: donationTerms.version });
  });

  it('una aceptación no se reescribe ni cambia de pago', async () => {
    const org = await organization();
    const init = await createInitiative(db, org.id, { status: 'FUNDRAISING', format: 'BUDGET', goalCents: 100_000 });
    const order = orderOf(await startCheckout(deps(), donation(org.slug, init.id), guest()));
    const contribution = await db.contribution.findUniqueOrThrow({ where: { paycometOrder: order }, select: { id: true } });
    const acceptance = await db.legalAcceptance.findUniqueOrThrow({ where: { contributionId: contribution.id }, select: { id: true } });
    await expect(db.legalAcceptance.update({ where: { id: acceptance.id }, data: { version: '2020-01-01' } })).rejects.toThrow();
    await expect(db.legalAcceptance.update({ where: { id: acceptance.id }, data: { contributionId: null } })).rejects.toThrow();
    // Una aceptación de pago siempre va con su pago (y solo ella).
    await expect(db.legalAcceptance.create({ data: { document: 'terminos', locale: 'es', version: donationTerms.version, source: 'pago' } })).rejects.toThrow();
  });
});

describe('Donación mínima de 5 € (decisión 73)', () => {
  it('4,99 € se rechaza con un mensaje de importe; 5 € con 0 € de aportación voluntaria se acepta', async () => {
    const org = await organization();
    const init = await createInitiative(db, org.id, { status: 'FUNDRAISING', format: 'BUDGET', goalCents: 100_000 });
    expect(await startCheckout(deps(), donation(org.slug, init.id, { amountCents: 499 }), guest())).toEqual({ status: 'INVALID', field: 'amount' });
    expect((await startCheckout(deps(), donation(org.slug, init.id, { amountCents: 500, guaranteeCents: 0 }), guest())).status).toBe('REDIRECT');
  });
});

describe('Entradas y vales: sus condiciones y su resumen en el pase', () => {
  it('una entrada guarda las condiciones de entradas y vales y su pase lleva la versión', async () => {
    const org = await organization();
    const init = await createInitiative(db, org.id, { status: 'FUNDRAISING', format: 'TICKETING', ticketSubtype: 'EVENT', ticketPriceCents: 500, ticketMax: 50, ticketFeeMode: 'ADD', goalCents: 25_000 });
    const ticket = { kind: 'TICKET', orgSlug: org.slug, initiativeId: init.id, locale: 'es', method: 'CARD', groupName: null, email: 'padre@familia.example', quantity: 2 };
    expect(await startCheckout(deps(), { ...ticket, terms: { ...purchaseTerms, version: '2020-01-01' } }, guest())).toMatchObject({ status: 'TERMS_CHANGED', terms: { document: 'condiciones-entradas-y-vales' } });
    const order = orderOf(await startCheckout(deps(), { ...ticket, terms: purchaseTerms }, guest()));
    const contribution = await db.contribution.findUniqueOrThrow({ where: { paycometOrder: order }, select: { id: true } });
    expect(await db.legalAcceptance.findUniqueOrThrow({ where: { contributionId: contribution.id } })).toMatchObject({ document: 'condiciones-entradas-y-vales', version: purchaseTerms.version });
    expect(await pay(org.slug, init.id, order)).toBe('SETTLED');
    const pass = await db.outboxMessage.findUniqueOrThrow({ where: { idempotencyKey: `ticket.pass:${contribution.id}` }, select: { payloadJson: true } });
    expect(pass.payloadJson).toMatchObject({ termsVersion: purchaseTerms.version });
  });

  it('el pase de unos vales dice hasta cuándo se recupera el 100 % (14 días desde la compra)', async () => {
    const org = await organization();
    const init = await createInitiative(db, org.id, {
      status: 'FUNDRAISING',
      format: 'TICKETING',
      ticketSubtype: 'VOUCHER',
      ticketPriceCents: 200,
      ticketMax: 10,
      ticketFeeMode: 'ADD',
      goalCents: 2_000,
      voucherValidUntil: new Date(Date.now() + 40 * DAY_MS),
      closesAt: new Date(Date.now() + 20 * DAY_MS)
    });
    const before = Date.now();
    const order = orderOf(await startCheckout(deps(), { kind: 'VOUCHER', orgSlug: org.slug, initiativeId: init.id, locale: 'es', method: 'BIZUM', groupName: null, email: 'familia@vales.example', quantity: 3, mode: 'VOUCHERS', terms: purchaseTerms }, guest()));
    expect(await pay(org.slug, init.id, order)).toBe('SETTLED');
    const contribution = await db.contribution.findUniqueOrThrow({ where: { paycometOrder: order }, select: { id: true } });
    const pass = await db.outboxMessage.findUniqueOrThrow({ where: { idempotencyKey: `voucher.pass:${contribution.id}` }, select: { payloadJson: true } });
    const payload = pass.payloadJson as { refundUntil: string; termsVersion: string };
    expect(payload.termsVersion).toBe(purchaseTerms.version);
    const refundUntil = new Date(payload.refundUntil).getTime();
    expect(refundUntil).toBeGreaterThanOrEqual(before + 14 * DAY_MS - 60_000);
    expect(refundUntil).toBeLessThanOrEqual(Date.now() + 14 * DAY_MS + 60_000);
  });
});
