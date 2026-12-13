import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getAccountBalance, getRaisedFromLedger, getTrialBalance } from '@/core/finance/ledger.service';
import { checkSponsorMoney } from '@/core/jobs/handlers/sponsor-money-checks';
import { SponsorModeError } from '@/core/sponsors/sponsor-mode-rules';
import { signRenewalToken } from '@/core/sponsors/sponsor-renewal-token';
import { spanishFiscalYear } from '@/core/checkout/checkout-rules';
import { exportModel182 } from '@/core/tax/model182.service';
import { validateTaxId } from '@/core/tax/tax-id';
import type { MemberRole } from '@/generated/prisma/enums';
import type { KorumPrismaClient } from '@/lib/prisma';
import { getSponsorshipDocuments, listFriendlySponsors } from '@/repositories/sponsorship.repository';
import { TenantAccessError, type SessionActor } from '@/repositories/tenant-guard';
import { loadRenewalOffer } from '@/services/checkout/sponsor-renewal.service';
import { startSponsorship } from '@/services/checkout/sponsorship.service';
import { MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { handlePaymentWebhook } from '@/services/payments/paycomet-webhook.service';
import { payoutCandidates } from '@/services/payments/payout-candidates';
import { approveSponsor } from '@/services/sponsors/sponsor-moderation.service';
import { changeSponsorMode } from '@/services/sponsors/sponsor-mode.service';
import { createInitiative, createOrganization, createTestClient, createUser, TEST_HMAC_SECRET, TEST_KEYRING, uniqueId } from './test-database';
import { acceptedTermsFor } from './payment-terms';

/**
 * Sprint 5.16a · Comercios en dos modos: el motor contra PostgreSQL real (decisión 23; QA-COM10 y QA-COM11).
 *
 * - **Donación** (por defecto): el dinero entra directo y suma al momento, sin moderación; paga el nivel, la gestión y su IVA; certificado y Modelo 182 si la
 *   entidad tiene la Ley 49/2002 acreditada; sin renovación ni distintivo.
 * - **Publicidad**: la declaración de IVA queda registrada y avisa a quienes firman; el comercio paga además el IVA de la entidad, que pasa a su Fondo de
 *   actividades al admitirlo; una ampliación (mismo NIF, otro email) no se modera, sube su categoría y se muestra una sola vez.
 * - Volver a donación: los distintivos siguen hasta su fecha, sin renovación ni ampliaciones; los pagos nuevos son donaciones.
 */

const QR_SECRET = 'secreto-de-integracion-de-los-pases-qr-0123456789';
const secrets = { accountCode: 'KORUMOCK', terminal: '1', password: 'contraseña-de-integración-comercios-en-dos-modos' };
const invoicing = { issuerTaxId: 'A58818501', issuerName: 'KORUM Pruebas, S.L.', keyring: TEST_KEYRING };
let db: KorumPrismaClient;
let sponsorTerms: Awaited<ReturnType<typeof acceptedTermsFor>>;
let mock: MockPaycometProvider;
let ipSequence = 0;
const createdOrganizations: string[] = [];

beforeAll(async () => {
  db = createTestClient();
  mock = new MockPaycometProvider({ secrets });
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
});

afterAll(async () => {
  await db.outboxMessage.deleteMany({ where: { organizationId: { in: createdOrganizations }, status: 'PENDING' } });
  await db.$disconnect();
});

// Rango propio (172.90.x.x): el límite de intentos agrupa por subred /24 y la base se comparte con otras pruebas de checkout.
const freshIp = () => {
  ipSequence += 1;
  return `172.${90 + (Math.floor(ipSequence / 250) % 5)}.${ipSequence % 250}.9`;
};
const actorFor = (userId: string, memberships: Array<{ organizationId: string; role: MemberRole }>, secondFactor = true): Extract<SessionActor, { kind: 'user' }> => ({ kind: 'user', userId, isSuperadmin: false, memberships, secondFactor });

/** El CIF es único en la tabla: cada entidad de prueba lleva uno válido y distinto. */
let nextCif = 3_100_000;
function validCif(letter = 'G'): string {
  nextCif += 1;
  for (const control of '0123456789') {
    const cif = `${letter}${nextCif}${control}`;
    if (validateTaxId(cif).valid) return cif;
  }
  throw new Error('Sin dígito de control');
}

async function team(organization: Parameters<typeof createOrganization>[1] = {}) {
  const org = await createOrganization(db, { paycometSplitId: uniqueId('split'), kybStatus: 'VERIFIED', ley49: true, ley49VerifiedAt: new Date('2025-01-01'), cif: validCif(), legalName: 'AMPA Escola de Proves', ...organization });
  createdOrganizations.push(org.id);
  const init = await createInitiative(db, org.id, { status: 'FUNDRAISING', format: 'BUDGET', goalCents: 1_000_000, title: 'Toldos para el patio' });
  const director = await createUser(db, { twoFactorEnabled: true });
  const cosigner = await createUser(db, { twoFactorEnabled: true });
  await db.organizationMember.createMany({ data: [{ organizationId: org.id, userId: director.id, role: 'DIRECTOR' }, { organizationId: org.id, userId: cosigner.id, role: 'COSIGNER', roleLabel: 'Tesorería del AMPA' }] });
  return { org, init, director: actorFor(director.id, [{ organizationId: org.id, role: 'DIRECTOR' }]), cosigner: actorFor(cosigner.id, [{ organizationId: org.id, role: 'COSIGNER' }]) };
}

const deliver = (kind: 'PAYMENT' | 'CHARGEBACK', order: string, amountCents: number) => {
  const { rawBody, contentType } = mock.buildNotification({ kind, order, amountCents });
  return handlePaymentWebhook(db, mock, rawBody, contentType, new Date(), { qrSecret: QR_SECRET, invoicing, documentsSecret: TEST_HMAC_SECRET });
};

/** Un comercio que paga por el checkout. Devuelve el comercio y su cobro ya confirmados. */
async function pay(orgSlug: string, initiativeId: number, extra: Record<string, unknown> = {}) {
  const result = await startSponsorship(
    { db, provider: mock, keyring: TEST_KEYRING, hmacSecret: TEST_HMAC_SECRET },
    {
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
      sector: 'Ferretería',
      promo: '10 % en herramientas',
      promoCode: 'sol10',
      autoRenew: true,
      address: 'Calle Mayor 12, 28013 Madrid',
      terms: sponsorTerms,
      ...extra
    },
    { session: null, ip: freshIp() }
  );
  if (result.status !== 'REDIRECT') throw new Error(`El pago del comercio no arrancó: ${result.status}`);
  const order = new URL(result.url, 'http://localhost').searchParams.get('pedido')!;
  const charge = await db.contribution.findUniqueOrThrow({ where: { paycometOrder: order } });
  expect(await deliver('PAYMENT', order, charge.totalChargedCents)).toMatchObject({ status: 200, outcome: 'PROCESSED' });
  const contribution = await db.contribution.findUniqueOrThrow({ where: { paycometOrder: order } });
  const sponsor = await db.sponsor.findUniqueOrThrow({ where: { id: contribution.sponsorId! } });
  return { sponsor, contribution, order };
}

const balance = async (account: 'SPONSOR_ENTITY_VAT' | 'ORG_ACTIVITY_FUND', organizationId: string, sponsorId: number) => (await getAccountBalance(db, account, { organizationId, sponsorId })).balanceCents;
const toAdvertising = (context: Awaited<ReturnType<typeof team>>) => changeSponsorMode(db, context.director, context.org.id, { mode: 'ADVERTISING', declaresVatInvoicing: true });
const payinOf = async (contributionId: number) => {
  const journal = await db.ledgerJournal.findFirstOrThrow({ where: { contributionId, kind: 'PAYIN_SPONSOR' }, include: { entries: true } });
  return Object.fromEntries(journal.entries.map((entry) => [`${entry.direction}:${entry.account}`, entry.amountCents]));
};

// La casilla de las condiciones para comercios con la versión vigente (Sprint 5.16b): sin ella no se paga.
beforeAll(async () => {
  sponsorTerms = await acceptedTermsFor(db, 'SPONSOR');
});

describe('QA-COM10 · comercio en modo donación (por defecto)', () => {
  it('una entidad nueva empieza en donación: el comercio paga 250 € más la gestión con su IVA, su dinero suma al momento y no espera moderación', async () => {
    const context = await team();
    expect(context.org.sponsorMode).toBe('DONATION');
    const { sponsor, contribution } = await pay(context.org.slug, context.init.id, { provinceCode: '08' });

    expect(contribution).toMatchObject({ status: 'COMPLETED', amountCents: 25_000, totalChargedCents: 25_000 + 3_750 + 788 });
    expect(sponsor).toMatchObject({ mode: 'DONATION', status: 'APPROVED', entityVatCents: 0, amplifiesId: null, autoRenew: false, promo: '', code: '' });
    expect(await payinOf(contribution.id)).toEqual({ 'DEBIT:PSP_CLEARING': 29_538, 'CREDIT:INITIATIVE_ESCROW': 25_000, 'CREDIT:KORUM_REVENUE_SPONSOR_FEE': 3_750, 'CREDIT:TAX_PAYABLE_VAT': 788 });
    expect(await db.initiative.findUniqueOrThrow({ where: { id: context.init.id }, select: { raisedCents: true, totalContributions: true } })).toEqual({ raisedCents: 25_000, totalContributions: 1 });
    expect(await getRaisedFromLedger(db, context.init.id)).toBe(25_000);

    // Es un donante: su NIF cifrado, su razón social y su provincia van con el cobro, como los de una familia.
    expect(contribution).toMatchObject({ donorFullName: 'FERRETERÍA SOL', donorProvinceCode: '08', fiscalYear: spanishFiscalYear(new Date()) });
    expect(contribution.donorTaxIdEnc).not.toContain('B12345674');
    // La factura de KORUM es por la gestión de la donación; el comercio recibe su agradecimiento con sus documentos y queda en la auditoría.
    expect(await db.invoice.findFirstOrThrow({ where: { sponsorId: sponsor.id } })).toMatchObject({ baseAmountCents: 3_750, taxAmountCents: 788, concept: expect.stringContaining('gestión de la donación') });
    expect(await db.outboxMessage.findFirstOrThrow({ where: { templateKey: 'sponsor.donationThanks', organizationId: context.org.id } })).toMatchObject({ toAddress: 'tienda@sol.example', payloadJson: expect.objectContaining({ amountCents: 25_000, late: false }) });
    expect(await db.auditLog.count({ where: { action: 'sponsor.donation_received', targetId: String(sponsor.id) } })).toBe(1);
    // Nadie tiene que decidir nada, y no sale en el directorio de comercios con categoría (su agradecimiento con el nombre llega en el 5.16b).
    expect(await db.outboxMessage.count({ where: { templateKey: 'sponsor.awaitingDecision', organizationId: context.org.id } })).toBe(0);
    expect((await listFriendlySponsors(db, context.org.slug, new Date())).map((row) => row.id)).not.toContain(sponsor.id);
  });

  it('con la Ley 49/2002 acreditada recibe certificado y entra en el Modelo 182 del año del pago, aunque su campaña siga recaudando', async () => {
    const context = await team();
    const { contribution } = await pay(context.org.slug, context.init.id, { provinceCode: '08' });
    const year = spanishFiscalYear(new Date());
    const file = await exportModel182(db, TEST_KEYRING, context.director, { organizationId: context.org.id, fiscalYear: year, contactPhone: '934128890', contactName: 'Carla Puig' });
    expect(file.donorCount).toBe(1);
    expect(file.totalCents).toBe(25_000);
    // Firme desde el pago: no se señala como pendiente de resolver.
    expect(file.unresolved).toEqual({ contributions: 0, amountCents: 0 });
    expect(file.content).toContain('B12345674');
    const documents = await getSponsorshipDocuments(db, context.org.slug, contribution.paycometOrder!);
    expect(documents).toMatchObject({ sponsor: { mode: 'DONATION' }, organization: { ley49: true } });
  });

  it('sin provincia el certificado sale igual, pero el Modelo 182 no puede declararlo y lo dice', async () => {
    const context = await team();
    await pay(context.org.slug, context.init.id);
    const file = await exportModel182(db, TEST_KEYRING, context.director, { organizationId: context.org.id, fiscalYear: spanishFiscalYear(new Date()), contactPhone: '934128890', contactName: 'Carla Puig' });
    expect(file.donorCount).toBe(0);
    expect(file.excluded).toEqual({ contributions: 1, amountCents: 25_000 });
  });

  it('la gestión de donación es la suya: la entidad puede tener un porcentaje distinto del de publicidad', async () => {
    const context = await team({ sponsorDonationFeeBps: 1_000, sponsorFeeBps: 2_000 });
    const { contribution, sponsor } = await pay(context.org.slug, context.init.id);
    expect(sponsor.feeGeneratedCents).toBe(2_500);
    expect(contribution.totalChargedCents).toBe(25_000 + 2_500 + 525);
  });

  it('con la campaña ya cerrada no espera ninguna decisión: se coloca en otra campaña de la entidad, nunca se devuelve', async () => {
    const context = await team();
    const other = await createInitiative(db, context.org.id, { status: 'FUNDRAISING', format: 'BUDGET', goalCents: 1_000_000, title: 'Pizarras digitales' });
    const result = await startSponsorship(
      { db, provider: mock, keyring: TEST_KEYRING, hmacSecret: TEST_HMAC_SECRET },
      { orgSlug: context.org.slug, initiativeId: context.init.id, locale: 'es', method: 'CARD', tierCents: 10_000, matchingPool: false, businessName: 'Bar Central', taxId: 'B-12345674', contactPerson: 'Luis', phone: '600 44 55 66', email: 'bar@central.example', sector: '', promo: '', promoCode: '', autoRenew: false, address: 'Calle Mayor 12, 28013 Madrid', terms: sponsorTerms },
      { session: null, ip: freshIp() }
    );
    if (result.status !== 'REDIRECT') throw new Error(result.status);
    const order = new URL(result.url, 'http://localhost').searchParams.get('pedido')!;
    await db.initiative.update({ where: { id: context.init.id }, data: { status: 'CLOSED' } });
    const charge = await db.contribution.findUniqueOrThrow({ where: { paycometOrder: order } });
    expect(await deliver('PAYMENT', order, charge.totalChargedCents)).toMatchObject({ outcome: 'PROCESSED' });
    const sponsor = await db.sponsor.findUniqueOrThrow({ where: { id: charge.sponsorId! } });
    expect(sponsor).toMatchObject({ status: 'APPROVED', reassignedCents: 10_000 });
    expect(await db.initiative.findUniqueOrThrow({ where: { id: other.id }, select: { raisedCents: true } })).toEqual({ raisedCents: 10_000 });
    expect(await db.outboxMessage.findFirstOrThrow({ where: { templateKey: 'sponsor.donationThanks', organizationId: context.org.id } })).toMatchObject({ payloadJson: expect.objectContaining({ late: true }) });
    expect(await db.outboxMessage.count({ where: { templateKey: 'sponsor.awaitingDecision', organizationId: context.org.id } })).toBe(0);
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it('su bolsa Matching 2x se activa al cobrarse y es anónima', async () => {
    const context = await team();
    await pay(context.org.slug, context.init.id, { matchingPool: true });
    expect(await db.initiative.findUniqueOrThrow({ where: { id: context.init.id }, select: { matchingPoolTotalCents: true, matchingPoolRemainingCents: true, matchingSponsorName: true } })).toEqual({
      matchingPoolTotalCents: 25_000,
      matchingPoolRemainingCents: 25_000,
      matchingSponsorName: null
    });
  });
});

describe('QA-COM11 · comercio en modo publicidad', () => {
  it('pasar a publicidad pide la declaración de IVA y una persona firmante con segundo factor; queda registrada, avisa a quienes firman y no la hace el Super-Admin', async () => {
    const context = await team();
    await expect(changeSponsorMode(db, context.director, context.org.id, { mode: 'ADVERTISING', declaresVatInvoicing: false })).rejects.toBeInstanceOf(SponsorModeError);
    await expect(changeSponsorMode(db, { ...context.director, secondFactor: false }, context.org.id, { mode: 'ADVERTISING', declaresVatInvoicing: true })).rejects.toBeInstanceOf(TenantAccessError);
    const superadmin = await createUser(db, { isSuperadmin: true, twoFactorEnabled: true });
    await expect(changeSponsorMode(db, { kind: 'user', userId: superadmin.id, isSuperadmin: true, memberships: [], secondFactor: true }, context.org.id, { mode: 'ADVERTISING', declaresVatInvoicing: true })).rejects.toBeInstanceOf(TenantAccessError);
    const outsider = await team();
    await expect(changeSponsorMode(db, outsider.director, context.org.id, { mode: 'ADVERTISING', declaresVatInvoicing: true })).rejects.toBeInstanceOf(TenantAccessError);

    expect(await toAdvertising(context)).toEqual({ mode: 'ADVERTISING' });
    const organization = await db.organization.findUniqueOrThrow({ where: { id: context.org.id } });
    expect(organization).toMatchObject({ sponsorMode: 'ADVERTISING', sponsorVatDeclaredAt: expect.any(Date) });
    expect(organization.sponsorVatDeclaredAt).toBeInstanceOf(Date);
    // Quién lo hizo queda en la auditoría (Sprint 5.11c, N45: la columna se retiró).
    expect(await db.auditLog.count({ where: { action: 'sponsor.mode_changed', organizationId: context.org.id, actorUserId: context.director.userId } })).toBe(1);
    expect(await db.auditLog.findFirstOrThrow({ where: { action: 'sponsor.mode_changed', organizationId: context.org.id } })).toMatchObject({ metadataJson: { from: 'DONATION', to: 'ADVERTISING', vatInvoicingDeclared: true } });
    expect(await db.outboxMessage.count({ where: { templateKey: 'sponsor.modeChanged', organizationId: context.org.id } })).toBe(2);
    await expect(toAdvertising(context)).rejects.toMatchObject({ reason: 'UNCHANGED' });
  });

  it('el comercio paga además el IVA de la entidad, que espera la moderación; al admitirlo pasa al Fondo de actividades de la entidad', async () => {
    const context = await team();
    await toAdvertising(context);
    const { sponsor, contribution } = await pay(context.org.slug, context.init.id);
    expect(contribution.totalChargedCents).toBe(25_000 + 5_250 + 3_750 + 788);
    expect(sponsor).toMatchObject({ mode: 'ADVERTISING', status: 'PENDING', entityVatCents: 5_250, categoryLevel: 'PLATA' });
    expect(await payinOf(contribution.id)).toMatchObject({ 'CREDIT:INITIATIVE_ESCROW': 25_000, 'CREDIT:SPONSOR_ENTITY_VAT': 5_250 });
    // El proyecto ve el nivel íntegro: el IVA de la entidad no cuenta para la meta.
    expect(await db.initiative.findUniqueOrThrow({ where: { id: context.init.id }, select: { raisedCents: true } })).toEqual({ raisedCents: 25_000 });
    expect(await balance('SPONSOR_ENTITY_VAT', context.org.id, sponsor.id)).toBe(5_250);
    expect(await db.contribution.findUniqueOrThrow({ where: { id: contribution.id }, select: { donorTaxIdEnc: true } })).toEqual({ donorTaxIdEnc: null });

    await approveSponsor(db, context.director, context.org.id, { sponsorId: sponsor.id }, { hmacSecret: TEST_HMAC_SECRET });
    expect(await balance('SPONSOR_ENTITY_VAT', context.org.id, sponsor.id)).toBe(0);
    expect(await balance('ORG_ACTIVITY_FUND', context.org.id, sponsor.id)).toBe(5_250);
    expect(await db.activityFundDeposit.findFirstOrThrow({ where: { sponsorId: sponsor.id } })).toMatchObject({ kind: 'ENTITY_VAT', amountCents: 5_250, contributionId: contribution.id });
    expect(await db.outboxMessage.findFirstOrThrow({ where: { templateKey: 'activityFund.received', organizationId: context.org.id } })).toMatchObject({ payloadJson: expect.objectContaining({ amountCents: 5_250, source: 'ENTITY_VAT' }) });
    // El dinero de un comercio en publicidad no es un donativo: nunca entra en el Modelo 182.
    const file = await exportModel182(db, TEST_KEYRING, context.director, { organizationId: context.org.id, fiscalYear: spanishFiscalYear(new Date()), contactPhone: '934128890', contactName: 'Carla Puig' });
    expect(file.donorCount).toBe(0);
    expect(file.excluded).toEqual({ contributions: 0, amountCents: 0 });
    expect(await checkSponsorMoney(db, new Date())).toBeGreaterThanOrEqual(0);
    expect(await db.opsAlert.findUnique({ where: { dedupeKey: `RECONCILIATION_MISMATCH:SPONSOR:${sponsor.id}` } })).toBeNull();
  });

  it('una ampliación del mismo comercio (mismo NIF, otro email) no se modera, sube su categoría hasta su fecha y se muestra una sola vez', async () => {
    const context = await team();
    await toAdvertising(context);
    const first = await pay(context.org.slug, context.init.id);
    await approveSponsor(db, context.director, context.org.id, { sponsorId: first.sponsor.id }, { hmacSecret: TEST_HMAC_SECRET });
    const year = await db.sponsor.findUniqueOrThrow({ where: { id: first.sponsor.id } });

    const second = await pay(context.org.slug, context.init.id, { email: 'ana@sol.example', contactPerson: 'Ana Pérez', taxId: 'b12345674' });
    expect(second.sponsor).toMatchObject({ amplifiesId: first.sponsor.id, status: 'APPROVED', mode: 'ADVERTISING', entityVatCents: 5_250, autoRenew: false });
    expect(second.sponsor.expiresAt.getTime()).toBe(year.expiresAt.getTime());
    // 250 € + 250 € = 500 €: llega al nivel más alto.
    expect(await db.sponsor.findUniqueOrThrow({ where: { id: first.sponsor.id }, select: { categoryLevel: true, tierRank: true } })).toEqual({ categoryLevel: 'ORO', tierRank: 3 });
    expect(await db.initiative.findUniqueOrThrow({ where: { id: context.init.id }, select: { raisedCents: true, totalContributions: true } })).toEqual({ raisedCents: 50_000, totalContributions: 2 });
    expect((await listFriendlySponsors(db, context.org.slug, new Date())).map((row) => [row.id, row.categoryLevel])).toEqual([[first.sponsor.id, 'ORO']]);
    // Su IVA de la entidad, al Fondo al momento; su aviso, con la categoría nueva.
    expect(await balance('ORG_ACTIVITY_FUND', context.org.id, second.sponsor.id)).toBe(5_250);
    expect(await db.outboxMessage.findFirstOrThrow({ where: { templateKey: 'sponsor.amplified', organizationId: context.org.id } })).toMatchObject({ toAddress: 'ana@sol.example', payloadJson: expect.objectContaining({ level: 'ORO' }) });
    expect(await db.auditLog.count({ where: { action: 'sponsor.amplified', targetId: String(second.sponsor.id) } })).toBe(1);
    expect(await db.invoice.findFirstOrThrow({ where: { sponsorId: second.sponsor.id } })).toMatchObject({ concept: expect.stringContaining('Ampliación') });
    // Otro NIF es otro comercio: espera la moderación.
    const other = await pay(context.org.slug, context.init.id, { taxId: validCif('B'), businessName: 'Óptica Mar' });
    expect(other.sponsor).toMatchObject({ amplifiesId: null, status: 'PENDING' });
  });

  it('un contracargo con el IVA de la entidad ya en su Fondo lo saca de allí, y la ampliación deshecha baja la categoría', async () => {
    const context = await team();
    await toAdvertising(context);
    const first = await pay(context.org.slug, context.init.id);
    await approveSponsor(db, context.director, context.org.id, { sponsorId: first.sponsor.id }, { hmacSecret: TEST_HMAC_SECRET });
    const second = await pay(context.org.slug, context.init.id, { email: 'otra@sol.example' });

    expect(await deliver('CHARGEBACK', second.order, second.contribution.totalChargedCents)).toMatchObject({ status: 200 });
    const journal = await db.ledgerJournal.findFirstOrThrow({ where: { contributionId: second.contribution.id, kind: 'CHARGEBACK' }, include: { entries: true } });
    const amounts = Object.fromEntries(journal.entries.map((entry) => [`${entry.direction}:${entry.account}`, entry.amountCents]));
    expect(amounts).toMatchObject({ 'DEBIT:INITIATIVE_ESCROW': 25_000, 'DEBIT:ORG_ACTIVITY_FUND': 5_250, 'CREDIT:PSP_CLEARING': second.contribution.totalChargedCents });
    expect(amounts['DEBIT:CHARGEBACK_LOSSES']).toBeUndefined();
    expect(await balance('ORG_ACTIVITY_FUND', context.org.id, second.sponsor.id)).toBe(0);
    // La ampliación deshecha ya no suma: el año vuelve a PLATA, y conserva su IVA en el Fondo.
    expect(await db.sponsor.findUniqueOrThrow({ where: { id: first.sponsor.id }, select: { categoryLevel: true } })).toEqual({ categoryLevel: 'PLATA' });
    expect(await balance('ORG_ACTIVITY_FUND', context.org.id, first.sponsor.id)).toBe(5_250);
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it('volver a donación: el distintivo sigue hasta su fecha, sin renovación ni ampliaciones; el pago nuevo del mismo comercio es una donación', async () => {
    const context = await team();
    await toAdvertising(context);
    const first = await pay(context.org.slug, context.init.id);
    await approveSponsor(db, context.director, context.org.id, { sponsorId: first.sponsor.id }, { hmacSecret: TEST_HMAC_SECRET });
    const year = await db.sponsor.findUniqueOrThrow({ where: { id: first.sponsor.id } });
    const token = signRenewalToken(TEST_HMAC_SECRET, year.id, year.expiresAt);

    expect(await changeSponsorMode(db, context.cosigner, context.org.id, { mode: 'DONATION', declaresVatInvoicing: false })).toEqual({ mode: 'DONATION' });
    expect(await db.organization.findUniqueOrThrow({ where: { id: context.org.id }, select: { sponsorMode: true, sponsorVatDeclaredAt: true } })).toEqual({ sponsorMode: 'DONATION', sponsorVatDeclaredAt: null });
    expect((await listFriendlySponsors(db, context.org.slug, new Date())).map((row) => row.id)).toEqual([first.sponsor.id]);
    // Ya no se ofrece renovar: el enlace firmado responde como uno que no vale.
    expect(await loadRenewalOffer(db, TEST_HMAC_SECRET, context.org.slug, token, TEST_KEYRING, new Date(year.expiresAt.getTime() - 86_400_000))).toEqual({ status: 'INVALID' });

    const again = await pay(context.org.slug, context.init.id);
    expect(again.sponsor).toMatchObject({ mode: 'DONATION', amplifiesId: null, status: 'APPROVED', entityVatCents: 0 });
    expect(again.contribution.totalChargedCents).toBe(29_538);
  });
});

describe('Correcciones de las auditorías del 5.16a', () => {
  it('la liquidación de la campaña no puede gastar el IVA de la entidad: queda para el Fondo, desde el mismo cobro (financiera, H1)', async () => {
    const context = await team();
    await toAdvertising(context);
    const { sponsor, contribution } = await pay(context.org.slug, context.init.id);
    await approveSponsor(db, context.director, context.org.id, { sponsorId: sponsor.id }, { hmacSecret: TEST_HMAC_SECRET });
    const candidates = await payoutCandidates(db, context.init.id, -1);
    expect(candidates.find((candidate) => candidate.contributionId === contribution.id)?.totalChargedCents).toBe(contribution.totalChargedCents - 5_250);
  });

  it('un comercio que dona cuya reserva de la bolsa caducó mientras pagaba no abre una segunda bolsa: su dinero suma a la hucha (financiera, H2)', async () => {
    const context = await team();
    const slow = await startSponsorship(
      { db, provider: mock, keyring: TEST_KEYRING, hmacSecret: TEST_HMAC_SECRET },
      { orgSlug: context.org.slug, initiativeId: context.init.id, locale: 'es', method: 'BIZUM', tierCents: 10_000, matchingPool: true, businessName: 'Bar Lento', taxId: validCif('B'), contactPerson: 'Luis', phone: '600 44 55 66', email: 'bar@lento.example', sector: '', promo: '', promoCode: '', autoRenew: false, address: 'Calle Mayor 12, 28013 Madrid', terms: sponsorTerms },
      { session: null, ip: freshIp() }
    );
    if (slow.status !== 'REDIRECT') throw new Error(slow.status);
    const slowOrder = new URL(slow.url, 'http://localhost').searchParams.get('pedido')!;
    // Su reserva de 30 minutos caduca: otro comercio puede pedir la bolsa.
    await db.sponsor.updateMany({ where: { contribution: { paycometOrder: slowOrder } }, data: { createdAt: new Date(Date.now() - 3_600_000) } });
    await pay(context.org.slug, context.init.id, { matchingPool: true, tierCents: 50_000 });
    const slowCharge = await db.contribution.findUniqueOrThrow({ where: { paycometOrder: slowOrder } });
    expect(await deliver('PAYMENT', slowOrder, slowCharge.totalChargedCents)).toMatchObject({ outcome: 'PROCESSED' });
    const slowSponsor = await db.sponsor.findUniqueOrThrow({ where: { id: slowCharge.sponsorId! } });
    expect(slowSponsor).toMatchObject({ status: 'APPROVED', isMatchingPool: false });
    expect(await db.sponsor.count({ where: { initiativeId: context.init.id, isMatchingPool: true, status: 'APPROVED' } })).toBe(1);
    expect(await db.initiative.findUniqueOrThrow({ where: { id: context.init.id }, select: { raisedCents: true, matchingPoolTotalCents: true } })).toEqual({ raisedCents: 10_000, matchingPoolTotalCents: 50_000 });
    expect(await getRaisedFromLedger(db, context.init.id)).toBe(10_000);
    expect((await getAccountBalance(db, 'MATCHING_POOL', { initiativeId: context.init.id, sponsorId: slowSponsor.id })).balanceCents).toBe(0);
  });

  it('una ampliación lleva el nombre ya moderado de su año y, pagada desde otro email, también se le avisa al del año (seguridad, H1)', async () => {
    const context = await team();
    await toAdvertising(context);
    const first = await pay(context.org.slug, context.init.id);
    await approveSponsor(db, context.director, context.org.id, { sponsorId: first.sponsor.id }, { hmacSecret: TEST_HMAC_SECRET });
    const second = await pay(context.org.slug, context.init.id, { businessName: 'Texto que nadie ha revisado', email: 'otro@ajeno.example', matchingPool: true });
    expect(second.sponsor).toMatchObject({ amplifiesId: first.sponsor.id, name: 'Ferretería Sol' });
    expect(await db.initiative.findUniqueOrThrow({ where: { id: context.init.id }, select: { matchingSponsorName: true } })).toEqual({ matchingSponsorName: 'Ferretería Sol' });
    const notices = await db.outboxMessage.findMany({ where: { templateKey: 'sponsor.amplified', organizationId: context.org.id }, orderBy: { id: 'asc' } });
    expect(notices.map((notice) => [notice.toAddress, (notice.payloadJson as { otherEmail: boolean }).otherEmail])).toEqual([
      ['otro@ajeno.example', false],
      ['tienda@sol.example', true]
    ]);
    // Desde el Sprint 5.16c la renovación propone la categoría actual, la de la suma, y el comercio elige (decisión 121, que cambia la H4 del 5.16a).
    const year = await db.sponsor.findUniqueOrThrow({ where: { id: first.sponsor.id } });
    expect(year.categoryLevel).toBe('ORO');
    const offer = await loadRenewalOffer(db, TEST_HMAC_SECRET, context.org.slug, signRenewalToken(TEST_HMAC_SECRET, year.id, year.expiresAt), TEST_KEYRING, new Date(year.expiresAt.getTime() - 86_400_000));
    expect(offer).toMatchObject({ status: 'OK', level: 'ORO' });
    expect(offer.status === 'OK' ? offer.options.find((option) => option.amountCents === offer.proposedTierCents)?.level : null).toBe('ORO');
  });

  it('si al cobrarse su año ya no vale, la ampliación se modera como un pago nuevo y con la categoría de su propio importe (financiera, H3)', async () => {
    const context = await team();
    await toAdvertising(context);
    const first = await pay(context.org.slug, context.init.id);
    await approveSponsor(db, context.director, context.org.id, { sponsorId: first.sponsor.id }, { hmacSecret: TEST_HMAC_SECRET });
    const started = await startSponsorship(
      { db, provider: mock, keyring: TEST_KEYRING, hmacSecret: TEST_HMAC_SECRET },
      { orgSlug: context.org.slug, initiativeId: context.init.id, locale: 'es', method: 'CARD', tierCents: 25_000, matchingPool: false, businessName: 'Ferretería Sol', taxId: 'B-12345674', contactPerson: 'Ana', phone: '600 11 22 33', email: 'tienda@sol.example', sector: '', promo: '', promoCode: '', autoRenew: false, address: 'Calle Mayor 12, 28013 Madrid', terms: sponsorTerms },
      { session: null, ip: freshIp() }
    );
    if (started.status !== 'REDIRECT') throw new Error(started.status);
    const order = new URL(started.url, 'http://localhost').searchParams.get('pedido')!;
    expect(await db.sponsor.findFirstOrThrow({ where: { contribution: { paycometOrder: order } }, select: { categoryLevel: true, amplifiesId: true } })).toEqual({ categoryLevel: 'ORO', amplifiesId: first.sponsor.id });
    // Su año se devuelve antes de que llegue el pago.
    await db.sponsor.update({ where: { id: first.sponsor.id }, data: { status: 'REFUNDED' } });
    const charge = await db.contribution.findUniqueOrThrow({ where: { paycometOrder: order } });
    expect(await deliver('PAYMENT', order, charge.totalChargedCents)).toMatchObject({ outcome: 'PROCESSED' });
    expect(await db.sponsor.findUniqueOrThrow({ where: { id: charge.sponsorId! }, select: { status: true, amplifiesId: true, categoryLevel: true, tierRank: true, tierLabel: true } })).toEqual({
      status: 'PENDING',
      amplifiesId: null,
      categoryLevel: 'PLATA',
      tierRank: 2,
      tierLabel: expect.stringContaining('Patrocinio íntegro')
    });
    expect(await db.invoice.findFirstOrThrow({ where: { sponsorId: charge.sponsorId! } })).toMatchObject({ concept: expect.stringContaining('Comercio amigo PLATA') });
  });

  it('si la entidad cambió de modo mientras se rellenaba el formulario, no se cobra con el importe nuevo sin verlo (seguridad, H7)', async () => {
    const context = await team();
    await toAdvertising(context);
    const result = await startSponsorship(
      { db, provider: mock, keyring: TEST_KEYRING, hmacSecret: TEST_HMAC_SECRET },
      { orgSlug: context.org.slug, initiativeId: context.init.id, locale: 'es', method: 'CARD', tierCents: 25_000, matchingPool: false, businessName: 'Ferretería Sol', taxId: 'B-12345674', contactPerson: 'Ana', phone: '600 11 22 33', email: 'tienda@sol.example', sector: '', promo: '', promoCode: '', autoRenew: false, address: 'Calle Mayor 12, 28013 Madrid', terms: sponsorTerms, expectedMode: 'DONATION' },
      { session: null, ip: freshIp() }
    );
    expect(result).toEqual({ status: 'CHANGED' });
    expect(await db.sponsor.count({ where: { organizationId: context.org.id } })).toBe(0);
  });

  it('una entidad suspendida no cambia el modo de sus comercios', async () => {
    const context = await team();
    const superadmin = await createUser(db, { isSuperadmin: true, twoFactorEnabled: true });
    await db.organizationSuspension.create({ data: { organizationId: context.org.id, reason: 'KYB_DOCUMENTS', facts: 'Falta el certificado de la cuenta de la entidad.', hidesPublic: false, createdById: superadmin.id } });
    await expect(toAdvertising(context)).rejects.toBeInstanceOf(TenantAccessError);
    expect(await db.organization.findUniqueOrThrow({ where: { id: context.org.id }, select: { sponsorMode: true } })).toEqual({ sponsorMode: 'DONATION' });
  });
});
