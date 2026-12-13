import { madridYear } from '@/core/privacy/retention-policy';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getTrialBalance } from '@/core/finance/ledger-balances';
import { purgeSponsorBilling, purgeSponsorContacts } from '@/core/privacy/retention-sponsors';
import { signRenewalToken, signSponsorLink } from '@/core/sponsors/sponsor-renewal-token';
import { validateTaxId } from '@/core/tax/tax-id';
import type { MemberRole } from '@/generated/prisma/enums';
import type { KorumPrismaClient } from '@/lib/prisma';
import { listFriendlySponsors } from '@/repositories/sponsorship.repository';
import type { SessionActor } from '@/repositories/tenant-guard';
import { liftSuspension, suspendEntity } from '@/services/admin/entity-standing.service';
import { loadRenewalOffer, startSponsorRenewal } from '@/services/checkout/sponsor-renewal.service';
import { startSponsorship } from '@/services/checkout/sponsorship.service';
import { MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { handlePaymentWebhook } from '@/services/payments/paycomet-webhook.service';
import { checkBlockedSponsorMoney } from '@/services/sponsors/activity-fund-sweeps';
import { sweepSponsorDeadlines } from '@/services/sponsors/sponsor-deadline-sweeps';
import { entityInvoiceUrlForOrder, uploadSponsorEntityInvoice } from '@/services/sponsors/sponsor-entity-invoice.service';
import { loadDuplicateRefundView, optOutOfRenewalEmails, refundDuplicateRenewal } from '@/services/sponsors/sponsor-links.service';
import { admitTacitly, approveSponsor, rejectSponsor } from '@/services/sponsors/sponsor-moderation.service';
import { sendRenewalLink } from '@/services/sponsors/sponsor-renewal-panel.service';
import { MemoryStorage } from '@/services/storage/memory-storage';
import { acceptedTermsFor, renewalChoiceFor } from './payment-terms';
import { ADVERTISING_MODE, createInitiative, createOrganization, createTestClient, createUser, TEST_HMAC_SECRET, TEST_KEYRING, uniqueId, verifiedSuperadmin, openedPayload } from './test-database';

/**
 * Sprint 5.16c · Comercios en dos modos: plazos, renovación y avisos, contra PostgreSQL real (QA-COM13 y QA-COM14; decisiones 25, 78 y 119 a 122; `L-037` a `L-039`,
 * `L-078`, `L-079`, `L-087`, `L-089` y `L-090`).
 *
 * Las tareas se ejecutan con la hora real y es la fila del comercio la que se mueve en el tiempo: la base se comparte con otras suites y no se adelanta el reloj
 * de nadie más.
 */

const QR_SECRET = 'secreto-de-integracion-de-los-pases-qr-0123456789';
const secrets = { accountCode: 'KORUMOCK', terminal: '1', password: 'contraseña-de-integración-plazos-de-comercios' };
const invoicing = { issuerTaxId: 'A58818501', issuerName: 'KORUM Pruebas, S.L.', keyring: TEST_KEYRING };
const options = { hmacSecret: TEST_HMAC_SECRET };
const DAY = 86_400_000;
const pdf = (label: string) => new TextEncoder().encode(`%PDF-1.4\n% ${label} ${Math.random()}\n%%EOF\n`);
let db: KorumPrismaClient;
let mock: MockPaycometProvider;
let sponsorTerms: Awaited<ReturnType<typeof acceptedTermsFor>>;
let ipSequence = 0;
const createdOrganizations: string[] = [];

beforeAll(async () => {
  db = createTestClient();
  mock = new MockPaycometProvider({ secrets });
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
  sponsorTerms = await acceptedTermsFor(db, 'SPONSOR');
});

afterAll(async () => {
  await db.outboxMessage.deleteMany({ where: { organizationId: { in: createdOrganizations }, status: 'PENDING' } });
  await db.$disconnect();
});

// Rango propio (172.130.x.x): el límite de intentos agrupa por subred /24 y la base se comparte con otras pruebas de checkout.
const freshIp = () => {
  ipSequence += 1;
  return `172.${130 + (Math.floor(ipSequence / 250) % 5)}.${ipSequence % 250}.9`;
};
const actorFor = (userId: string, memberships: Array<{ organizationId: string; role: MemberRole }>): Extract<SessionActor, { kind: 'user' }> => ({ kind: 'user', userId, isSuperadmin: false, memberships, secondFactor: true });

let nextCif = 5_300_000;
function validCif(letter = 'B'): string {
  nextCif += 1;
  for (const control of '0123456789') {
    const cif = `${letter}${nextCif}${control}`;
    if (validateTaxId(cif).valid) return cif;
  }
  throw new Error('Sin dígito de control');
}

async function team(mode: 'ADVERTISING' | 'DONATION' = 'ADVERTISING') {
  const org = await createOrganization(db, { ...(mode === 'ADVERTISING' ? ADVERTISING_MODE : {}), paycometSplitId: uniqueId('split'), kybStatus: 'VERIFIED', sponsorRenewalRule: 'SOONEST', legalName: 'AMPA Escola dels Plaços' });
  createdOrganizations.push(org.id);
  const init = await createInitiative(db, org.id, { status: 'FUNDRAISING', format: 'BUDGET', goalCents: 1_000_000, title: 'Toldos para el patio' });
  const director = await createUser(db, { twoFactorEnabled: true });
  const cosigner = await createUser(db, { twoFactorEnabled: true });
  await db.organizationMember.createMany({ data: [{ organizationId: org.id, userId: director.id, role: 'DIRECTOR' }, { organizationId: org.id, userId: cosigner.id, role: 'COSIGNER' }] });
  return { org, init, director: actorFor(director.id, [{ organizationId: org.id, role: 'DIRECTOR' }]), cosigner: actorFor(cosigner.id, [{ organizationId: org.id, role: 'COSIGNER' }]) };
}

const deliver = (order: string, amountCents: number) => {
  const { rawBody, contentType } = mock.buildNotification({ kind: 'PAYMENT', order, amountCents });
  return handlePaymentWebhook(db, mock, rawBody, contentType, new Date(), { qrSecret: QR_SECRET, invoicing, documentsSecret: TEST_HMAC_SECRET });
};

async function pay(orgSlug: string, initiativeId: number, extra: Record<string, unknown> = {}) {
  const result = await startSponsorship(
    { db, provider: mock, keyring: TEST_KEYRING, hmacSecret: TEST_HMAC_SECRET },
    { orgSlug, initiativeId, locale: 'es', method: 'CARD', tierCents: 25_000, matchingPool: false, businessName: 'Ferretería Sol', taxId: validCif(), contactPerson: 'Ana Soler', phone: '600 11 22 33', email: 'tienda@sol.example', address: 'Calle Mayor 12, 28013 Madrid', sector: 'Ferretería', promo: '', promoCode: '', autoRenew: true, terms: sponsorTerms, ...extra },
    { session: null, ip: freshIp() }
  );
  if (result.status !== 'REDIRECT') throw new Error(`El pago del comercio no arrancó: ${result.status}`);
  const order = new URL(result.url, 'http://localhost').searchParams.get('pedido')!;
  const charge = await db.contribution.findUniqueOrThrow({ where: { paycometOrder: order } });
  expect(await deliver(order, charge.totalChargedCents)).toMatchObject({ status: 200, outcome: 'PROCESSED' });
  return { sponsor: await db.sponsor.findUniqueOrThrow({ where: { id: charge.sponsorId! } }), order };
}

const sweep = () => sweepSponsorDeadlines(db, new Date(), 500, TEST_HMAC_SECRET);
const outboxOf = (organizationId: string, templateKey: string) => db.outboxMessage.findMany({ where: { organizationId, templateKey }, orderBy: { id: 'asc' } });
const moveDeadline = (sponsorId: number, at: Date) => db.sponsor.update({ where: { id: sponsorId }, data: { decisionDeadlineAt: at } });

describe('QA-COM13 · Moderación en publicidad a 14 días (decisión 78)', () => {
  it('al cobrarse: plazo de 14 días, aviso a quienes firman y «pago recibido» al comercio con su versión', async () => {
    const context = await team();
    const { sponsor } = await pay(context.org.slug, context.init.id);
    expect(sponsor.status).toBe('PENDING');
    expect(sponsor.decisionDeadlineAt!.getTime() - sponsor.paidAt!.getTime()).toBe(14 * DAY);
    const awaiting = await outboxOf(context.org.id, 'sponsor.awaitingDecision');
    expect(awaiting).toHaveLength(2);
    expect(awaiting[0]!.payloadJson).toMatchObject({ sponsorId: sponsor.id, deadline: sponsor.decisionDeadlineAt!.toISOString(), late: false });
    const received = await outboxOf(context.org.id, 'sponsor.received');
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ toAddress: 'tienda@sol.example', payloadJson: { sponsorId: sponsor.id, termsVersion: sponsorTerms.version } });
  });

  it('avisos a 7, 3 y 1 días, una sola vez cada uno; el día 14, admitido sin decisión con su IVA al Fondo y la factura pendiente', async () => {
    const context = await team();
    const { sponsor } = await pay(context.org.slug, context.init.id);
    await moveDeadline(sponsor.id, new Date(Date.now() + 7 * DAY - 3_600_000));
    await sweep();
    await sweep();
    expect((await outboxOf(context.org.id, 'sponsor.decisionReminder')).map((row) => (row.payloadJson as { days: number }).days)).toEqual([7, 7]);
    await moveDeadline(sponsor.id, new Date(Date.now() + 2 * DAY));
    await sweep();
    await moveDeadline(sponsor.id, new Date(Date.now() + 3_600_000));
    await sweep();
    expect((await outboxOf(context.org.id, 'sponsor.decisionReminder')).map((row) => (row.payloadJson as { days: number }).days)).toEqual([7, 7, 3, 3, 1, 1]);

    await moveDeadline(sponsor.id, new Date(Date.now() - 60_000));
    expect((await sweep()).tacitlyAdmitted).toBeGreaterThanOrEqual(1);
    const admitted = await db.sponsor.findUniqueOrThrow({ where: { id: sponsor.id } });
    expect(admitted).toMatchObject({ status: 'APPROVED', admittedTacitly: true });
    expect(admitted.admittedAt).not.toBeNull();
    expect(await db.activityFundDeposit.findMany({ where: { sponsorId: sponsor.id }, select: { kind: true, amountCents: true } })).toEqual([{ kind: 'ENTITY_VAT', amountCents: 5_250 }]);
    expect((await outboxOf(context.org.id, 'sponsor.welcome'))[0]!.payloadJson).toMatchObject({ sponsorId: sponsor.id, tacit: true });
    expect(await outboxOf(context.org.id, 'sponsor.tacitlyAdmitted')).toHaveLength(2);
    expect(await db.auditLog.count({ where: { action: 'sponsor.tacitly_admitted', targetId: String(sponsor.id), actorType: 'SYSTEM' } })).toBe(1);
    expect((await listFriendlySponsors(db, context.org.slug, new Date())).map((row) => row.id)).toContain(sponsor.id);
    // Ya admitido, no se le puede rechazar; repetir la tarea no cambia nada.
    await expect(rejectSponsor(db, context.director, context.org.id, { sponsorId: sponsor.id, reason: 'No encaja con nuestras normas.' }, { hmacSecret: TEST_HMAC_SECRET, invoicing })).rejects.toMatchObject({ reason: 'WRONG_STATUS' });
    await sweep();
    expect(await db.auditLog.count({ where: { action: 'sponsor.tacitly_admitted', targetId: String(sponsor.id) } })).toBe(1);

    // La factura de la entidad, pendiente: recordatorio a los 3 días de admitirlo (una sola vez) y, al subirla, el comercio la recibe y no hay más.
    await db.sponsor.update({ where: { id: sponsor.id }, data: { admittedAt: new Date(Date.now() - 3 * DAY - 60_000) } });
    await sweep();
    await sweep();
    expect((await outboxOf(context.org.id, 'sponsor.invoiceReminder')).map((row) => (row.payloadJson as { days: number }).days)).toEqual([3, 3]);
    const storage = new MemoryStorage();
    await expect(uploadSponsorEntityInvoice(db, storage, { ...context.director, isSuperadmin: true, memberships: [] }, { organizationId: context.org.id, sponsorId: sponsor.id, bytes: pdf('otra'), declaredMimeType: 'application/pdf', fileName: 'f.pdf' }, options)).rejects.toThrow();
    const { messageIds } = await uploadSponsorEntityInvoice(db, storage, context.cosigner, { organizationId: context.org.id, sponsorId: sponsor.id, bytes: pdf('factura'), declaredMimeType: 'application/pdf', fileName: 'factura.pdf' }, options);
    expect(messageIds).toHaveLength(1);
    const invoiced = await db.sponsor.findUniqueOrThrow({ where: { id: sponsor.id }, include: { entityInvoiceFile: true } });
    expect(invoiced.entityInvoiceFile).toMatchObject({ purpose: 'SPONSOR_ENTITY_INVOICE', organizationId: context.org.id, mimeType: 'application/pdf' });
    // 6 años desde el cierre del ejercicio del pago, que corta el 1 de enero a las 00:00 de España (N49).
    expect(madridYear(invoiced.entityInvoiceFile!.retainUntil!)).toBe(madridYear(invoiced.paidAt!) + 7);
    expect(madridYear(new Date(invoiced.entityInvoiceFile!.retainUntil!.getTime() - 1))).toBe(madridYear(invoiced.paidAt!) + 6);
    expect((await outboxOf(context.org.id, 'sponsor.entityInvoice'))[0]).toMatchObject({ toAddress: 'tienda@sol.example', payloadJson: { sponsorId: sponsor.id, replaced: false } });
    const order = (await db.contribution.findFirstOrThrow({ where: { sponsorId: sponsor.id } })).paycometOrder!;
    expect(await entityInvoiceUrlForOrder(db, storage, order)).toContain(invoiced.entityInvoiceFile!.objectKey);
    await db.sponsor.update({ where: { id: sponsor.id }, data: { admittedAt: new Date(Date.now() - 7 * DAY - 60_000) } });
    await sweep();
    expect(await outboxOf(context.org.id, 'sponsor.invoiceReminder')).toHaveLength(2);
    expect(await db.auditLog.count({ where: { action: 'sponsor.entity_invoice_uploaded', targetId: String(sponsor.id) } })).toBe(1);
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it('dentro del plazo se rechaza con el 100 % y el aviso dice que el motivo lo escribe la entidad; pasado el plazo, ya no', async () => {
    const context = await team();
    const { sponsor } = await pay(context.org.slug, context.init.id);
    const { contributionId } = await rejectSponsor(db, context.director, context.org.id, { sponsorId: sponsor.id, reason: 'No encaja con nuestras normas.' }, { hmacSecret: TEST_HMAC_SECRET, invoicing });
    expect(await db.contribution.findUniqueOrThrow({ where: { id: contributionId } })).toMatchObject({ status: 'REFUND_PENDING' });
    expect((await outboxOf(context.org.id, 'sponsor.rejected'))[0]!.payloadJson).toMatchObject({ sponsorId: sponsor.id, reason: 'No encaja con nuestras normas.', rectified: true });

    const late = await pay(context.org.slug, context.init.id, { businessName: 'Zapatería Paso', email: 'paso@zapateria.example' });
    await moveDeadline(late.sponsor.id, new Date(Date.now() - 60_000));
    await expect(rejectSponsor(db, context.director, context.org.id, { sponsorId: late.sponsor.id, reason: 'No encaja con nuestras normas.' }, { hmacSecret: TEST_HMAC_SECRET, invoicing })).rejects.toMatchObject({ reason: 'DEADLINE_PASSED' });
    // Admitirlo, en cambio, se puede mientras la tarea no lo haya hecho.
    expect(await approveSponsor(db, context.director, context.org.id, { sponsorId: late.sponsor.id }, options)).toEqual({ matching: false });
    expect(await db.sponsor.findUniqueOrThrow({ where: { id: late.sponsor.id } })).toMatchObject({ status: 'APPROVED', admittedTacitly: false });
  });

  it('con la entidad suspendida el plazo se para; al levantarse quedan al menos 7 días (decisión 119)', async () => {
    const context = await team();
    const { sponsor } = await pay(context.org.slug, context.init.id);
    const { actor } = await verifiedSuperadmin(db, new Date(), 'organization.suspend');
    await suspendEntity(db, actor, { organizationId: context.org.id, reason: 'KYB_DOCUMENTS', facts: 'El certificado de la cuenta no coincide con la razón social.', correctionDeadline: '' });
    // Suspendida hoy, con el plazo abierto. El día 15 el plazo ya habría vencido, pero está parado: nadie lo admite solo.
    const day15 = new Date(Date.now() + 15 * DAY);
    expect(await admitTacitly(db, sponsor.id, options, day15)).toBe(false);
    expect(await db.sponsor.findUniqueOrThrow({ where: { id: sponsor.id } })).toMatchObject({ status: 'PENDING' });
    // Con el plazo parado se puede no admitirlo aunque haya vencido (canStillReject); aquí solo se comprueba que el plazo vuelve a correr al levantarse.
    const suspension = await db.organizationSuspension.findFirstOrThrow({ where: { organizationId: context.org.id, liftedAt: null } });
    const day20 = new Date(Date.now() + 20 * DAY);
    const { actor: lifter } = await verifiedSuperadmin(db, day20, 'organization.suspension_lift');
    await liftSuspension(db, lifter, { suspensionId: suspension.id, note: 'Documentos corregidos' }, day20);
    const resumed = await db.sponsor.findUniqueOrThrow({ where: { id: sponsor.id } });
    expect(resumed.decisionDeadlineAt!.getTime()).toBe(day20.getTime() + 7 * DAY);
    expect(await admitTacitly(db, sponsor.id, options, new Date(day20.getTime() + 6 * DAY))).toBe(false);
    expect(await admitTacitly(db, sponsor.id, options, new Date(day20.getTime() + 7 * DAY))).toBe(true);
    expect(await db.sponsor.findUniqueOrThrow({ where: { id: sponsor.id } })).toMatchObject({ status: 'APPROVED', admittedTacitly: true });
  });

  it('un comercio que dona no tiene factura de la entidad ni plazo', async () => {
    const context = await team('DONATION');
    const { sponsor } = await pay(context.org.slug, context.init.id);
    expect(sponsor).toMatchObject({ status: 'APPROVED', decisionDeadlineAt: null });
    await expect(uploadSponsorEntityInvoice(db, new MemoryStorage(), context.director, { organizationId: context.org.id, sponsorId: sponsor.id, bytes: pdf('d'), declaredMimeType: 'application/pdf', fileName: 'f.pdf' }, options)).rejects.toMatchObject({ reason: 'NOT_INVOICEABLE' });
  });
});

async function approvedAdvertising() {
  const context = await team();
  const cif = validCif();
  const { sponsor } = await pay(context.org.slug, context.init.id, { taxId: cif });
  await approveSponsor(db, context.director, context.org.id, { sponsorId: sponsor.id }, options);
  // A 10 días de caducar: ya se puede renovar.
  const expiresAt = new Date(Date.now() + 10 * DAY);
  await db.sponsor.update({ where: { id: sponsor.id }, data: { expiresAt } });
  return { ...context, cif, sponsor: { ...sponsor, expiresAt }, token: signRenewalToken(TEST_HMAC_SECRET, sponsor.id, expiresAt) };
}

async function startRenewal(slug: string, token: string, sponsorId: number, extra: Record<string, unknown> = {}) {
  return startSponsorRenewal({ db, provider: mock, keyring: TEST_KEYRING, hmacSecret: TEST_HMAC_SECRET }, { orgSlug: slug, token, method: 'CARD', locale: 'es', terms: sponsorTerms, ...(await renewalChoiceFor(db, sponsorId)), ...extra }, { session: null, ip: freshIp() });
}
const orderOf = (start: Awaited<ReturnType<typeof startRenewal>>) => new URL((start as { url: string }).url, 'http://localhost').searchParams.get('pedido')!;

describe('QA-COM14 · Renovación, pago doble y baja', () => {
  it('la renovación deja elegir el nivel y corregir los datos; el servidor comprueba los dos', async () => {
    const context = await approvedAdvertising();
    expect(await startRenewal(context.org.slug, context.token, context.sponsor.id, { tierCents: 12_345 })).toEqual({ status: 'INVALID' });
    const choice = await renewalChoiceFor(db, context.sponsor.id);
    expect(await startRenewal(context.org.slug, context.token, context.sponsor.id, { details: { ...choice.details, email: 'no-es-email' } })).toEqual({ status: 'INVALID_FIELD', field: 'email' });
    const newCif = validCif();
    const start = await startRenewal(context.org.slug, context.token, context.sponsor.id, { tierCents: 50_000, details: { ...choice.details, businessName: 'Ferretería Sol e Hijos', taxId: newCif, email: 'nueva@sol.example', billingName: 'Sol e Hijos, S.L.' } });
    expect(start.status).toBe('REDIRECT');
    const charge = await db.contribution.findUniqueOrThrow({ where: { paycometOrder: orderOf(start) }, include: { sponsor: true } });
    expect(charge).toMatchObject({ amountCents: 50_000, guestEmail: 'nueva@sol.example' });
    expect(charge.sponsor).toMatchObject({ name: 'Ferretería Sol e Hijos', email: 'nueva@sol.example', billingName: 'Sol e Hijos, S.L.', categoryLevel: 'ORO', amountCents: 50_000 });
    expect(charge.sponsor!.cifHmac).not.toBe(context.sponsor.cifHmac);
  });

  it('el segundo pago de una renovación espera 14 días sin moverse y se recupera entero con el botón; el enlace se cierra al pagarse', async () => {
    const context = await approvedAdvertising();
    const first = await startRenewal(context.org.slug, context.token, context.sponsor.id);
    const second = await startRenewal(context.org.slug, context.token, context.sponsor.id);
    const firstCharge = await db.contribution.findUniqueOrThrow({ where: { paycometOrder: orderOf(first) } });
    const secondCharge = await db.contribution.findUniqueOrThrow({ where: { paycometOrder: orderOf(second) } });
    expect(await deliver(orderOf(second), secondCharge.totalChargedCents)).toMatchObject({ outcome: 'PROCESSED' });
    // Pagado, el enlace ya no abre otra renovación.
    expect((await startRenewal(context.org.slug, context.token, context.sponsor.id)).status).toBe('RENEWED');
    expect(await deliver(orderOf(first), firstCharge.totalChargedCents)).toMatchObject({ outcome: 'PROCESSED' });
    const held = await db.sponsor.findUniqueOrThrow({ where: { id: firstCharge.sponsorId! } });
    expect(held).toMatchObject({ status: 'CREDIT_POOL', renewedFromId: secondCharge.sponsorId });
    expect(held.duplicateHeldUntil!.getTime() - held.paidAt!.getTime()).toBe(14 * DAY);
    expect(await db.sponsorAllocation.count({ where: { sponsorId: held.id } })).toBe(0);
    expect(await db.activityFundDeposit.count({ where: { sponsorId: held.id } })).toBe(0);
    const renewed = (await outboxOf(context.org.id, 'sponsor.renewed')).find((row) => (row.payloadJson as { sponsorId: number }).sponsorId === held.id)!;
    expect(openedPayload(renewed)).toMatchObject({ chained: true, refundToken: signSponsorLink(TEST_HMAC_SECRET, 'duplicate', held.id) });
    // El directorio lo enseña una sola vez, y el año ya pagado no se acorta mientras se puede devolver.
    expect((await listFriendlySponsors(db, context.org.slug, new Date())).filter((row) => row.name === 'Ferretería Sol').length).toBe(1);

    const token = signSponsorLink(TEST_HMAC_SECRET, 'duplicate', held.id);
    expect(await loadDuplicateRefundView(db, TEST_HMAC_SECRET, context.org.slug, token)).toMatchObject({ status: 'OPEN', amountCents: firstCharge.totalChargedCents });
    const linkContext = { db, secret: TEST_HMAC_SECRET, ip: freshIp(), invoicing };
    await expect(refundDuplicateRenewal(linkContext, (await createOrganization(db)).slug, token)).rejects.toMatchObject({ reason: 'INVALID_LINK' });
    const { contributionId, amountCents } = await refundDuplicateRenewal(linkContext, context.org.slug, token);
    expect(amountCents).toBe(firstCharge.totalChargedCents);
    expect(await db.contribution.findUniqueOrThrow({ where: { id: contributionId } })).toMatchObject({ status: 'REFUND_PENDING' });
    expect(await db.sponsor.findUniqueOrThrow({ where: { id: held.id } })).toMatchObject({ status: 'REFUNDED', duplicateHeldUntil: null, creditPoolAt: null });
    expect(await db.invoice.count({ where: { sponsorId: held.id, invoiceType: 'R1' } })).toBe(1);
    expect(await loadDuplicateRefundView(db, TEST_HMAC_SECRET, context.org.slug, token)).toMatchObject({ status: 'REQUESTED' });
    await expect(refundDuplicateRenewal(linkContext, context.org.slug, token)).rejects.toMatchObject({ reason: 'CLOSED' });
    expect(await db.auditLog.count({ where: { action: 'sponsor.duplicate_refunded', targetId: String(held.id) } })).toBe(1);
    // Devuelta, ya no cuenta como la renovación pagada de su año: ese año se podrá volver a renovar cuando toque.
    const yearOne = await db.sponsor.findUniqueOrThrow({ where: { id: held.renewedFromId! } });
    const soon = new Date(Date.now() + 10 * DAY);
    await db.sponsor.update({ where: { id: yearOne.id }, data: { expiresAt: soon } });
    expect(await loadRenewalOffer(db, TEST_HMAC_SECRET, context.org.slug, signRenewalToken(TEST_HMAC_SECRET, yearOne.id, soon), TEST_KEYRING)).toMatchObject({ status: 'OK' });
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it('si no lo pide en 14 días, el segundo pago vale como la renovación del año siguiente y su dinero se coloca', async () => {
    const context = await approvedAdvertising();
    const first = await startRenewal(context.org.slug, context.token, context.sponsor.id);
    const second = await startRenewal(context.org.slug, context.token, context.sponsor.id);
    const secondCharge = await db.contribution.findUniqueOrThrow({ where: { paycometOrder: orderOf(second) } });
    const firstCharge = await db.contribution.findUniqueOrThrow({ where: { paycometOrder: orderOf(first) } });
    await deliver(orderOf(second), secondCharge.totalChargedCents);
    await deliver(orderOf(first), firstCharge.totalChargedCents);
    const heldId = firstCharge.sponsorId!;
    await db.sponsor.update({ where: { id: heldId }, data: { duplicateHeldUntil: new Date(Date.now() - 60_000) } });
    expect((await sweep()).heldReleased).toBeGreaterThanOrEqual(1);
    const released = await db.sponsor.findUniqueOrThrow({ where: { id: heldId } });
    expect(released.duplicateHeldUntil).toBeNull();
    expect(await db.sponsorAllocation.count({ where: { sponsorId: heldId, withdrawnAt: null } })).toBe(1);
    expect(await db.activityFundDeposit.findMany({ where: { sponsorId: heldId }, select: { kind: true } })).toEqual([{ kind: 'ENTITY_VAT' }]);
    expect(await loadDuplicateRefundView(db, TEST_HMAC_SECRET, context.org.slug, signSponsorLink(TEST_HMAC_SECRET, 'duplicate', heldId))).toMatchObject({ status: 'CLOSED' });
    await expect(refundDuplicateRenewal({ db, secret: TEST_HMAC_SECRET, ip: freshIp(), invoicing }, context.org.slug, signSponsorLink(TEST_HMAC_SECRET, 'duplicate', heldId))).rejects.toMatchObject({ reason: 'CLOSED' });
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it('la baja de los emails de renovación los detiene todos (también la invitación), alcanza al mismo NIF y queda en la auditoría', async () => {
    const context = await approvedAdvertising();
    const token = signSponsorLink(TEST_HMAC_SECRET, 'optOut', context.sponsor.id);
    const { messageId } = await sendRenewalLink(db, context.director, context.org.id, { sponsorId: context.sponsor.id }, TEST_HMAC_SECRET);
    const link = await db.outboxMessage.findUniqueOrThrow({ where: { id: messageId! } });
    expect(openedPayload(link)).toMatchObject({ optOutToken: token });
    expect(await optOutOfRenewalEmails({ db, secret: TEST_HMAC_SECRET, ip: freshIp() }, context.org.slug, token)).toEqual({ updated: 1 });
    expect(await db.sponsor.findUniqueOrThrow({ where: { id: context.sponsor.id } })).toMatchObject({ autoRenew: false });
    expect((await db.sponsor.findUniqueOrThrow({ where: { id: context.sponsor.id } })).renewalOptOutAt).not.toBeNull();
    await expect(sendRenewalLink(db, context.director, context.org.id, { sponsorId: context.sponsor.id }, TEST_HMAC_SECRET)).rejects.toMatchObject({ reason: 'OPTED_OUT' });
    expect(await db.auditLog.count({ where: { action: 'sponsor.renewal_opt_out', targetId: String(context.sponsor.id) } })).toBe(1);
    // Repetirla no cambia nada; un enlace de otra entidad, tampoco.
    expect(await optOutOfRenewalEmails({ db, secret: TEST_HMAC_SECRET, ip: freshIp() }, context.org.slug, token)).toEqual({ updated: 0 });
    await expect(optOutOfRenewalEmails({ db, secret: TEST_HMAC_SECRET, ip: freshIp() }, (await createOrganization(db)).slug, token)).rejects.toMatchObject({ reason: 'INVALID_LINK' });
    // Su distintivo termina sin renovación: le llega el aviso de retirar el cartel.
    await db.sponsor.update({ where: { id: context.sponsor.id }, data: { expiresAt: new Date(Date.now() - 3_600_000) } });
    await sweep();
    expect(await outboxOf(context.org.id, 'sponsor.badgeEnded')).toHaveLength(1);
  });
});

describe('L-039 · Plazos del contacto y de los datos de facturación de los comercios', () => {
  it('vacía el contacto al año del distintivo, el de quien dona a los 5 años de su última donación, y la facturación a los 6 años del cierre del ejercicio', async () => {
    const context = await team();
    const { sponsor } = await pay(context.org.slug, context.init.id);
    await db.sponsor.update({ where: { id: sponsor.id }, data: { expiresAt: new Date(Date.now() - 400 * DAY) } });
    const donating = await team('DONATION');
    const cif = validCif();
    const old = await pay(donating.org.slug, donating.init.id, { taxId: cif });
    const recent = await pay(donating.org.slug, donating.init.id, { taxId: cif });
    const alone = await pay(donating.org.slug, donating.init.id, { taxId: validCif(), businessName: 'Panadería Trigo' });
    await db.sponsor.updateMany({ where: { id: { in: [old.sponsor.id, alone.sponsor.id] } }, data: { paidAt: new Date(Date.now() - 6 * 365 * DAY) } });

    await purgeSponsorContacts(db, new Date(), 500);
    expect(await db.sponsor.findUniqueOrThrow({ where: { id: sponsor.id } })).toMatchObject({ contactPerson: '', phone: '', email: '', address: '', website: '' });
    // El mismo comercio sigue donando: se conserva su contacto; el que dejó de donar hace más de 5 años, no.
    expect(await db.sponsor.findUniqueOrThrow({ where: { id: old.sponsor.id } })).toMatchObject({ contactPerson: 'Ana Soler', contactPurgedAt: null });
    expect(await db.sponsor.findUniqueOrThrow({ where: { id: alone.sponsor.id } })).toMatchObject({ contactPerson: '', email: '' });
    expect(await db.sponsor.findUniqueOrThrow({ where: { id: recent.sponsor.id } })).toMatchObject({ contactPerson: 'Ana Soler' });

    await db.sponsor.update({ where: { id: alone.sponsor.id }, data: { paidAt: new Date(Date.UTC(new Date().getUTCFullYear() - 8, 5, 1)) } });
    await purgeSponsorBilling(db, new Date(), 500);
    expect(await db.sponsor.findUniqueOrThrow({ where: { id: alone.sponsor.id } })).toMatchObject({ cifEnc: null, cifHmac: null, billingName: '', billingAddress: '' });
    expect((await db.sponsor.findUniqueOrThrow({ where: { id: recent.sponsor.id } })).cifEnc).not.toBeNull();
    // La fila sigue (libro mayor, facturas y auditoría), con su nombre comercial.
    expect(await db.sponsor.findUniqueOrThrow({ where: { id: alone.sponsor.id } })).toMatchObject({ name: 'Panadería Trigo' });
  });
});

describe('Correcciones de las auditorías del 5.16c', () => {
  it('admitido sin decisión en una campaña que ya tiene la bolsa Matching de otro: la suya pasa a su bolsa y nunca hay dos (financiera, H1)', async () => {
    const context = await team();
    // El segundo comercio abre el pago con la bolsa y tarda más de los 30 minutos de su reserva; entretanto, otro la coge, paga y se admite.
    const late = await startSponsorship(
      { db, provider: mock, keyring: TEST_KEYRING, hmacSecret: TEST_HMAC_SECRET },
      { orgSlug: context.org.slug, initiativeId: context.init.id, locale: 'es', method: 'CARD', tierCents: 25_000, matchingPool: true, businessName: 'Zapatería Paso', taxId: validCif(), contactPerson: 'Luis Paso', phone: '600 22 33 44', email: 'paso@zapateria.example', address: 'Calle Real 3, 28013 Madrid', sector: 'Zapatería', promo: '', promoCode: '', autoRenew: false, terms: sponsorTerms },
      { session: null, ip: freshIp() }
    );
    const lateOrder = new URL((late as { url: string }).url, 'http://localhost').searchParams.get('pedido')!;
    const lateCharge = await db.contribution.findUniqueOrThrow({ where: { paycometOrder: lateOrder } });
    await db.sponsor.update({ where: { id: lateCharge.sponsorId! }, data: { createdAt: new Date(Date.now() - 3_600_000) } });
    const first = await pay(context.org.slug, context.init.id, { matchingPool: true });
    await approveSponsor(db, context.director, context.org.id, { sponsorId: first.sponsor.id }, options);
    await deliver(lateOrder, lateCharge.totalChargedCents);
    const second = { sponsor: await db.sponsor.findUniqueOrThrow({ where: { id: lateCharge.sponsorId! } }) };
    expect(second.sponsor).toMatchObject({ status: 'PENDING', isMatchingPool: true });
    await moveDeadline(second.sponsor.id, new Date(Date.now() - 60_000));
    await sweep();
    const admitted = await db.sponsor.findUniqueOrThrow({ where: { id: second.sponsor.id } });
    expect(admitted).toMatchObject({ status: 'APPROVED', admittedTacitly: true, reassignedCents: 25_000 });
    // Su dinero salió de la bolsa Matching de la campaña: la que se libera con las donaciones es la del primero.
    const matching = await db.escrowLedgerEntry.findMany({ where: { account: 'MATCHING_POOL', sponsorId: second.sponsor.id }, select: { direction: true, amountCents: true } });
    expect(matching.reduce((sum, row) => sum + (row.direction === 'CREDIT' ? row.amountCents : -row.amountCents), 0)).toBe(0);
    expect((await db.initiative.findUniqueOrThrow({ where: { id: context.init.id } })).matchingPoolTotalCents).toBe(25_000);
    expect(admitted.isMatchingPool).toBe(false);
    // Un contracargo del segundo no apaga la bolsa del primero (financiera, N1).
    const { rawBody, contentType } = mock.buildNotification({ kind: 'CHARGEBACK', order: lateOrder, amountCents: lateCharge.totalChargedCents });
    expect(await handlePaymentWebhook(db, mock, rawBody, contentType, new Date(), { qrSecret: QR_SECRET, invoicing, documentsSecret: TEST_HMAC_SECRET })).toMatchObject({ status: 200 });
    expect(await db.initiative.findUniqueOrThrow({ where: { id: context.init.id }, select: { matchingPoolTotalCents: true, matchingPoolRemainingCents: true } })).toEqual({ matchingPoolTotalCents: 25_000, matchingPoolRemainingCents: 25_000 });
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it('una renovación retenida que se acerca al día 70 de su cobro avisa en la consola (seguridad y financiera, N2)', async () => {
    const context = await approvedAdvertising();
    const first = await startRenewal(context.org.slug, context.token, context.sponsor.id);
    const second = await startRenewal(context.org.slug, context.token, context.sponsor.id);
    const secondCharge = await db.contribution.findUniqueOrThrow({ where: { paycometOrder: orderOf(second) } });
    const firstCharge = await db.contribution.findUniqueOrThrow({ where: { paycometOrder: orderOf(first) } });
    await deliver(orderOf(second), secondCharge.totalChargedCents);
    await deliver(orderOf(first), firstCharge.totalChargedCents);
    await db.contribution.update({ where: { id: firstCharge.id }, data: { createdAt: new Date(Date.now() - 72 * DAY) } });
    await checkBlockedSponsorMoney(db, new Date(), 500);
    expect(await db.opsAlert.findFirst({ where: { dedupeKey: `SPONSOR_MONEY_BLOCKED:${firstCharge.sponsorId}`, status: 'OPEN' }, select: { severity: true, detailJson: true } })).toMatchObject({ severity: 'CRITICAL', detailJson: { reason: 'DUPLICATE_HELD' } });
  });

  it('una renovación retenida cuyo año anterior se devolvió mientras esperaba se devuelve entera al soltarse (financiera, H7)', async () => {
    const context = await approvedAdvertising();
    const first = await startRenewal(context.org.slug, context.token, context.sponsor.id);
    const second = await startRenewal(context.org.slug, context.token, context.sponsor.id);
    const secondCharge = await db.contribution.findUniqueOrThrow({ where: { paycometOrder: orderOf(second) } });
    const firstCharge = await db.contribution.findUniqueOrThrow({ where: { paycometOrder: orderOf(first) } });
    await deliver(orderOf(second), secondCharge.totalChargedCents);
    await deliver(orderOf(first), firstCharge.totalChargedCents);
    const heldId = firstCharge.sponsorId!;
    // El año que renovaba (el primer pago) queda devuelto, como tras un contracargo.
    await db.sponsor.update({ where: { id: secondCharge.sponsorId! }, data: { status: 'REFUNDED', creditPoolAt: null } });
    await db.sponsor.update({ where: { id: heldId }, data: { duplicateHeldUntil: new Date(Date.now() - 60_000) } });
    await sweepSponsorDeadlines(db, new Date(), 500, TEST_HMAC_SECRET, invoicing);
    expect(await db.contribution.findUniqueOrThrow({ where: { id: firstCharge.id } })).toMatchObject({ status: 'REFUND_PENDING' });
    expect(await db.invoice.count({ where: { sponsorId: heldId, invoiceType: 'R1' } })).toBe(1);
    expect(await db.auditLog.count({ where: { action: 'sponsor.renewal_refunded', targetId: String(heldId) } })).toBe(1);
  });

  it('la baja alcanza a un patrocinio nuevo del mismo NIF que no pide renovar, y cancela los avisos en cola (seguridad, 3 y 4)', async () => {
    const context = await approvedAdvertising();
    const { messageId } = await sendRenewalLink(db, context.director, context.org.id, { sponsorId: context.sponsor.id }, TEST_HMAC_SECRET);
    expect((await db.outboxMessage.findUniqueOrThrow({ where: { id: messageId! } })).status).toBe('PENDING');
    await optOutOfRenewalEmails({ db, secret: TEST_HMAC_SECRET, ip: freshIp() }, context.org.slug, signSponsorLink(TEST_HMAC_SECRET, 'optOut', context.sponsor.id));
    const cancelled = await db.outboxMessage.findUniqueOrThrow({ where: { id: messageId! } });
    expect(cancelled.status).toBe('CANCELLED');
    expect(cancelled.payloadJson).not.toHaveProperty('optOutToken');
    expect(cancelled.payloadJson).not.toHaveProperty('token');
    // Vuelve a pagar con el mismo NIF sin pedir «renovar cada año»: sigue de baja (no le llega la invitación); si lo pide, es un consentimiento nuevo.
    const again = await pay(context.org.slug, context.init.id, { taxId: context.cif, autoRenew: false });
    expect(again.sponsor.renewalOptOutAt).not.toBeNull();
    const asked = await pay(context.org.slug, context.init.id, { taxId: context.cif, autoRenew: true });
    expect(asked.sponsor.renewalOptOutAt).toBeNull();
  });

  it('quien firma en otra entidad no sube la factura de un comercio ajeno (seguridad, 12)', async () => {
    const victim = await team();
    const { sponsor } = await pay(victim.org.slug, victim.init.id);
    await approveSponsor(db, victim.director, victim.org.id, { sponsorId: sponsor.id }, options);
    const attacker = await team();
    const upload = (organizationId: string) => uploadSponsorEntityInvoice(db, new MemoryStorage(), attacker.director, { organizationId, sponsorId: sponsor.id, bytes: pdf('ajena'), declaredMimeType: 'application/pdf', fileName: 'f.pdf' }, options);
    await expect(upload(victim.org.id)).rejects.toThrow();
    await expect(upload(attacker.org.id)).rejects.toThrow();
    expect((await db.sponsor.findUniqueOrThrow({ where: { id: sponsor.id } })).entityInvoiceFileId).toBeNull();
  });

  it('un plazo ya vencido al suspenderse no se para: no se rechaza ni se alarga (seguridad, 6)', async () => {
    const context = await team();
    const { sponsor } = await pay(context.org.slug, context.init.id);
    await moveDeadline(sponsor.id, new Date(Date.now() - DAY));
    const { actor } = await verifiedSuperadmin(db, new Date(), 'organization.suspend');
    await suspendEntity(db, actor, { organizationId: context.org.id, reason: 'KYB_DOCUMENTS', facts: 'El certificado de la cuenta no coincide con la razón social.', correctionDeadline: '' });
    await expect(rejectSponsor(db, context.director, context.org.id, { sponsorId: sponsor.id, reason: 'No encaja con nuestras normas.' }, { hmacSecret: TEST_HMAC_SECRET, invoicing })).rejects.toMatchObject({ reason: 'DEADLINE_PASSED' });
    const suspension = await db.organizationSuspension.findFirstOrThrow({ where: { organizationId: context.org.id, liftedAt: null } });
    const { actor: lifter } = await verifiedSuperadmin(db, new Date(), 'organization.suspension_lift');
    const before = (await db.sponsor.findUniqueOrThrow({ where: { id: sponsor.id } })).decisionDeadlineAt!;
    await liftSuspension(db, lifter, { suspensionId: suspension.id, note: 'Documentos corregidos' });
    expect((await db.sponsor.findUniqueOrThrow({ where: { id: sponsor.id } })).decisionDeadlineAt).toEqual(before);
  });
});
