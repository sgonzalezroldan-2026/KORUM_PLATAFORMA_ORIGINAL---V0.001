import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getAccountBalance, getTrialBalance } from '@/core/finance/ledger.service';
import { entitySponsorshipBlock } from '@/core/onboarding/for-profit-school';
import { completeSignature } from '@/core/security/double-check.service';
import { signRenewalToken } from '@/core/sponsors/sponsor-renewal-token';
import type { LegalForm, MemberRole } from '@/generated/prisma/enums';
import type { KorumPrismaClient } from '@/lib/prisma';
import { getEntitySponsorshipContext, getSponsorshipDocuments, isEntitySponsorshipOrder, loadEntitySponsorshipResult } from '@/repositories/sponsorship.repository';
import type { SessionActor } from '@/repositories/tenant-guard';
import { loadRenewalOffer, startSponsorRenewal } from '@/services/checkout/sponsor-renewal.service';
import { startSponsorship } from '@/services/checkout/sponsorship.service';
import { MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { loadBiSnapshot } from '@/services/admin/bi-snapshot';
import { resolveChargebackCase } from '@/services/admin/chargeback-cases.service';
import { adjustEntityDebt } from '@/services/admin/entity-debts-admin.service';
import { settleSignedFundPayout } from '@/services/payments/activity-fund-payout.service';
import { requestFundPayout } from '@/services/sponsors/activity-fund.service';
import { payoutCandidates } from '@/services/payments/payout-candidates';
import { handlePaymentWebhook } from '@/services/payments/paycomet-webhook.service';
import { sweepSponsorDeadlines } from '@/services/sponsors/sponsor-deadline-sweeps';
import { sweepSponsorMoney } from '@/services/sponsors/sponsor-sweeps';
import { approveSponsor, rejectSponsor } from '@/services/sponsors/sponsor-moderation.service';
import { submitExemptReview } from '@/services/panel/exempt-review.service';
import { changeSponsorMode, loadSponsorSettings } from '@/services/sponsors/sponsor-mode.service';
import { createInitiative, createOrganization, createTestClient, createUser, TEST_HMAC_SECRET, TEST_KEYRING, uniqueId, verifiedSuperadmin, openedPayload } from './test-database';
import { acceptedTermsFor, renewalChoiceFor } from './payment-terms';

/**
 * Sprint 5.22b · Colegios con ánimo de lucro contra PostgreSQL real (decisiones 42, 51 y 242 a 245; QA-FIS16).
 *
 * - Sus comercios solo patrocinan con publicidad y **sin campaña**: «Patrocinar el colegio» existe cuando ha declarado que factura con IVA y ya ha publicado
 *   un evento o una venta de vales, en el que el cobro se apoya sin sumarle dinero (decisión 244).
 * - El cobro espera en la bolsa del comercio la moderación de 14 días; admitido (también en silencio), el nivel y el IVA de la entidad pasan a su Fondo de
 *   actividades; no admitido, se devuelve el 100 %. La renovación va también al Fondo.
 * - No vuelve al modo donación, y una campaña suya ya publicada no recibe comercios (decisión 245).
 */

const QR_SECRET = 'secreto-de-integracion-de-los-pases-qr-0123456789';
const secrets = { accountCode: 'KORUMOCK', terminal: '1', password: 'contraseña-de-integración-colegios-con-ánimo-de-lucro' };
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

// Rango propio (172.95.x.x): el límite de intentos agrupa por subred /24 y la base se comparte con otras pruebas de checkout.
const freshIp = () => {
  ipSequence += 1;
  return `172.${95 + (Math.floor(ipSequence / 250) % 3)}.${ipSequence % 250}.7`;
};
const actorFor = (userId: string, memberships: Array<{ organizationId: string; role: MemberRole }>): Extract<SessionActor, { kind: 'user' }> => ({ kind: 'user', userId, isSuperadmin: false, memberships, secondFactor: true });

/** Un colegio con ánimo de lucro con sus dos personas firmantes; con `event`, ya ha publicado un evento con entradas (cerrado), en el que se apoya el cobro. */
async function school(options: { event?: boolean; legalForm?: LegalForm } = {}) {
  const org = await createOrganization(db, { legalForm: options.legalForm ?? 'SCHOOL_OWNER', vertical: 'SCHOOL', ley49: false, paycometSplitId: uniqueId('split'), kybStatus: 'VERIFIED', legalName: 'Colegio Privado de Proves, S.L.' });
  createdOrganizations.push(org.id);
  const event = options.event === false ? null : await createInitiative(db, org.id, { status: 'CLOSED', format: 'TICKETING', goalCents: 50_000, title: 'Festival de fin de curso' });
  const director = await createUser(db, { twoFactorEnabled: true });
  const cosigner = await createUser(db, { twoFactorEnabled: true });
  await db.organizationMember.createMany({ data: [{ organizationId: org.id, userId: director.id, role: 'DIRECTOR' }, { organizationId: org.id, userId: cosigner.id, role: 'COSIGNER', roleLabel: 'Dirección' }] });
  return { org, event, director: actorFor(director.id, [{ organizationId: org.id, role: 'DIRECTOR' }]), cosigner: actorFor(cosigner.id, [{ organizationId: org.id, role: 'COSIGNER' }]) };
}

const toAdvertising = (context: Awaited<ReturnType<typeof school>>) => changeSponsorMode(db, context.director, context.org.id, { mode: 'ADVERTISING', declaresVatInvoicing: true });

const deliver = (order: string, amountCents: number, kind: 'PAYMENT' | 'CHARGEBACK' = 'PAYMENT') => {
  const { rawBody, contentType } = mock.buildNotification({ kind, order, amountCents });
  return handlePaymentWebhook(db, mock, rawBody, contentType, new Date(), { qrSecret: QR_SECRET, invoicing, documentsSecret: TEST_HMAC_SECRET });
};

const begin = (orgSlug: string, initiativeId: number | null, extra: Record<string, unknown> = {}) =>
  startSponsorship(
    { db, provider: mock, keyring: TEST_KEYRING, hmacSecret: TEST_HMAC_SECRET },
    {
      orgSlug,
      initiativeId,
      locale: 'es',
      method: 'CARD',
      tierCents: 25_000,
      matchingPool: false,
      businessName: 'Papelería Lápiz',
      taxId: 'B-12345674',
      contactPerson: 'Marta Pons',
      phone: '600 44 55 66',
      email: 'hola@lapiz.example',
      sector: 'Papelería',
      promo: '10 % en material escolar',
      promoCode: 'lapiz10',
      autoRenew: true,
      address: 'Carrer Major 3, 08001 Barcelona',
      terms: sponsorTerms,
      ...extra
    },
    { session: null, ip: freshIp() }
  );

/** Un comercio que patrocina al colegio sin campaña y paga. Devuelve el comercio y su cobro ya confirmados. */
async function sponsorSchool(orgSlug: string) {
  const started = await begin(orgSlug, null);
  if (started.status !== 'REDIRECT') throw new Error(`El patrocinio no arrancó: ${started.status}`);
  const order = new URL(started.url, 'http://localhost').searchParams.get('pedido')!;
  const charge = await db.contribution.findUniqueOrThrow({ where: { paycometOrder: order } });
  expect(await deliver(order, charge.totalChargedCents)).toMatchObject({ status: 200, outcome: 'PROCESSED' });
  return { order, contribution: await db.contribution.findUniqueOrThrow({ where: { paycometOrder: order } }), sponsor: await db.sponsor.findUniqueOrThrow({ where: { id: charge.sponsorId! } }) };
}

const fund = async (organizationId: string) => (await getAccountBalance(db, 'ORG_ACTIVITY_FUND', { organizationId })).balanceCents;
const pool = async (organizationId: string, sponsorId: number) => (await getAccountBalance(db, 'SPONSOR_CREDIT_POOL', { organizationId, sponsorId })).balanceCents;
const entityVat = async (organizationId: string, sponsorId: number) => (await getAccountBalance(db, 'SPONSOR_ENTITY_VAT', { organizationId, sponsorId })).balanceCents;

describe('QA-FIS16 · «Patrocinar el colegio» (decisiones 243 y 244)', () => {
  it('no existe sin la declaración de publicidad, sin un evento publicado ni para una entidad sin ánimo de lucro', async () => {
    const declared = await school();
    expect(await begin(declared.org.slug, null)).toEqual({ status: 'CLOSED' });
    expect(await loadSponsorSettings(db, declared.director, declared.org.id)).toMatchObject({ forProfitSchool: true, hasSponsorAnchor: true, mode: 'DONATION' });

    const noEvent = await school({ event: false });
    await toAdvertising(noEvent);
    expect(await begin(noEvent.org.slug, null)).toEqual({ status: 'CLOSED' });
    expect(await loadSponsorSettings(db, noEvent.director, noEvent.org.id)).toMatchObject({ forProfitSchool: true, hasSponsorAnchor: false, mode: 'ADVERTISING' });

    // Un borrador de evento descartado (CANCELLED sin haberse publicado) no es un evento publicado: el botón sigue sin aparecer.
    await createInitiative(db, noEvent.org.id, { status: 'CANCELLED', format: 'TICKETING', goalCents: 50_000, title: 'Borrador descartado' });
    expect((await getEntitySponsorshipContext(db, noEvent.org.slug)).anchorId).toBeNull();
    expect(await begin(noEvent.org.slug, null)).toEqual({ status: 'CLOSED' });

    const ampa = await school({ legalForm: 'PARENTS_ASSOCIATION' });
    await toAdvertising(ampa);
    expect(await begin(ampa.org.slug, null)).toEqual({ status: 'CLOSED' });

    await toAdvertising(declared);
    const ready = await getEntitySponsorshipContext(db, declared.org.slug);
    expect(ready.anchorId).toBe(declared.event!.id);
    expect(entitySponsorshipBlock({ legalForm: ready.organization.legalForm, sponsorMode: ready.organization.sponsorMode, anchorId: ready.anchorId, tiersCount: ready.organization.sponsorTiersCents.length })).toBeNull();
  });

  it('el cobro se apoya en el evento sin sumarle nada, espera la moderación y, admitido, el nivel y el IVA pasan al Fondo de actividades', async () => {
    const context = await school();
    await toAdvertising(context);
    const { sponsor, contribution, order } = await sponsorSchool(context.org.slug);

    // 250 € de nivel, el IVA del colegio (52,50 €), la gestión (37,50 €) y su IVA (7,88 €).
    expect(contribution).toMatchObject({ status: 'COMPLETED', initiativeId: context.event!.id, amountCents: 25_000, totalChargedCents: 25_000 + 5_250 + 3_750 + 788 });
    expect(sponsor).toMatchObject({ initiativeId: null, mode: 'ADVERTISING', status: 'PENDING', reassignedCents: 25_000, isMatchingPool: false });
    expect(sponsor.decisionDeadlineAt).not.toBeNull();
    expect(await pool(context.org.id, sponsor.id)).toBe(25_000);
    expect(await entityVat(context.org.id, sponsor.id)).toBe(5_250);
    expect(await db.initiative.findUniqueOrThrow({ where: { id: context.event!.id }, select: { raisedCents: true } })).toEqual({ raisedCents: 0 });
    expect(await isEntitySponsorshipOrder(db, order)).toBe(true);
    expect(await loadEntitySponsorshipResult(db, context.org.slug, order)).toMatchObject({ status: 'COMPLETED', sponsor: { status: 'PENDING' } });
    // Al comercio no se le dice que su campaña ya había cerrado: no tenía campaña.
    expect(await db.outboxMessage.count({ where: { templateKey: 'sponsor.received', toAddress: 'hola@lapiz.example', organizationId: context.org.id } })).toBe(1);
    expect(await db.outboxMessage.count({ where: { templateKey: 'sponsor.lateReceived', organizationId: context.org.id } })).toBe(0);

    await approveSponsor(db, context.director, context.org.id, { sponsorId: sponsor.id }, { hmacSecret: TEST_HMAC_SECRET });
    expect(await pool(context.org.id, sponsor.id)).toBe(0);
    expect(await entityVat(context.org.id, sponsor.id)).toBe(0);
    expect(await fund(context.org.id)).toBe(25_000 + 5_250);
    expect(await db.initiative.findUniqueOrThrow({ where: { id: context.event!.id }, select: { raisedCents: true } })).toEqual({ raisedCents: 0 });
    const welcome = await db.outboxMessage.findFirstOrThrow({ where: { templateKey: 'sponsor.welcome', organizationId: context.org.id } });
    expect(welcome.payloadJson).toMatchObject({ fund: true });
    const received = await db.outboxMessage.findMany({ where: { templateKey: 'activityFund.received', organizationId: context.org.id } });
    expect(received.some((message) => (message.payloadJson as { direct?: boolean }).direct === true)).toBe(true);
    // El dinero va directo al Fondo, no «porque no había ninguna campaña»: al comercio no se le envía ese aviso.
    expect(await db.outboxMessage.count({ where: { templateKey: 'sponsor.toEntityFund', organizationId: context.org.id } })).toBe(0);
    // Su justificante dice que el destino es el Fondo de actividades, no el evento del cobro.
    expect((await getSponsorshipDocuments(db, context.org.slug, order))?.sponsor?.initiativeId).toBeNull();
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it('admitido en silencio a los 14 días, también al Fondo; no admitido, se le devuelve el 100 %', async () => {
    const context = await school();
    await toAdvertising(context);
    const tacit = await sponsorSchool(context.org.slug);
    const rejected = await sponsorSchool(context.org.slug);

    await rejectSponsor(db, context.director, context.org.id, { sponsorId: rejected.sponsor.id, reason: 'No encaja con nuestro centro.' }, { hmacSecret: TEST_HMAC_SECRET, invoicing });
    expect(await db.contribution.findUniqueOrThrow({ where: { id: rejected.contribution.id }, select: { status: true } })).toEqual({ status: 'REFUND_PENDING' });
    expect(await pool(context.org.id, rejected.sponsor.id)).toBe(0);
    expect(await entityVat(context.org.id, rejected.sponsor.id)).toBe(0);

    await sweepSponsorDeadlines(db, new Date(Date.now() + 15 * DAY), 50, TEST_HMAC_SECRET, invoicing);
    expect(await db.sponsor.findUniqueOrThrow({ where: { id: tacit.sponsor.id }, select: { admittedTacitly: true } })).toEqual({ admittedTacitly: true });
    expect(await pool(context.org.id, tacit.sponsor.id)).toBe(0);
    expect(await fund(context.org.id)).toBe(25_000 + 5_250);

    // El BI: la gestión, la pasarela y la devolución de estos comercios son del colegio, no del evento cerrado en el que se apoyó el cobro (auditoría financiera
    // del 5.22b): su fila no los cuenta ni enciende el 🚨, y lo real de la entidad sí cuenta la gestión del comercio admitido (37,50 € sin IVA).
    const snapshot = await loadBiSnapshot(db, { organizationId: context.org.id });
    const row = snapshot.initiatives.find((candidate) => candidate.id === context.event!.id);
    expect(row === undefined || (row.sourcesCents.sponsorFeeCents === 0 && row.gatewayLossCents === 0 && row.sunkCostsCents === 0 && !row.isNegativeReturnAlert)).toBe(true);
    expect(snapshot.real.sourcesCents.sponsorFeeCents).toBe(3_750);
  });

  it('con un evento aún a la venta y una campaña de antes, el cobro no entra en la liquidación del evento ni en la campaña; la ampliación del mismo comercio, también al Fondo', async () => {
    const context = await school({ event: false });
    const legacy = await createInitiative(db, context.org.id, { status: 'FUNDRAISING', format: 'BUDGET', goalCents: 500_000, title: 'Pizarras digitales', closesAt: new Date(Date.now() + 40 * DAY) });
    const event = await createInitiative(db, context.org.id, { status: 'FUNDRAISING', format: 'TICKETING', goalCents: 50_000, title: 'Festival de primavera', closesAt: new Date(Date.now() + 20 * DAY) });
    await toAdvertising(context);
    const first = await sponsorSchool(context.org.slug);
    expect(first.contribution.initiativeId).toBe(event.id);
    await approveSponsor(db, context.director, context.org.id, { sponsorId: first.sponsor.id }, { hmacSecret: TEST_HMAC_SECRET });
    // Directo al Fondo: la regla de la entidad no lo coloca en la campaña de antes (decisión 244), y el evento en el que se apoya no lo reparte.
    expect(await fund(context.org.id)).toBe(25_000 + 5_250);
    expect(await db.sponsorAllocation.count({ where: { sponsorId: first.sponsor.id } })).toBe(0);
    expect(await db.initiative.findUniqueOrThrow({ where: { id: legacy.id }, select: { raisedCents: true } })).toEqual({ raisedCents: 0 });
    expect(await db.initiative.findUniqueOrThrow({ where: { id: event.id }, select: { raisedCents: true } })).toEqual({ raisedCents: 0 });
    expect((await payoutCandidates(db, event.id, -1)).filter((candidate) => candidate.contributionId === first.contribution.id && candidate.totalChargedCents > 0)).toEqual([]);

    // El mismo comercio (mismo NIF) vuelve a pagar dentro de su año: una ampliación, admitida al cobrarse y también al Fondo.
    const second = await sponsorSchool(context.org.slug);
    expect(second.sponsor).toMatchObject({ amplifiesId: first.sponsor.id, initiativeId: null, status: 'APPROVED' });
    expect(await pool(context.org.id, second.sponsor.id)).toBe(0);
    expect(await entityVat(context.org.id, second.sponsor.id)).toBe(0);
    expect(await fund(context.org.id)).toBe(2 * (25_000 + 5_250));
    expect((await payoutCandidates(db, event.id, -1)).filter((candidate) => candidate.totalChargedCents > 0)).toEqual([]);
    const snapshot = await loadBiSnapshot(db, { organizationId: context.org.id });
    expect(snapshot.initiatives.find((candidate) => candidate.id === event.id)).toMatchObject({ sourcesCents: { sponsorFeeCents: 0 }, gatewayLossCents: 0, isNegativeReturnAlert: false });
    expect(snapshot.real.sourcesCents.sponsorFeeCents).toBe(2 * 3_750);
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it('un contracargo antes de admitirlo sale de la bolsa del comercio; ya admitido, del Fondo de actividades', async () => {
    const context = await school();
    await toAdvertising(context);
    const pending = await sponsorSchool(context.org.slug);
    expect(await deliver(pending.order, pending.contribution.totalChargedCents, 'CHARGEBACK')).toMatchObject({ status: 200 });
    expect(await db.contribution.findUniqueOrThrow({ where: { id: pending.contribution.id }, select: { status: true } })).toEqual({ status: 'CHARGEBACK' });
    expect(await pool(context.org.id, pending.sponsor.id)).toBe(0);
    expect(await entityVat(context.org.id, pending.sponsor.id)).toBe(0);

    const admitted = await sponsorSchool(context.org.slug);
    await approveSponsor(db, context.director, context.org.id, { sponsorId: admitted.sponsor.id }, { hmacSecret: TEST_HMAC_SECRET });
    expect(await fund(context.org.id)).toBe(25_000 + 5_250);
    expect(await deliver(admitted.order, admitted.contribution.totalChargedCents, 'CHARGEBACK')).toMatchObject({ status: 200 });
    expect(await fund(context.org.id)).toBe(0);
    // Nada estaba liquidado: ninguno de los dos contracargos es una pérdida de KORUM.
    const losses = await db.escrowLedgerEntry.count({ where: { account: 'CHARGEBACK_LOSSES', journal: { contributionId: { in: [pending.contribution.id, admitted.contribution.id] } } } });
    expect(losses).toBe(0);
    expect(await db.initiative.findUniqueOrThrow({ where: { id: context.event!.id }, select: { raisedCents: true } })).toEqual({ raisedCents: 0 });
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it('tras liquidar el Fondo, el contracargo que se reclama al colegio y que KORUM deja de reclamar no cuenta en la fila del evento del cobro (BI)', async () => {
    const context = await school();
    await toAdvertising(context);
    const admitted = await sponsorSchool(context.org.slug);
    await approveSponsor(db, context.director, context.org.id, { sponsorId: admitted.sponsor.id }, { hmacSecret: TEST_HMAC_SECRET });
    const at = new Date();
    const requested = await requestFundPayout(db, TEST_HMAC_SECRET, context.director, context.org.id, { purpose: 'Material para las colonias de primavera y la fiesta de fin de curso' }, at);
    for (const signer of [context.director, context.cosigner]) {
      const link = openedPayload(await db.outboxMessage.findFirstOrThrow({ where: { templateKey: 'doubleCheck.pending', userId: signer.userId }, orderBy: { id: 'desc' } })) as { token: string; otp: string };
      expect(await completeSignature(db, TEST_HMAC_SECRET, signer, link, at)).toMatchObject({ status: 'SIGNED' });
    }
    expect(await settleSignedFundPayout(db, async () => mock, requested.payoutId, TEST_HMAC_SECRET, at)).toEqual({ status: 'EXECUTED' });

    // El dinero ya salió hacia el colegio: el contracargo queda en revisión y el Super-Admin lo reclama al colegio.
    expect(await deliver(admitted.order, admitted.contribution.totalChargedCents, 'CHARGEBACK')).toMatchObject({ status: 200 });
    const opened = await db.chargebackCase.findUniqueOrThrow({ where: { contributionId: admitted.contribution.id } });
    const resolve = await verifiedSuperadmin(db, new Date(), 'chargeback.resolve');
    await resolveChargebackCase(db, resolve.actor, opened.id, { outcome: 'CLAIMED_FROM_ENTITY', reason: 'DISPUTE_LOST', explanation: 'El banco dio la razón a quien pagó y la disputa se perdió.' }, new Date());
    const debt = await db.entityDebt.findFirstOrThrow({ where: { chargebackCaseId: opened.id } });
    expect(debt.outstandingCents).toBeGreaterThan(0);
    // KORUM deja de reclamarla porque no se paga: su pérdida va a `CHARGEBACK_LOSSES` en un asiento con la iniciativa del caso (el evento del cobro).
    const writeOff = await verifiedSuperadmin(db, new Date(), 'debt.adjust');
    await adjustEntityDebt(db, writeOff.actor, debt.id, { action: 'REDUCE', reason: 'UNPAID_WRITE_OFF', amountCents: debt.outstandingCents, expectedOutstandingCents: debt.outstandingCents, explanation: 'El colegio no paga y se deja de reclamar tras varios avisos.' }, new Date());
    const adjustment = await db.ledgerJournal.findFirstOrThrow({ where: { kind: 'ENTITY_DEBT_ADJUSTMENT', debtMovements: { some: { debtId: debt.id } } }, select: { initiativeId: true } });
    expect(adjustment.initiativeId).toBe(context.event!.id);

    // La fila del evento no carga ni el contracargo ni lo que se deja de reclamar: el patrocinio era del colegio (decisión 244).
    const snapshot = await loadBiSnapshot(db, { organizationId: context.org.id });
    expect(snapshot.initiatives.find((candidate) => candidate.id === context.event!.id)).toMatchObject({ sourcesCents: { sponsorFeeCents: 0 }, gatewayLossCents: 0, sunkCostsCents: 0, isNegativeReturnAlert: false });
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it('la renovación también va al Fondo de actividades', async () => {
    const context = await school();
    await toAdvertising(context);
    const { sponsor } = await sponsorSchool(context.org.slug);
    await approveSponsor(db, context.director, context.org.id, { sponsorId: sponsor.id }, { hmacSecret: TEST_HMAC_SECRET });
    // Su año vence en 10 días: la renovación ya está abierta.
    const expiresAt = new Date(Date.now() + 10 * DAY);
    await db.sponsor.update({ where: { id: sponsor.id }, data: { expiresAt } });
    const token = signRenewalToken(TEST_HMAC_SECRET, sponsor.id, expiresAt);
    expect(await loadRenewalOffer(db, TEST_HMAC_SECRET, context.org.slug, token, TEST_KEYRING)).toMatchObject({ status: 'OK', rule: 'FUND' });

    const start = await startSponsorRenewal({ db, provider: mock, keyring: TEST_KEYRING, hmacSecret: TEST_HMAC_SECRET }, { orgSlug: context.org.slug, token, method: 'CARD', locale: 'es', terms: sponsorTerms, ...(await renewalChoiceFor(db, sponsor.id)) }, { session: null, ip: freshIp() });
    if (start.status !== 'REDIRECT') throw new Error(start.status);
    const order = new URL(start.url, 'http://localhost').searchParams.get('pedido')!;
    const charge = await db.contribution.findUniqueOrThrow({ where: { paycometOrder: order } });
    expect(charge.initiativeId).toBe(context.event!.id);
    expect(await deliver(order, charge.totalChargedCents)).toMatchObject({ outcome: 'PROCESSED' });
    const renewal = await db.sponsor.findUniqueOrThrow({ where: { id: charge.sponsorId! } });
    expect(renewal).toMatchObject({ renewedFromId: sponsor.id, initiativeId: null });
    expect(await fund(context.org.id)).toBe(2 * (25_000 + 5_250));
    expect(await pool(context.org.id, renewal.id)).toBe(0);
    const renewed = await db.outboxMessage.findFirstOrThrow({ where: { templateKey: 'sponsor.renewed', organizationId: context.org.id } });
    expect(renewed.payloadJson).toMatchObject({ fund: true });
  });
});

describe('QA-FIS16 · el comercio de una campaña de antes (decisión 245)', () => {
  it('si la campaña no se consigue, su dinero pasa al Fondo de actividades y se le avisa de que el colegio ya no recibe patrocinios en campañas', async () => {
    // Una entidad que recibió a un comercio en una campaña y después figura como colegio con ánimo de lucro (lo que ya tenía sigue, decisión 245).
    const context = await school({ legalForm: 'PARENTS_ASSOCIATION', event: false });
    const legacy = await createInitiative(db, context.org.id, { status: 'FUNDRAISING', format: 'BUDGET', goalCents: 500_000, title: 'Toldos del patio', closesAt: new Date(Date.now() + 40 * DAY) });
    const started = await begin(context.org.slug, legacy.id);
    if (started.status !== 'REDIRECT') throw new Error(`El patrocinio no arrancó: ${started.status}`);
    const order = new URL(started.url, 'http://localhost').searchParams.get('pedido')!;
    const charge = await db.contribution.findUniqueOrThrow({ where: { paycometOrder: order } });
    expect(await deliver(order, charge.totalChargedCents)).toMatchObject({ status: 200, outcome: 'PROCESSED' });
    expect(await db.sponsor.findUniqueOrThrow({ where: { id: charge.sponsorId! }, select: { status: true, initiativeId: true } })).toEqual({ status: 'APPROVED', initiativeId: legacy.id });

    // Con la regla `MANUAL`, la campaña que no se consigue deja su dinero en la bolsa del comercio, a la espera de que la entidad elija.
    await db.organization.update({ where: { id: context.org.id }, data: { sponsorRenewalRule: 'MANUAL' } });
    await db.initiative.update({ where: { id: legacy.id }, data: { status: 'REFUNDING' } });
    // El barrido es común a todas las pruebas que corren a la vez: se mira el estado de este comercio, no los recuentos.
    await sweepSponsorMoney(db, new Date(), 50);
    expect(await db.sponsor.findUniqueOrThrow({ where: { id: charge.sponsorId! }, select: { status: true } })).toEqual({ status: 'CREDIT_POOL' });
    expect(await pool(context.org.id, charge.sponsorId!)).toBe(25_000);

    // Ya colegio con ánimo de lucro, no elige campañas para sus comercios: aunque siga con `MANUAL`, lo que espera pasa a su Fondo.
    await db.organization.update({ where: { id: context.org.id }, data: { legalForm: 'SCHOOL_OWNER' } });
    await sweepSponsorMoney(db, new Date(), 50);
    expect(await pool(context.org.id, charge.sponsorId!)).toBe(0);
    expect(await fund(context.org.id)).toBe(25_000);
    const received = await db.outboxMessage.findMany({ where: { templateKey: 'activityFund.received', organizationId: context.org.id } });
    // Uno a cada persona firmante, que dice que el dinero era de una campaña y el colegio ya no recibe patrocinios en campañas.
    expect(received.map((message) => message.payloadJson)).toEqual([expect.objectContaining({ amountCents: 25_000, forProfit: true }), expect.objectContaining({ amountCents: 25_000, forProfit: true })]);
    const notices = await db.outboxMessage.findMany({ where: { templateKey: 'sponsor.toEntityFund', organizationId: context.org.id } });
    expect(notices).toHaveLength(1);
    expect(notices[0]!.payloadJson).toMatchObject({ amountCents: 25_000, forProfit: true });
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });
});

describe('QA-FIS16 · lo que no puede hacer (decisiones 243 y 245)', () => {
  it('no vuelve al modo donación', async () => {
    const context = await school();
    await toAdvertising(context);
    await expect(changeSponsorMode(db, context.director, context.org.id, { mode: 'DONATION', declaresVatInvoicing: false })).rejects.toMatchObject({ reason: 'FOR_PROFIT_SCHOOL' });
  });

  it('una campaña suya ya publicada sigue, pero ya no recibe comercios', async () => {
    const context = await school();
    await toAdvertising(context);
    const campaign = await createInitiative(db, context.org.id, { status: 'FUNDRAISING', format: 'BUDGET', goalCents: 500_000, title: 'Pizarras digitales' });
    expect(await begin(context.org.slug, campaign.id)).toEqual({ status: 'CLOSED' });
  });

  it('no envía una campaña a la revisión al 0 %: el borrador sigue como estaba', async () => {
    const context = await school();
    const draft = await createInitiative(db, context.org.id, { status: 'BUDGETING', format: 'BUDGET', goalCents: 100_000, title: 'Excursión de fin de curso', closesAt: new Date(Date.now() + 30 * DAY) });
    await expect(submitExemptReview(db, context.director, context.org.id, draft.id, new Date(), { fingerprint: 'sin-cambios', goalCents: 100_000, terms: {} as never })).rejects.toMatchObject({ reason: 'NOT_PUBLISHABLE' });
    expect(await db.initiative.findUniqueOrThrow({ where: { id: draft.id } })).toMatchObject({ status: 'BUDGETING', exemptReviewDeadlineAt: null });
  });
});
