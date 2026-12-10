import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getAccountBalance } from '@/core/finance/ledger.service';
import { reserveInitiativeQuotas } from '@/core/finance/quota-reservation';
import { splitVatIncluded, vatOnTopOf } from '@/core/finance/vat';
import { checkEntityCharges } from '@/core/jobs/handlers/entity-charge-checks';
import { campaignExpiryHandler } from '@/core/jobs/handlers/campaign-expiry';
import { massRefundHandler } from '@/core/jobs/handlers/mass-refund';
import { splitWindowGuardHandler } from '@/core/jobs/handlers/split-window-guard';
import type { JobDeps } from '@/core/jobs/job-types';
import { computeSignatureHash, payoutDigestFor } from '@/core/security/signature-hash';
import { madridIsoDate } from '@/core/studio/studio-draft';
import { signEventRefundToken } from '@/core/ticketing/event-schedule-rules';
import { openGateSession, setGatePin } from '@/core/ticketing/gate-session.service';
import { buildPassQrPayload, signPassView } from '@/core/ticketing/qr-signature';
import { reserveTickets } from '@/core/ticketing/ticket-reservation.service';
import { redeemVouchers } from '@/core/ticketing/voucher-redemption.service';
import { reserveVouchers } from '@/core/ticketing/voucher-reservation.service';
import { inTransaction } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { loadCampaignPayoutRows } from '@/repositories/campaign-payout.repository';
import { loadRefundCosts } from '@/services/admin/refund-cost-facts';
import { loadBiSnapshot } from '@/services/admin/bi-snapshot';
import type { SessionActor } from '@/repositories/tenant-guard';
import { payoutFiguresWithCharge } from '@/services/payments/entity-charge';
import { MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { executePartialRefund } from '@/services/payments/partial-refunds';
import { executePendingRefund } from '@/services/payments/payment-reversals';
import { handlePaymentWebhook } from '@/services/payments/paycomet-webhook.service';
import { approvePayout } from '@/services/payments/split-transfer.service';
import { closeTakenWhole } from '@/services/payouts/charge-settlement';
import { loadDossier } from '@/services/dossier/dossier.service';
import { loadCampaignPayouts } from '@/services/panel/campaign-payouts-data';
import { claimEventRefund } from '@/services/ticketing/event-refund-link.service';
import { cancelEvent, cancelEventInTx, rescheduleEvent } from '@/services/ticketing/event-schedule.service';
import { claimVoucherRefund } from '@/services/ticketing/voucher-refund.service';
import { changeVoucherDates } from '@/services/ticketing/voucher-sale.service';
import { cifSequence, ensureCompanyAddress, QR_SECRET, restoreSettings, setIssuer, snapshotSettings, stubInvoicingEnv, type SettingsSnapshot } from './invoice-support';
import { createInitiative, createOrganization, createTestClient, createUser, TEST_HMAC_SECRET, testJobDeps, uniqueId } from './test-database';

/**
 * QA-PAY19 · Sprint 5.20b2 contra PostgreSQL real (decisiones 63, 69, 70, 179, 180 y 184 a 186): la entidad paga a KORUM las devoluciones que provoca.
 *
 * - Cambio de fecha: quien pide su dinero lo recupera entero; la entidad paga la gestión devuelta, la pasarela y el coste de devolver, descontados de su
 *   liquidación, con su asiento y su factura completa al céntimo.
 * - Cancelación: todo se devuelve y el cargo entero queda como deuda de la entidad, con su factura, a la vista en Liquidaciones.
 * - KORUM cancela por una suspensión: no hay cargo (solo pagan las devoluciones que la entidad provocó antes).
 * - El cargo se lleva toda la venta: la plataforma la cierra sola, sin firmas, y lo que no cubre queda como deuda (decisión 184); la base no deja cerrarla así
 *   con dinero para la entidad o sin su cargo.
 * - Lo no gastado de unos vales al acortar la validez: el fijo de PAYCOMET entero y su porcentaje en proporción (decisión 185).
 * - La conciliación diaria cuadra lo que dice el libro mayor con la deuda de los cargos.
 */

const secrets = { accountCode: 'KORUMOCK', terminal: '1', password: 'contraseña-de-integración-cargo-a-la-entidad' };
const SIGNATURE_SECRET = 'secreto-de-integracion-de-las-firmas-cargo-entidad-01';
const PIN_SECRET = 'secreto-de-integracion-del-puesto-cargo-entidad-0123';
const SECRET = TEST_HMAC_SECRET;
const DAY = 86_400_000;
const REFUND_FEE = 30;
const ADDRESS = { fiscalAddress: 'Carrer del Mar, 7', postalCode: '08003', city: 'Barcelona' };
const nextCif = cifSequence(5_600_000);
let db: KorumPrismaClient;
let mock: MockPaycometProvider;
let jobDeps: JobDeps;
let snapshot: SettingsSnapshot;
let previousRefundFee = 0;
const created: string[] = [];

beforeAll(async () => {
  stubInvoicingEnv();
  db = createTestClient();
  mock = new MockPaycometProvider({ secrets });
  jobDeps = { ...testJobDeps(), paymentProvider: async () => mock, invoicingProvider: () => { throw new Error('sin facturación'); }, refundOriginalIp: async () => '10.0.0.1' };
  const config = await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
  previousRefundFee = config.refundFeeCents;
  await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { refundFeeCents: REFUND_FEE } });
  snapshot = await snapshotSettings(db);
  await ensureCompanyAddress(db);
  await setIssuer(db, true);
});

afterAll(async () => {
  await db.outboxMessage.deleteMany({ where: { organizationId: { in: created }, status: 'PENDING' } });
  await db.opsAlert.updateMany({ where: { organizationId: { in: created }, status: 'OPEN' }, data: { status: 'RESOLVED', resolvedAt: new Date() } });
  // Ninguna venta de aquí debe quedar «por entregar» ni «por cerrar» para las tareas diarias de otras pruebas.
  await db.initiative.updateMany({ where: { organizationId: { in: created }, status: { in: ['GOAL_REACHED', 'FUNDRAISING'] } }, data: { status: 'CANCELLED' } });
  await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { refundFeeCents: previousRefundFee } });
  await restoreSettings(db, snapshot);
  vi.unstubAllEnvs();
  await db.$disconnect();
});

const ctx = (now: Date) => ({ db, now, batchSize: 50, deps: jobDeps });
const actorFor = (userId: string, organizationId: string, role: 'DIRECTOR' | 'COSIGNER'): Extract<SessionActor, { kind: 'user' }> => ({ kind: 'user', userId, isSuperadmin: false, memberships: [{ organizationId, role }], secondFactor: true });
const dayIn = (days: number) => madridIsoDate(new Date(Date.now() + days * DAY));

/** Entidad verificada, con CIF y domicilio fiscal, sus dos firmantes y unos Gastos de gestión digital de 0,30 € + 5 % por entrada (0,55 € en una de 5 €). */
async function team() {
  const organization = await createOrganization(db, {
    customRules: true,
    paycometSplitId: uniqueId('split'),
    kybStatus: 'VERIFIED',
    maintAnnualCapCents: 100_000,
    ticketFeeFixedCents: 30,
    ticketFeeBps: 500,
    voucherFeeFixedCents: 45,
    voucherFeeBps: 200,
    cif: nextCif(),
    ...ADDRESS
  });
  created.push(organization.id);
  const director = await createUser(db, { twoFactorEnabled: true });
  const cosigner = await createUser(db, { twoFactorEnabled: true });
  await db.organizationMember.createMany({ data: [{ organizationId: organization.id, userId: director.id, role: 'DIRECTOR' }, { organizationId: organization.id, userId: cosigner.id, role: 'COSIGNER' }] });
  return { organization, director: actorFor(director.id, organization.id, 'DIRECTOR') };
}

async function eventWithTeam(overrides: { ticketPriceCents?: number; ticketMax?: number } = {}) {
  const { organization, director } = await team();
  const ticketPriceCents = overrides.ticketPriceCents ?? 500;
  const ticketMax = overrides.ticketMax ?? 20;
  const initiative = await createInitiative(db, organization.id, {
    status: 'FUNDRAISING',
    format: 'TICKETING',
    category: 'Taquilla',
    title: 'Festival de fin de curso',
    ticketSubtype: 'EVENT',
    ticketPriceCents,
    ticketMax,
    ticketFeeMode: 'ADD',
    goalCents: ticketPriceCents * ticketMax,
    maintFeeCents: 0
  });
  await reserveInitiativeQuotas(db, initiative.id);
  return { organization, initiative, director };
}

const deliver = (order: string, amountCents: number) => {
  const { rawBody, contentType } = mock.buildNotification({ kind: 'PAYMENT', order, amountCents });
  return handlePaymentWebhook(db, mock, rawBody, contentType, new Date(), { qrSecret: QR_SECRET });
};

async function buyTickets(initiativeId: number, quantity: number) {
  const reservation = await reserveTickets(db, { initiativeId, quantity, buyer: { guestEmail: `${uniqueId('familia')}@pruebas.example` }, paymentMethod: 'BIZUM' });
  expect(await deliver(reservation.paycometOrder, reservation.totalChargedCents)).toEqual({ status: 200, outcome: 'PROCESSED' });
  return reservation;
}

/** `MASS_REFUND` hasta que no queda nada por devolver de la iniciativa y ya no está devolviéndose (la base se comparte con las demás suites). */
async function runMassRefund(initiativeId: number, now = new Date()): Promise<void> {
  const pending = () =>
    db.contribution.count({ where: { initiativeId, type: 'TICKET', OR: [{ status: 'REFUND_PENDING' }, { status: 'COMPLETED', initiative: { status: { in: ['REFUNDING', 'CANCELLED'] } } }] } });
  for (let round = 0; round < 40; round += 1) {
    await massRefundHandler(ctx(now));
    if ((await pending()) === 0 && (await db.initiative.findUniqueOrThrow({ where: { id: initiativeId } })).status !== 'REFUNDING') {
      // Una pasada más: el cargo de una venta que se queda sin dinero nace cuando ya no queda ninguna devolución por hacer.
      await massRefundHandler(ctx(now));
      return;
    }
  }
  throw new Error(`MASS_REFUND no terminó con la iniciativa ${initiativeId} tras 40 lotes`);
}

/** Cambia la fecha del evento y quien compró en `buyers` pide su dinero con el enlace de su aviso. */
async function rescheduleAndClaim(organization: { id: string; slug: string }, initiativeId: number, director: SessionActor, buyers: Array<{ contributionId: number }>) {
  await rescheduleEvent(db, director, organization.id, { initiativeId, newDay: dayIn(12) });
  const reschedule = await db.eventReschedule.findFirstOrThrow({ where: { initiativeId }, orderBy: { id: 'desc' } });
  for (const buyer of buyers) {
    await claimEventRefund(db, SECRET, { orgSlug: organization.slug, token: signEventRefundToken(SECRET, reschedule.id, buyer.contributionId) }, { ip: '10.9.8.7' });
  }
  return reschedule;
}

/** Lleva el evento a su fecha (un minuto antes de ahora) con la tarea diaria. */
async function reachDate(initiativeId: number) {
  await db.initiative.update({ where: { id: initiativeId }, data: { closesAt: new Date(Date.now() - 60_000) } });
  await campaignExpiryHandler(ctx(new Date()));
  return db.initiative.findUniqueOrThrow({ where: { id: initiativeId } });
}

/** Liquidación firmada por las dos personas con las cifras de ahora, con el cargo descontado (lo que pide y firma el panel). */
async function signedPayout(organizationId: string, initiativeId: number) {
  const initiative = await db.initiative.findUniqueOrThrow({ where: { id: initiativeId } });
  const { charge, figures } = await payoutFiguresWithCharge(db, initiative, new Date());
  const payout = await db.escrowPayout.create({ data: { purposeConfirmedAt: new Date(), organizationId, initiativeId, destinationType: 'ORGANIZATION', beneficiaryName: 'Entidad', netPaidCents: figures.netPaidCents, korumFeeSettledCents: figures.korumFeeSettledCents } });
  const { paycometSplitId } = await db.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { paycometSplitId: true } });
  const digest = payoutDigestFor(SIGNATURE_SECRET, { ...payout, providerInvoiceFile: null }, paycometSplitId);
  const members = await db.organizationMember.findMany({ where: { organizationId, role: { in: ['DIRECTOR', 'COSIGNER'] } } });
  for (const membership of members) {
    const role = membership.role as 'DIRECTOR' | 'COSIGNER';
    const signedAt = new Date();
    const otpVerifiedAt = new Date();
    const signatureHash = computeSignatureHash(SIGNATURE_SECRET, { organizationId, targetType: 'ESCROW_PAYOUT', targetId: payout.id, targetDigest: digest, signerUserId: membership.userId, signerRole: role, membershipId: membership.id, signedAt, otpVerifiedAt });
    await db.doubleCheckSignature.create({ data: { organizationId, targetType: 'ESCROW_PAYOUT', payoutId: payout.id, signerUserId: membership.userId, signerRole: role, signatureHash, targetDigest: digest, membershipId: membership.id, signedAt, otpVerifiedAt } });
  }
  return { payout, figures, charge };
}

type Entry = { account: string; direction: string; amountCents: number };
const sumOf = (entries: readonly Entry[], account: string, direction: 'DEBIT' | 'CREDIT') => entries.filter((entry) => entry.account === account && entry.direction === direction).reduce((sum, entry) => sum + entry.amountCents, 0);

/**
 * Lo que debería pagar la entidad por unas devoluciones enteras, calculado aparte desde lo cobrado: la gestión (lo cobrado menos el precio de las entradas),
 * la pasarela de cada cobro con su IVA encima y el coste de devolver de cada una con el suyo.
 */
async function expectedFullRefundCharge(contributionIds: number[], ticketPriceCents: number) {
  const rows = await db.contribution.findMany({ where: { id: { in: contributionIds } }, select: { id: true, totalChargedCents: true, ticketPass: { select: { quantity: true } } } });
  const fee = rows.reduce((sum, row) => sum + row.totalChargedCents - ticketPriceCents * (row.ticketPass?.quantity ?? 0), 0);
  const gateways = await db.ledgerJournal.findMany({ where: { contributionId: { in: contributionIds }, kind: 'GATEWAY_FEE' }, include: { entries: true } });
  const gateway = gateways.reduce((sum, journal) => sum + sumOf(journal.entries, 'GATEWAY_FEES_EXPENSE', 'DEBIT'), 0);
  const refundCost = REFUND_FEE * contributionIds.length;
  return {
    refunds: contributionIds.length,
    digitalFeeCents: fee,
    digitalFeeVatCents: splitVatIncluded(fee).vatCents,
    gatewayCents: gateway,
    gatewayVatCents: vatOnTopOf(gateway),
    refundCostCents: refundCost,
    refundCostVatCents: vatOnTopOf(refundCost),
    totalCents: fee + gateway + vatOnTopOf(gateway) + refundCost + vatOnTopOf(refundCost)
  };
}

/** El asiento del cargo cuadra, la factura completa lleva las mismas bases y cuotas al céntimo y la conciliación no abre alerta para la entidad. */
async function expectChargeBooksAndInvoice(organizationId: string, initiativeId: number, chargeId: number, totalCents: number) {
  const journal = await db.ledgerJournal.findUniqueOrThrow({ where: { idempotencyKey: `entity-charge:${initiativeId}` }, include: { entries: true } });
  expect(journal.kind).toBe('ENTITY_REFUND_CHARGE');
  const debit = journal.entries.filter((entry) => entry.direction === 'DEBIT').reduce((sum, entry) => sum + entry.amountCents, 0);
  const credit = journal.entries.filter((entry) => entry.direction === 'CREDIT').reduce((sum, entry) => sum + entry.amountCents, 0);
  expect({ debit, credit }).toEqual({ debit: totalCents, credit: totalCents });
  expect(sumOf(journal.entries, 'ORG_CHARGES_RECEIVABLE', 'DEBIT')).toBe(totalCents);

  const invoice = await db.invoice.findFirstOrThrow({ where: { entityRefundChargeId: chargeId }, include: { lines: { orderBy: { position: 'asc' } } } });
  expect(invoice).toMatchObject({ invoiceType: 'F1', organizationId, totalAmountCents: totalCents, recipientAddress: 'Carrer del Mar, 7, 08003 Barcelona, Barcelona' });
  const base = (kind: string) => invoice.lines.find((line) => line.kind === kind)?.baseAmountCents ?? 0;
  expect(base('REFUNDED_DIGITAL_FEE')).toBe(sumOf(journal.entries, 'KORUM_REVENUE_TICKET_FEE', 'CREDIT'));
  expect(base('REFUNDED_GATEWAY_FEE')).toBe(sumOf(journal.entries, 'GATEWAY_FEES_RECOVERED', 'CREDIT'));
  expect(base('REFUND_COST')).toBe(sumOf(journal.entries, 'REFUND_FEES_RECOVERED', 'CREDIT'));
  expect(invoice.lines.reduce((sum, line) => sum + line.taxAmountCents, 0)).toBe(sumOf(journal.entries, 'TAX_PAYABLE_VAT', 'CREDIT'));

  await checkEntityCharges(db, new Date());
  expect(await db.opsAlert.count({ where: { dedupeKey: `RECONCILIATION_MISMATCH:ENTITY_CHARGES:${organizationId}`, status: 'OPEN' } })).toBe(0);
  return journal;
}

describe('QA-PAY19 · cambio de fecha: se descuenta de la liquidación', () => {
  it('quien pide su dinero lo recupera entero; la entidad paga la gestión, la pasarela y el coste de devolver, descontados al liquidar, con su factura', async () => {
    const { organization, initiative, director } = await eventWithTeam();
    const ana = await buyTickets(initiative.id, 2);
    const luis = await buyTickets(initiative.id, 1);
    await buyTickets(initiative.id, 3);

    const reschedule = await rescheduleAndClaim(organization, initiative.id, director, [ana, luis]);
    await runMassRefund(initiative.id);
    const refunded = await db.contribution.findMany({ where: { id: { in: [ana.contributionId, luis.contributionId] } } });
    // Las familias recuperan el 100 %: entradas y gestión.
    expect(refunded.every((row) => row.status === 'REFUNDED' && row.refundedCents === row.totalChargedCents)).toBe(true);

    const held = await reachDate(initiative.id);
    expect(held).toMatchObject({ status: 'GOAL_REACHED', ticketsSold: 3, raisedCents: 1_500 });
    const expected = await expectedFullRefundCharge([ana.contributionId, luis.contributionId], 500);
    expect(expected.refundCostCents).toBe(60);

    const afterWindow = new Date(reschedule.refundUntil.getTime() + 60_000);
    const { payout, figures } = await signedPayout(organization.id, initiative.id);
    // Lo que firma la entidad ya lleva el cargo descontado.
    expect(figures.entityCharge).toMatchObject({ totalCents: expected.totalCents, deductedCents: expected.totalCents, debtCents: 0 });
    expect(figures.netPaidCents).toBe(1_500 - expected.totalCents);
    expect(await approvePayout(db, payout.id, SIGNATURE_SECRET, afterWindow)).toMatchObject({ approved: true });

    const charge = await db.entityRefundCharge.findUniqueOrThrow({ where: { initiativeId: initiative.id } });
    expect(charge).toMatchObject({ ...expected, organizationId: organization.id, payoutId: payout.id, deductedCents: expected.totalCents, debtCents: 0 });
    const approval = await db.ledgerJournal.findFirstOrThrow({ where: { payoutId: payout.id, kind: 'PAYOUT_APPROVAL' }, include: { entries: true } });
    expect(sumOf(approval.entries, 'INITIATIVE_ESCROW', 'DEBIT')).toBe(1_500);
    expect(sumOf(approval.entries, 'ORG_PAYABLE', 'CREDIT')).toBe(1_500 - expected.totalCents);
    expect(sumOf(approval.entries, 'ORG_CHARGES_RECEIVABLE', 'CREDIT')).toBe(expected.totalCents);
    await expectChargeBooksAndInvoice(organization.id, initiative.id, charge.id, expected.totalCents);
    // Descontado entero: la entidad no debe nada y la hucha queda a cero.
    expect((await getAccountBalance(db, 'ORG_CHARGES_RECEIVABLE', { organizationId: organization.id })).balanceCents).toBe(0);
    expect((await getAccountBalance(db, 'INITIATIVE_ESCROW', { organizationId: organization.id, initiativeId: initiative.id })).balanceCents).toBe(0);
    expect(await db.auditLog.count({ where: { action: 'entity_charge.created', targetId: String(initiative.id) } })).toBe(1);
    expect((await db.auditLog.findFirstOrThrow({ where: { action: 'payout.approved', targetId: String(payout.id) } })).metadataJson).toMatchObject({ entityChargeDeductedCents: expected.totalCents });
  });

  it('un contracargo que llega cuando la devolución ya se hizo no la saca del cargo: el dinero ya se devolvió y esa devolución la paga la entidad', async () => {
    const { organization, initiative, director } = await eventWithTeam();
    const ana = await buyTickets(initiative.id, 2);
    await buyTickets(initiative.id, 3);
    const reschedule = await rescheduleAndClaim(organization, initiative.id, director, [ana]);
    await runMassRefund(initiative.id);
    const expected = await expectedFullRefundCharge([ana.contributionId], 500);
    // Después, el banco de Ana abre un contracargo de ese mismo cobro: lleva su propio caso (Sprint 5.19b) y no deshace la devolución.
    const { rawBody, contentType } = mock.buildNotification({ kind: 'CHARGEBACK', order: ana.paycometOrder, amountCents: ana.totalChargedCents });
    expect((await handlePaymentWebhook(db, mock, rawBody, contentType, new Date(), { qrSecret: QR_SECRET })).status).toBe(200);
    const disputed = await db.contribution.findUniqueOrThrow({ where: { id: ana.contributionId } });
    expect(disputed.status).toBe('CHARGEBACK');
    expect(disputed.refundedAt).not.toBeNull();

    await reachDate(initiative.id);
    const { payout, charge: amounts } = await signedPayout(organization.id, initiative.id);
    expect(amounts).toMatchObject({ refunds: 1, totalCents: expected.totalCents });
    expect(await approvePayout(db, payout.id, SIGNATURE_SECRET, new Date(reschedule.refundUntil.getTime() + 60_000))).toMatchObject({ approved: true });
    const charge = await db.entityRefundCharge.findUniqueOrThrow({ where: { initiativeId: initiative.id } });
    expect(charge).toMatchObject({ ...expected, payoutId: payout.id, deductedCents: expected.totalCents, debtCents: 0 });
    await expectChargeBooksAndInvoice(organization.id, initiative.id, charge.id, expected.totalCents);
  });
});

describe('QA-PAY19 · cancelación: el cargo entero queda como deuda', () => {
  it('todo se devuelve a las familias; al terminar, el cargo nace como deuda, con su asiento, su factura y a la vista en Liquidaciones', async () => {
    const { organization, initiative, director } = await eventWithTeam();
    const first = await buyTickets(initiative.id, 2);
    const second = await buyTickets(initiative.id, 1);
    expect(await cancelEvent(db, director, organization.id, { initiativeId: initiative.id })).toMatchObject({ status: 'REFUNDING' });
    // Mientras quedan devoluciones por hacer, no nace nada.
    expect(await db.entityRefundCharge.count({ where: { initiativeId: initiative.id } })).toBe(0);

    await runMassRefund(initiative.id);
    expect((await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).status).toBe('REFUNDED');
    const expected = await expectedFullRefundCharge([first.contributionId, second.contributionId], 500);
    const charge = await db.entityRefundCharge.findUniqueOrThrow({ where: { initiativeId: initiative.id } });
    expect(charge).toMatchObject({ ...expected, payoutId: null, deductedCents: 0, debtCents: expected.totalCents });
    await expectChargeBooksAndInvoice(organization.id, initiative.id, charge.id, expected.totalCents);
    expect((await getAccountBalance(db, 'ORG_CHARGES_RECEIVABLE', { organizationId: organization.id })).balanceCents).toBe(expected.totalCents);
    // KORUM vuelve a cobrar la gestión devuelta (sin IVA en su cuenta de ingreso).
    expect((await getAccountBalance(db, 'KORUM_REVENUE_TICKET_FEE', { organizationId: organization.id })).balanceCents).toBe(expected.digitalFeeCents - expected.digitalFeeVatCents);

    // Las tareas siguientes no lo vuelven a crear.
    await massRefundHandler(ctx(new Date()));
    expect(await db.entityRefundCharge.count({ where: { initiativeId: initiative.id } })).toBe(1);
    const rows = await loadCampaignPayoutRows(db, director, organization.id);
    expect(rows.charges.map((row) => row.id)).toEqual([charge.id]);
  });
});

describe('QA-PAY19 · KORUM cancela por una suspensión', () => {
  it('sin cambio de fecha antes: no hay cargo', async () => {
    const { organization, initiative } = await eventWithTeam();
    await buyTickets(initiative.id, 2);
    await inTransaction(db, (tx) => cancelEventInTx(tx, initiative.id, organization.id, { actorUserId: null, now: new Date(), reason: 'SUSPENSION_REFUND' }));
    await runMassRefund(initiative.id);
    expect((await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).status).toBe('REFUNDED');
    expect(await db.entityRefundCharge.count({ where: { initiativeId: initiative.id } })).toBe(0);
    expect((await getAccountBalance(db, 'ORG_CHARGES_RECEIVABLE', { organizationId: organization.id })).balanceCents).toBe(0);
    // En el BI, lo que cuesta esa devolución es decisión de KORUM: sin 🚨 ni «Ajustar precios» (decisión 238; revisión extra de la pasada final del 5.21).
    const row = (await loadBiSnapshot(db, { organizationId: organization.id })).initiatives.find((candidate) => candidate.id === initiative.id)!;
    expect(row).toMatchObject({ status: 'REFUNDED', isNegativeReturnAlert: false, tariffFixApplies: false });
    expect(row.pricingNetCents).toBeLessThan(0);
  });

  it('con un cambio de fecha antes: solo paga la devolución que pidió alguien tras ese cambio, no las de la suspensión', async () => {
    const { organization, initiative, director } = await eventWithTeam();
    const ana = await buyTickets(initiative.id, 1);
    await buyTickets(initiative.id, 2);
    await rescheduleAndClaim(organization, initiative.id, director, [ana]);
    await runMassRefund(initiative.id);
    await inTransaction(db, (tx) => cancelEventInTx(tx, initiative.id, organization.id, { actorUserId: null, now: new Date(), reason: 'SUSPENSION_REFUND' }));
    await runMassRefund(initiative.id);
    const expected = await expectedFullRefundCharge([ana.contributionId], 500);
    const charge = await db.entityRefundCharge.findUniqueOrThrow({ where: { initiativeId: initiative.id } });
    expect(charge).toMatchObject({ refunds: 1, totalCents: expected.totalCents, debtCents: expected.totalCents });
    expect(await db.contribution.count({ where: { initiativeId: initiative.id, refundCause: 'KORUM_SUSPENSION', status: 'REFUNDED' } })).toBe(1);
  });
});

describe('QA-PAY19 · el cargo se lleva toda la venta (decisión 184)', () => {
  it('la plataforma la cierra sola, sin firmas: neto 0, se descuenta lo que queda y el resto es deuda; no antes de que se cierre el plazo de devolución', async () => {
    const { organization, initiative, director } = await eventWithTeam({ ticketPriceCents: 100, ticketMax: 10 });
    const buyers = [];
    for (let index = 0; index < 5; index += 1) buyers.push(await buyTickets(initiative.id, 1));
    await buyTickets(initiative.id, 1);
    const reschedule = await rescheduleAndClaim(organization, initiative.id, director, buyers);
    await runMassRefund(initiative.id);
    const held = await reachDate(initiative.id);
    expect(held).toMatchObject({ status: 'GOAL_REACHED', ticketsSold: 1, raisedCents: 100 });
    const expected = await expectedFullRefundCharge(buyers.map((buyer) => buyer.contributionId), 100);
    expect(expected.totalCents).toBeGreaterThan(100);

    // Con el plazo de devolución abierto, no se cierra.
    expect(await closeTakenWhole(db, initiative.id, new Date())).toBeNull();
    expect(await db.escrowPayout.count({ where: { initiativeId: initiative.id } })).toBe(0);

    const afterWindow = new Date(reschedule.refundUntil.getTime() + 60_000);
    // En Liquidaciones, mientras la plataforma no la cierra: no dice que haya plazo para liquidarla ni que se entregue dinero a la cuenta de la entidad.
    const view = await loadCampaignPayouts(db, SIGNATURE_SECRET, director, organization.id, afterWindow);
    expect(view.ready.find((row) => row.id === initiative.id)).toMatchObject({ blockers: ['CHARGE_TAKES_ALL'], window: null, autoDeliveryAt: null, autoDeliveryDue: false, netPaidCents: 0 });
    const result = await closeTakenWhole(db, initiative.id, afterWindow);
    expect(result).toMatchObject({ payoutId: expect.any(Number) });
    const payoutId = (result as { payoutId: number }).payoutId;
    const payout = await db.escrowPayout.findUniqueOrThrow({ where: { id: payoutId } });
    expect(payout).toMatchObject({ status: 'EXECUTED', netPaidCents: 0, requestedById: null, purposeConfirmedAt: null, autoDeliveredAt: null, destinationType: 'ORGANIZATION' });
    expect(payout.closedByChargeAt).toEqual(afterWindow);
    expect(await db.doubleCheckSignature.count({ where: { payoutId } })).toBe(0);
    expect(await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).toMatchObject({ status: 'CLOSED', stepIndex: 6 });

    const charge = await db.entityRefundCharge.findUniqueOrThrow({ where: { initiativeId: initiative.id } });
    expect(charge).toMatchObject({ totalCents: expected.totalCents, payoutId, deductedCents: 100, debtCents: expected.totalCents - 100 });
    const approval = await db.ledgerJournal.findFirstOrThrow({ where: { payoutId, kind: 'PAYOUT_APPROVAL' }, include: { entries: true } });
    expect(sumOf(approval.entries, 'INITIATIVE_ESCROW', 'DEBIT')).toBe(100);
    expect(sumOf(approval.entries, 'ORG_CHARGES_RECEIVABLE', 'CREDIT')).toBe(100);
    expect(sumOf(approval.entries, 'ORG_PAYABLE', 'CREDIT')).toBe(0);
    await expectChargeBooksAndInvoice(organization.id, initiative.id, charge.id, expected.totalCents);
    expect((await getAccountBalance(db, 'ORG_CHARGES_RECEIVABLE', { organizationId: organization.id })).balanceCents).toBe(expected.totalCents - 100);
    expect(await db.auditLog.count({ where: { action: 'payout.closed_by_charge', targetId: String(payoutId) } })).toBe(1);
    // El expediente de la liquidación (hallazgo de la pasada final N.º 1): lo descontado en su fila, sin firmas ni «pedida el», y sin pasarela inventada.
    const dossier = await loadDossier(db, 'entity', { kind: 'payout', id: payoutId, organizationId: organization.id, initiativeId: initiative.id, initiativeTitle: initiative.title }, new Date());
    expect(dossier.payout).toMatchObject({ closedByChargeAt: afterWindow, entityChargeDeductedCents: 100, netPaidCents: 0, escrowOutCents: 100, totalSplits: 0 });
    expect(dossier.signatures).toEqual([]);
    // Con su cargo (lo descontado y la deuda) y lo descontado comparado con el libro mayor (revisión extra de la pasada final N.º 1).
    expect(dossier.entityCharge).toMatchObject({ id: charge.id, totalCents: charge.totalCents, deductedCents: 100, debtCents: charge.totalCents - 100 });
    expect(dossier.checks).toContainEqual({ key: 'entityChargeDeducted', recordCents: 100, ledgerCents: 100 });
    // El cambio de estado dice que la cerró la plataforma por el cargo, no que se envió la liquidación.
    const closing = await db.auditLog.findFirstOrThrow({ where: { action: 'initiative.status_changed', targetId: String(initiative.id), metadataJson: { path: ['to'], equals: 'CLOSED' } } });
    expect(closing.metadataJson).toMatchObject({ reason: 'CLOSED_BY_CHARGE' });

    // Ya cerrada, otra pasada no hace nada.
    expect(await closeTakenWhole(db, initiative.id, afterWindow)).toBeNull();
    const rows = await loadCampaignPayoutRows(db, director, organization.id);
    expect(rows.history.find((row) => row.id === payoutId)?.closedByChargeAt).toEqual(afterWindow);
  });

  it('el plazo de 90 días: no pide liquidar a quienes firman una venta que el cargo se lleva entera y que hoy no se puede cerrar; la consola ve la alerta', async () => {
    const { organization, initiative, director } = await eventWithTeam({ ticketPriceCents: 100, ticketMax: 10 });
    const buyers = [];
    for (let index = 0; index < 5; index += 1) buyers.push(await buyTickets(initiative.id, 1));
    await buyTickets(initiative.id, 1);
    await rescheduleAndClaim(organization, initiative.id, director, buyers);
    await runMassRefund(initiative.id);
    expect(await reachDate(initiative.id)).toMatchObject({ status: 'GOAL_REACHED', raisedCents: 100 });
    // El plazo de devolución del cambio de fecha sigue abierto, así que la plataforma no la puede cerrar hoy; su primer cobro, a 80 días.
    await db.initiative.update({ where: { id: initiative.id }, data: { firstPayinAt: new Date(Date.now() - 80 * DAY) } });
    await splitWindowGuardHandler(ctx(new Date()));
    expect(await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).toMatchObject({ status: 'GOAL_REACHED' });
    expect(await db.escrowPayout.count({ where: { initiativeId: initiative.id } })).toBe(0);
    expect(await db.opsAlert.findUnique({ where: { dedupeKey: `SPLIT_WINDOW_EXPIRING:${initiative.id}` } })).toMatchObject({ status: 'OPEN' });
    expect(await db.outboxMessage.count({ where: { organizationId: organization.id, templateKey: { in: ['split.windowExpiring', 'split.windowExpired'] } } })).toBe(0);
  });

  it('la base de datos no deja cerrar por el cargo una liquidación con dinero para la entidad ni sin su cargo', async () => {
    const { organization, initiative } = await eventWithTeam();
    await buyTickets(initiative.id, 1);
    const base = { organizationId: organization.id, initiativeId: initiative.id, destinationType: 'ORGANIZATION' as const, beneficiaryName: 'Entidad', korumFeeSettledCents: 0, closedByChargeAt: new Date() };
    await expect(db.escrowPayout.create({ data: { ...base, netPaidCents: 100 } })).rejects.toThrow();
    const payout = await db.escrowPayout.create({ data: { ...base, netPaidCents: 0 } });
    await expect(db.escrowPayout.update({ where: { id: payout.id }, data: { status: 'APPROVED', approvedAt: new Date() } })).rejects.toThrow(/no se cierra por el cargo/);
    expect((await db.escrowPayout.findUniqueOrThrow({ where: { id: payout.id } })).status).toBe('PENDING_DOUBLE_CHECK');
  });
});

describe('QA-PAY19 · lo no gastado de unos vales (decisión 185)', () => {
  it('al acortar la validez, lo no gastado: el fijo de PAYCOMET entero y su porcentaje en proporción; y una compra devuelta en sus 14 días, entera', async () => {
    const { organization, director } = await team();
    const initiative = await createInitiative(db, organization.id, {
      status: 'FUNDRAISING',
      format: 'TICKETING',
      category: 'Taquilla',
      title: 'Fichas de la feria',
      ticketSubtype: 'VOUCHER',
      ticketPriceCents: 200,
      ticketMax: 100,
      ticketFeeMode: 'ADD',
      goalCents: 20_000,
      voucherValidUntil: new Date(Date.now() + 40 * DAY),
      maintFeeCents: 0
    });
    await reserveInitiativeQuotas(db, initiative.id);
    const sale = { organizationId: organization.id, initiativeId: initiative.id };
    const reservation = await reserveVouchers(db, { initiativeId: initiative.id, quantity: 10, mode: 'VOUCHERS', buyer: { guestEmail: `${uniqueId('familia')}@pruebas.example` }, paymentMethod: 'BIZUM' });
    expect(await deliver(reservation.paycometOrder, reservation.totalChargedCents)).toEqual({ status: 200, outcome: 'PROCESSED' });
    const pass = await db.ticketPass.findUniqueOrThrow({ where: { contributionId: reservation.contributionId } });
    const { pin } = await setGatePin(db, PIN_SECRET, director, organization.id, initiative.id);
    const opened = await openGateSession(db, PIN_SECRET, { initiativeId: initiative.id, pin, requestMeta: { ipHash: uniqueId('ip') } });
    if (opened.status !== 'OPENED') throw new Error(`No se abrió el puesto: ${opened.status}`);
    const stand: SessionActor = { kind: 'gate', gateSessionId: opened.gateSessionId, organizationId: organization.id, initiativeId: initiative.id };
    // Se gastan 5 de 10: quedan 10 € de la venta, más que el cargo, que se descuenta de su liquidación.
    await redeemVouchers(db, QR_SECRET, stand, sale, buildPassQrPayload(QR_SECRET, pass.uuid), 5, uniqueId('canje'));

    await db.initiative.update({ where: { id: initiative.id }, data: { closesAt: new Date(Date.now() + 10 * DAY) } });
    await changeVoucherDates(db, director, organization.id, { initiativeId: initiative.id, validDay: dayIn(20) });
    const receipt = await claimVoucherRefund(db, QR_SECRET, SECRET, { orgSlug: organization.slug, passUuid: pass.uuid, sig: signPassView(QR_SECRET, pass.uuid) }, { ip: '10.0.0.9' });
    expect(receipt).toMatchObject({ partial: true });
    expect(await executePartialRefund(db, mock, receipt.contributionId, '10.0.0.1')).toMatchObject({ refunded: true });
    const partial = await db.partialRefund.findUniqueOrThrow({ where: { contributionId: reservation.contributionId } });
    expect(partial).toMatchObject({ reason: 'VOUCHER_VALIDITY_SHORTENED', status: 'REFUNDED' });

    // Otra persona compra después del cambio y devuelve sus vales en sus 14 días, sin gastar ninguno (decisión 70).
    const withdrawn = await reserveVouchers(db, { initiativeId: initiative.id, quantity: 2, mode: 'VOUCHERS', buyer: { guestEmail: `${uniqueId('familia')}@pruebas.example` }, paymentMethod: 'BIZUM' });
    expect(await deliver(withdrawn.paycometOrder, withdrawn.totalChargedCents)).toEqual({ status: 200, outcome: 'PROCESSED' });
    const withdrawnPass = await db.ticketPass.findUniqueOrThrow({ where: { contributionId: withdrawn.contributionId } });
    const full = await claimVoucherRefund(db, QR_SECRET, SECRET, { orgSlug: organization.slug, passUuid: withdrawnPass.uuid, sig: signPassView(QR_SECRET, withdrawnPass.uuid) }, { ip: '10.0.0.8' });
    expect(full).toMatchObject({ partial: false, refundedCents: withdrawn.totalChargedCents });
    expect(await executePendingRefund(db, mock, withdrawn.contributionId, '10.0.0.1')).toMatchObject({ refunded: true });
    expect(await db.contribution.findUniqueOrThrow({ where: { id: withdrawn.contributionId } })).toMatchObject({ status: 'REFUNDED', refundCause: 'VOUCHER_WITHDRAWAL' });

    await db.initiative.update({ where: { id: initiative.id }, data: { closesAt: new Date(Date.now() - 60_000) } });
    await campaignExpiryHandler(ctx(new Date()));
    expect((await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).status).toBe('GOAL_REACHED');

    const contribution = await db.contribution.findUniqueOrThrow({ where: { id: reservation.contributionId } });
    expect(contribution.gatewayFixedCents).not.toBeNull();
    const gatewayJournal = await db.ledgerJournal.findFirstOrThrow({ where: { contributionId: contribution.id, kind: 'GATEWAY_FEE' }, include: { entries: true } });
    const gateway = sumOf(gatewayJournal.entries, 'GATEWAY_FEES_EXPENSE', 'DEBIT');
    const fixed = Math.min(contribution.gatewayFixedCents ?? 0, gateway);
    const proportional = fixed + Math.round(((gateway - fixed) * partial.amountCents) / contribution.totalChargedCents);
    const approvalJournal = await db.ledgerJournal.findUniqueOrThrow({ where: { idempotencyKey: `payment:partial-refund-approval:${contribution.id}` }, include: { entries: true } });
    const feeReturned = sumOf(approvalJournal.entries, 'KORUM_REVENUE_TICKET_FEE', 'DEBIT') + sumOf(approvalJournal.entries, 'TAX_PAYABLE_VAT', 'DEBIT');
    expect(feeReturned).toBeGreaterThan(0);
    const withdrawnGateway = await db.ledgerJournal.findFirstOrThrow({ where: { contributionId: withdrawn.contributionId, kind: 'GATEWAY_FEE' }, include: { entries: true } });
    const withdrawnApproval = await db.ledgerJournal.findUniqueOrThrow({ where: { idempotencyKey: `payment:refund-approval:${withdrawn.contributionId}` }, include: { entries: true } });
    const withdrawnFee = sumOf(withdrawnApproval.entries, 'KORUM_REVENUE_TICKET_FEE', 'DEBIT') + sumOf(withdrawnApproval.entries, 'TAX_PAYABLE_VAT', 'DEBIT');
    // La compra devuelta entera paga toda su pasarela y toda su gestión.
    expect(withdrawnFee).toBe(withdrawn.totalChargedCents - 400);
    const gatewayCents = proportional + sumOf(withdrawnGateway.entries, 'GATEWAY_FEES_EXPENSE', 'DEBIT');

    const { payout, charge: amounts } = await signedPayout(organization.id, initiative.id);
    expect(amounts).toMatchObject({ refunds: 2, gatewayCents, digitalFeeCents: feeReturned + withdrawnFee, refundCostCents: 2 * REFUND_FEE });
    expect(proportional).toBeLessThan(gateway);
    const costsBefore = await loadRefundCosts(db);
    expect(await approvePayout(db, payout.id, SIGNATURE_SECRET, new Date(pass.issuedAt.getTime() + 15 * DAY))).toMatchObject({ approved: true });
    // La consola rebaja el coste de las devoluciones con lo que recupera el cargo: la pasarela de la compra devuelta entera, que es la que cuenta como coste, y
    // los dos costes de devolver. La de lo no gastado, que no cuenta como coste, tampoco se resta.
    const costsAfter = await loadRefundCosts(db);
    expect(costsAfter.recoveredFromEntitiesCents - costsBefore.recoveredFromEntitiesCents).toBe(sumOf(withdrawnGateway.entries, 'GATEWAY_FEES_EXPENSE', 'DEBIT') + 2 * REFUND_FEE);
    const charge = await db.entityRefundCharge.findUniqueOrThrow({ where: { initiativeId: initiative.id } });
    expect(charge).toMatchObject({ refunds: 2, gatewayCents, gatewayVatCents: vatOnTopOf(gatewayCents), debtCents: 0 });
    await expectChargeBooksAndInvoice(organization.id, initiative.id, charge.id, charge.totalCents);
  });
});
