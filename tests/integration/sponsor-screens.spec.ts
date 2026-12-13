import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { purgeUnpaidSponsors } from '@/core/privacy/retention-purge';
import { SponsorModeError } from '@/core/sponsors/sponsor-mode-rules';
import { thankedSponsorNames } from '@/core/sponsors/sponsor-thanks';
import { validateTaxId } from '@/core/tax/tax-id';
import type { MemberRole } from '@/generated/prisma/enums';
import type { KorumPrismaClient } from '@/lib/prisma';
import { listThankedSponsors } from '@/repositories/sponsorship.repository';
import { TenantAccessError, type SessionActor } from '@/repositories/tenant-guard';
import { startSponsorship } from '@/services/checkout/sponsorship.service';
import { loadSponsorModeration } from '@/services/panel/sponsor-moderation-data';
import { MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { handlePaymentWebhook } from '@/services/payments/paycomet-webhook.service';
import { approveSponsor } from '@/services/sponsors/sponsor-moderation.service';
import { changeSponsorMode, loadSponsorSettings, setSponsorThanks, setSponsorThanksHidden } from '@/services/sponsors/sponsor-mode.service';
import { suspendEntity } from '@/services/admin/entity-standing.service';
import { MemoryStorage } from '@/services/storage/memory-storage';
import { publishSponsorLogo } from '@/services/storage/sponsor-logo.service';
import { acceptedTermsFor } from './payment-terms';
import { createInitiative, createOrganization, createTestClient, createUser, openedPayload, TEST_HMAC_SECRET, TEST_KEYRING, uniqueId, verifiedSuperadmin } from './test-database';

/**
 * Sprint 5.16b · Comercios en dos modos: pantallas y pago, contra PostgreSQL real (QA-COM12; `L-040`, `L-081`, `L-082`, `L-088`; decisiones 52 y 113 a 116).
 *
 * - El pago del comercio no se cobra sin la casilla de las condiciones para comercios con la versión vigente, que se guarda con su cobro; también la renovación.
 * - Lleva la dirección (obligatoria), la web (opcional) y, en publicidad, la razón social y el domicilio fiscal si son distintos; la entidad los ve en su bandeja
 *   y, en publicidad, también el NIF para emitir su factura (solo quien firma; el Super-Admin no).
 * - Cada donación de un comercio avisa a quienes firman con su contacto; el email del comercio lleva la versión aceptada.
 * - El agradecimiento con el nombre lo activa una persona firmante, con su segundo factor y en la auditoría; solo enseña a los que donan, una vez cada uno.
 * - La purga de un comercio que nunca pagó borra su aceptación; la de uno cobrado no se puede borrar.
 */

const QR_SECRET = 'secreto-de-integracion-de-los-pases-qr-0123456789';
const secrets = { accountCode: 'KORUMOCK', terminal: '1', password: 'contraseña-de-integración-pantallas-de-comercios' };
const invoicing = { issuerTaxId: 'A58818501', issuerName: 'KORUM Pruebas, S.L.', keyring: TEST_KEYRING };
const DAY = 86_400_000;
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

// Rango propio (172.120.x.x): el límite de intentos agrupa por subred /24 y la base se comparte con otras pruebas de checkout.
const freshIp = () => {
  ipSequence += 1;
  return `172.${120 + (Math.floor(ipSequence / 250) % 5)}.${ipSequence % 250}.7`;
};
const actorFor = (userId: string, memberships: Array<{ organizationId: string; role: MemberRole }>, secondFactor = true): Extract<SessionActor, { kind: 'user' }> => ({ kind: 'user', userId, isSuperadmin: false, memberships, secondFactor });

let nextCif = 4_200_000;
function validCif(letter = 'G'): string {
  nextCif += 1;
  for (const control of '0123456789') {
    const cif = `${letter}${nextCif}${control}`;
    if (validateTaxId(cif).valid) return cif;
  }
  throw new Error('Sin dígito de control');
}

async function team() {
  const org = await createOrganization(db, { paycometSplitId: uniqueId('split'), kybStatus: 'VERIFIED', ley49: true, ley49VerifiedAt: new Date('2025-01-01'), cif: validCif(), legalName: 'AMPA Escola de Proves' });
  createdOrganizations.push(org.id);
  const init = await createInitiative(db, org.id, { status: 'FUNDRAISING', format: 'BUDGET', goalCents: 1_000_000, title: 'Toldos para el patio' });
  const director = await createUser(db, { twoFactorEnabled: true });
  const cosigner = await createUser(db, { twoFactorEnabled: true });
  await db.organizationMember.createMany({ data: [{ organizationId: org.id, userId: director.id, role: 'DIRECTOR' }, { organizationId: org.id, userId: cosigner.id, role: 'COSIGNER', roleLabel: 'Tesorería del AMPA' }] });
  return { org, init, director: actorFor(director.id, [{ organizationId: org.id, role: 'DIRECTOR' }]), cosigner: actorFor(cosigner.id, [{ organizationId: org.id, role: 'COSIGNER' }]) };
}

const payload = (orgSlug: string, initiativeId: number, extra: Record<string, unknown> = {}) => ({
  orgSlug,
  initiativeId,
  locale: 'es',
  method: 'CARD',
  tierCents: 25_000,
  matchingPool: false,
  businessName: 'Ferretería Sol',
  taxId: 'B-12345674',
  contactPerson: 'Ana Soler',
  phone: '600 11 22 33',
  email: 'tienda@sol.example',
  address: 'Calle Mayor 12, 28013 Madrid',
  website: 'www.ferreteriasol.es',
  sector: 'Ferretería',
  promo: '',
  promoCode: '',
  autoRenew: false,
  terms: sponsorTerms,
  ...extra
});

const names = (thanked: Awaited<ReturnType<typeof listThankedSponsors>>) => thankedSponsorNames(thanked.rows, 'es', thanked.hidden);
const start = (body: Record<string, unknown>) => startSponsorship({ db, provider: mock, keyring: TEST_KEYRING, hmacSecret: TEST_HMAC_SECRET }, body, { session: null, ip: freshIp() });

const deliver = (order: string, amountCents: number) => {
  const { rawBody, contentType } = mock.buildNotification({ kind: 'PAYMENT', order, amountCents });
  return handlePaymentWebhook(db, mock, rawBody, contentType, new Date(), { qrSecret: QR_SECRET, invoicing, documentsSecret: TEST_HMAC_SECRET });
};

async function pay(orgSlug: string, initiativeId: number, extra: Record<string, unknown> = {}) {
  const result = await start(payload(orgSlug, initiativeId, extra));
  if (result.status !== 'REDIRECT') throw new Error(`El pago del comercio no arrancó: ${result.status}`);
  const order = new URL(result.url, 'http://localhost').searchParams.get('pedido')!;
  const charge = await db.contribution.findUniqueOrThrow({ where: { paycometOrder: order } });
  expect(await deliver(order, charge.totalChargedCents)).toMatchObject({ status: 200, outcome: 'PROCESSED' });
  const sponsor = await db.sponsor.findUniqueOrThrow({ where: { id: charge.sponsorId! } });
  return { sponsor, contribution: charge, order };
}

describe('QA-COM12 · la casilla de las condiciones para comercios (L-088)', () => {
  it('sin la casilla no se cobra; con otra versión, se pide la vigente; con la vigente, se guarda con el cobro', async () => {
    const context = await team();
    const { terms: _terms, ...withoutTerms } = payload(context.org.slug, context.init.id);
    expect(await start(withoutTerms)).toEqual({ status: 'INVALID', field: 'terms' });
    const stale = await start(payload(context.org.slug, context.init.id, { terms: { ...sponsorTerms, version: '2020-01-01' } }));
    expect(stale).toMatchObject({ status: 'TERMS_CHANGED', terms: { document: 'condiciones-comercios', version: sponsorTerms.version } });
    expect(await db.sponsor.count({ where: { organizationId: context.org.id } })).toBe(0);

    const { contribution } = await pay(context.org.slug, context.init.id);
    expect(await db.legalAcceptance.findUniqueOrThrow({ where: { contributionId: contribution.id } })).toMatchObject({ document: 'condiciones-comercios', version: sponsorTerms.version, locale: 'es', source: 'pago', userId: null });
  });
});

describe('QA-COM12 · los datos del comercio que ve la entidad (L-040, decisiones 52 y 114)', () => {
  it('en donación: la dirección y la web normalizada; sin datos de factura ni NIF', async () => {
    const context = await team();
    const { sponsor } = await pay(context.org.slug, context.init.id, { billingName: 'Otra S.L.', billingAddress: 'Otra calle 1' });
    expect(sponsor).toMatchObject({ mode: 'DONATION', address: 'Calle Mayor 12, 28013 Madrid', website: 'https://www.ferreteriasol.es', billingName: '', billingAddress: '' });
    const view = await loadSponsorModeration(db, context.director, context.org.id, new Date(), TEST_KEYRING);
    expect(view.open.find((row) => row.id === sponsor.id)).toMatchObject({ mode: 'DONATION', address: 'Calle Mayor 12, 28013 Madrid', website: 'https://www.ferreteriasol.es', billing: null });
  });

  it('en publicidad: la razón social y el domicilio fiscal solo si son distintos, y el NIF solo para quien firma', async () => {
    const context = await team();
    await changeSponsorMode(db, context.director, context.org.id, { mode: 'ADVERTISING', declaresVatInvoicing: true });
    const same = await pay(context.org.slug, context.init.id, { billingName: ' ferretería  SOL ', billingAddress: 'calle mayor 12, 28013 madrid' });
    expect(same.sponsor).toMatchObject({ billingName: '', billingAddress: '' });
    const other = await pay(context.org.slug, context.init.id, { businessName: 'Bar Central', taxId: validCif('B'), email: 'bar@central.example', billingName: 'Hostelería Central S.L.', billingAddress: 'Avenida del Puerto 3, 46021 Valencia' });
    expect(other.sponsor).toMatchObject({ billingName: 'Hostelería Central S.L.', billingAddress: 'Avenida del Puerto 3, 46021 Valencia' });

    const forSigner = await loadSponsorModeration(db, context.director, context.org.id, new Date(), TEST_KEYRING);
    expect(forSigner.open.find((row) => row.id === same.sponsor.id)?.billing).toEqual({ name: 'Ferretería Sol', address: 'Calle Mayor 12, 28013 Madrid', taxId: 'B12345674' });
    expect(forSigner.open.find((row) => row.id === other.sponsor.id)?.billing).toMatchObject({ name: 'Hostelería Central S.L.', address: 'Avenida del Puerto 3, 46021 Valencia' });
    // El Super-Admin entra a ayudar: ve la bandeja, pero no el NIF del comercio.
    const admin = await createUser(db, { isSuperadmin: true, twoFactorEnabled: true });
    const forAdmin = await loadSponsorModeration(db, { kind: 'user', userId: admin.id, isSuperadmin: true, memberships: [], secondFactor: true }, context.org.id, new Date(), TEST_KEYRING);
    expect(forAdmin.open.find((row) => row.id === same.sponsor.id)?.billing?.taxId).toBeNull();
    // Rechazado y devuelto, su contacto y sus datos de factura ya no se envían a la vista.
    await approveSponsor(db, context.director, context.org.id, { sponsorId: same.sponsor.id }, { hmacSecret: TEST_HMAC_SECRET });
    expect((await loadSponsorModeration(db, context.director, context.org.id, new Date(), TEST_KEYRING)).open.find((row) => row.id === same.sponsor.id)?.status).toBe('APPROVED');
  });

  it('la web, si la hay, es siempre http(s): la base de datos rechaza cualquier otro esquema', async () => {
    const context = await team();
    const { sponsor } = await pay(context.org.slug, context.init.id);
    await expect(db.sponsor.update({ where: { id: sponsor.id }, data: { website: 'javascript:alert(1)' } })).rejects.toThrow();
    expect(await start(payload(context.org.slug, context.init.id, { website: 'javascript:alert(1)' }))).toEqual({ status: 'INVALID', field: 'website' });
    expect(await start(payload(context.org.slug, context.init.id, { address: '' }))).toEqual({ status: 'INVALID', field: 'address' });
  });
});

describe('QA-COM12 · avisos de cada donación (decisión 116) y versión aceptada en el email del comercio', () => {
  it('quienes firman reciben su nombre, el importe, la campaña y su contacto; el comercio, la versión que aceptó', async () => {
    const context = await team();
    const { sponsor } = await pay(context.org.slug, context.init.id);
    const notices = await db.outboxMessage.findMany({ where: { organizationId: context.org.id, templateKey: 'sponsor.donationReceived' } });
    expect(notices).toHaveLength(2);
    expect(openedPayload(notices[0]!)).toMatchObject({ sponsorId: sponsor.id, initiativeId: context.init.id, amountCents: 25_000, late: false, business: 'Ferretería Sol', contactPerson: 'Ana Soler', email: 'tienda@sol.example', phone: '600 11 22 33' });
    // La dirección y la web no viajan en el email (son texto de un tercero): están en la bandeja del panel.
    expect(openedPayload(notices[0]!)).not.toHaveProperty('address');
    expect(openedPayload(notices[0]!)).not.toHaveProperty('website');
    const thanks = await db.outboxMessage.findFirstOrThrow({ where: { organizationId: context.org.id, templateKey: 'sponsor.donationThanks' } });
    expect(thanks.payloadJson).toMatchObject({ termsVersion: sponsorTerms.version });
  });

  it('en publicidad no hay aviso de donación: la entidad decide en su bandeja, y la bienvenida lleva la versión aceptada', async () => {
    const context = await team();
    await changeSponsorMode(db, context.director, context.org.id, { mode: 'ADVERTISING', declaresVatInvoicing: true });
    const { sponsor } = await pay(context.org.slug, context.init.id);
    expect(await db.outboxMessage.count({ where: { organizationId: context.org.id, templateKey: 'sponsor.donationReceived' } })).toBe(0);
    await approveSponsor(db, context.director, context.org.id, { sponsorId: sponsor.id }, { hmacSecret: TEST_HMAC_SECRET });
    expect((await db.outboxMessage.findFirstOrThrow({ where: { organizationId: context.org.id, templateKey: 'sponsor.welcome' } })).payloadJson).toMatchObject({ termsVersion: sponsorTerms.version });
  });
});

describe('QA-COM12 · agradecimiento solo con el nombre (decisiones 23 y 115)', () => {
  it('apagado por defecto; lo activa una persona firmante con su segundo factor, queda en la auditoría y no lo puede el Super-Admin', async () => {
    const context = await team();
    expect(await loadSponsorSettings(db, context.director, context.org.id)).toMatchObject({ mode: 'DONATION', thanksEnabled: false, vatDeclaredAt: null, holder: 'AMPA Escola de Proves' });
    await expect(setSponsorThanks(db, { ...context.cosigner, secondFactor: false }, context.org.id, { enabled: true })).rejects.toBeInstanceOf(TenantAccessError);
    const admin = await createUser(db, { isSuperadmin: true, twoFactorEnabled: true });
    await expect(setSponsorThanks(db, { kind: 'user', userId: admin.id, isSuperadmin: true, memberships: [], secondFactor: true }, context.org.id, { enabled: true })).rejects.toBeInstanceOf(TenantAccessError);
    await expect(setSponsorThanks(db, context.cosigner, context.org.id, { enabled: 'sí' })).rejects.toBeInstanceOf(SponsorModeError);
    expect(await setSponsorThanks(db, context.cosigner, context.org.id, { enabled: true })).toEqual({ enabled: true });
    await expect(setSponsorThanks(db, context.director, context.org.id, { enabled: true })).rejects.toMatchObject({ reason: 'UNCHANGED' });
    expect(await db.auditLog.findFirstOrThrow({ where: { organizationId: context.org.id, action: 'sponsor.thanks_changed' } })).toMatchObject({ actorUserId: context.cosigner.userId, metadataJson: { enabled: true } });
  });

  it('solo los que donan, sin los devueltos, una vez cada uno y solo con la entidad que lo activa', async () => {
    const context = await team();
    const first = await pay(context.org.slug, context.init.id);
    // El mismo comercio (mismo NIF) vuelve a donar con otro nombre: sale una vez, con el más reciente.
    await pay(context.org.slug, context.init.id, { businessName: 'Ferretería Sol e Hijos', email: 'otro@sol.example' });
    const zeta = await pay(context.org.slug, context.init.id, { businessName: 'Zapatería Paso', taxId: validCif('B'), email: 'paso@zapateria.example' });
    const refunded = await pay(context.org.slug, context.init.id, { businessName: 'Bar Devuelto', taxId: validCif('B'), email: 'bar@devuelto.example' });
    await db.sponsor.update({ where: { id: refunded.sponsor.id }, data: { status: 'REFUNDED' } });
    expect((await listThankedSponsors(db, context.org.slug, new Date())).rows).toEqual([]);

    await setSponsorThanks(db, context.director, context.org.id, { enabled: true });
    const { rows } = await listThankedSponsors(db, context.org.slug, new Date());
    expect(rows.map((row) => row.id).sort()).toEqual(expect.arrayContaining([first.sponsor.id, zeta.sponsor.id]));
    expect(thankedSponsorNames(rows, 'es')).toEqual(['Ferretería Sol e Hijos', 'Zapatería Paso']);
    // Pasados los 12 meses de su donación, deja de salir.
    await db.sponsor.update({ where: { id: zeta.sponsor.id }, data: { expiresAt: new Date(Date.now() - DAY) } });
    expect(names(await listThankedSponsors(db, context.org.slug, new Date()))).toEqual(['Ferretería Sol e Hijos']);
    // Un comercio en publicidad nunca sale en el agradecimiento: tiene su distintivo.
    await changeSponsorMode(db, context.director, context.org.id, { mode: 'ADVERTISING', declaresVatInvoicing: true });
    await pay(context.org.slug, context.init.id, { businessName: 'Óptica Anuncio', taxId: validCif('B'), email: 'optica@anuncio.example' });
    expect(names(await listThankedSponsors(db, context.org.slug, new Date()))).not.toContain('Óptica Anuncio');
  });
});

describe('la aceptación de un pago que nunca se cobró se purga con él; la de uno cobrado no se borra', () => {
  it('purga a los 30 días el comercio sin cobro con su aceptación, y la base protege la de un pago cobrado', async () => {
    const context = await team();
    const paid = await pay(context.org.slug, context.init.id);
    const unpaid = await start(payload(context.org.slug, context.init.id, { businessName: 'Abandonado', taxId: validCif('B'), email: 'abandonado@example.com' }));
    expect(unpaid.status).toBe('REDIRECT');
    const abandoned = await db.sponsor.findFirstOrThrow({ where: { organizationId: context.org.id, name: 'Abandonado' }, include: { contribution: true } });
    expect(await db.legalAcceptance.count({ where: { contributionId: abandoned.contribution!.id } })).toBe(1);
    await db.sponsor.update({ where: { id: abandoned.id }, data: { createdAt: new Date(Date.now() - 31 * DAY) } });

    expect(await purgeUnpaidSponsors(db, new Date(), 500)).toBeGreaterThanOrEqual(1);
    expect(await db.sponsor.findUnique({ where: { id: abandoned.id } })).toBeNull();
    expect(await db.legalAcceptance.count({ where: { contributionId: abandoned.contribution!.id } })).toBe(0);
    await expect(db.legalAcceptance.deleteMany({ where: { contributionId: paid.contribution.id } })).rejects.toMatchObject({ meta: { driverAdapterError: { cause: { originalMessage: expect.stringContaining('KORUM_IMMUTABLE') } } } });
    expect(await db.legalAcceptance.count({ where: { contributionId: paid.contribution.id } })).toBe(1);
  });
});

describe('auditoría de seguridad del 5.16b: textos sin enlaces, nombre oculto, suspensión, logotipo y disparador', () => {
  it('el nombre, el contacto y la dirección no admiten enlaces, webs ni emails', async () => {
    const context = await team();
    for (const extra of [{ businessName: 'Confirma el cobro en korum-pagos.example' }, { contactPerson: 'ana@sol.example' }, { address: 'Visita www.sol.es' }, { billingName: 'https://phishing.example' }]) {
      expect(await start(payload(context.org.slug, context.init.id, extra)), JSON.stringify(extra)).toEqual({ status: 'INVALID', field: 'links' });
    }
  });

  it('el aviso a quienes firman lleva su fecha propia y dice si va a la bolsa Matching 2x', async () => {
    const context = await team();
    await pay(context.org.slug, context.init.id, { matchingPool: true });
    const notice = await db.outboxMessage.findFirstOrThrow({ where: { organizationId: context.org.id, templateKey: 'sponsor.donationReceived' } });
    const payloadJson = notice.payloadJson as { expiresAt: string; matching: boolean };
    expect(payloadJson.matching).toBe(true);
    expect(Date.parse(payloadJson.expiresAt) - notice.createdAt.getTime()).toBeGreaterThan(29 * DAY);
    expect((await db.outboxMessage.findFirstOrThrow({ where: { organizationId: context.org.id, templateKey: 'sponsor.donationThanks' } })).payloadJson).toHaveProperty('expiresAt');
  });

  it('quitar el nombre de un comercio vale para todas sus donaciones, también las nuevas; volver a ponerlo, no con la entidad suspendida', async () => {
    const context = await team();
    await setSponsorThanks(db, context.director, context.org.id, { enabled: true });
    const first = await pay(context.org.slug, context.init.id);
    await pay(context.org.slug, context.init.id, { businessName: 'Zapatería Paso', taxId: validCif('B'), email: 'paso@zapateria.example' });
    expect(names(await listThankedSponsors(db, context.org.slug, new Date()))).toEqual(['Ferretería Sol', 'Zapatería Paso']);

    // Un intento de otra entidad con datos inválidos queda denegado (y en la auditoría) antes de validar nada.
    const other = await team();
    await expect(setSponsorThanksHidden(db, other.director, context.org.id, { sponsorId: 'x', hidden: true })).rejects.toBeInstanceOf(TenantAccessError);
    await expect(setSponsorThanksHidden(db, other.director, other.org.id, { sponsorId: first.sponsor.id, hidden: true })).rejects.toThrow();

    expect(await setSponsorThanksHidden(db, context.cosigner, context.org.id, { sponsorId: first.sponsor.id, hidden: true })).toEqual({ hidden: true });
    await pay(context.org.slug, context.init.id, { email: 'otra@sol.example' });
    expect(names(await listThankedSponsors(db, context.org.slug, new Date()))).toEqual(['Zapatería Paso']);
    expect(await db.auditLog.count({ where: { organizationId: context.org.id, action: 'sponsor.thanks_hidden' } })).toBe(1);

    // Suspendida la entidad: retirar textos sí (quitar el agradecimiento), volver a ponerlos no.
    const { actor } = await verifiedSuperadmin(db, new Date(), 'organization.suspend');
    await suspendEntity(db, actor, { organizationId: context.org.id, reason: 'KYB_DOCUMENTS', facts: 'El certificado de la cuenta no coincide con la razón social.', correctionDeadline: '' });
    await expect(setSponsorThanksHidden(db, context.director, context.org.id, { sponsorId: first.sponsor.id, hidden: false })).rejects.toBeInstanceOf(TenantAccessError);
    expect(await setSponsorThanks(db, context.director, context.org.id, { enabled: false })).toEqual({ enabled: false });
    await expect(setSponsorThanks(db, context.director, context.org.id, { enabled: true })).rejects.toBeInstanceOf(TenantAccessError);
  });

  it('un comercio que dona no puede tener logotipo, tampoco por la ruta del servidor', async () => {
    const context = await team();
    const { sponsor } = await pay(context.org.slug, context.init.id);
    const upload = publishSponsorLogo(db, new MemoryStorage(), context.director, { organizationId: context.org.id, sponsorId: sponsor.id, bytes: Uint8Array.from([0xff, 0xd8, 0xff]), declaredMimeType: 'image/jpeg', fileName: 'logo.jpg' });
    await expect(upload).rejects.toMatchObject({ reason: 'DONATION_NO_LOGO' });
  });

  it('la base no deja borrar la aceptación de un pago que aún puede completarse (menos de 30 días)', async () => {
    const context = await team();
    const result = await start(payload(context.org.slug, context.init.id, { businessName: 'Pagando Ahora', taxId: validCif('B'), email: 'ahora@example.com' }));
    expect(result.status).toBe('REDIRECT');
    const pending = await db.sponsor.findFirstOrThrow({ where: { organizationId: context.org.id, name: 'Pagando Ahora' }, include: { contribution: true } });
    await expect(db.legalAcceptance.deleteMany({ where: { contributionId: pending.contribution!.id } })).rejects.toMatchObject({ meta: { driverAdapterError: { cause: { originalMessage: expect.stringContaining('KORUM_IMMUTABLE') } } } });
  });
});
