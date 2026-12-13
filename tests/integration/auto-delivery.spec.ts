import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getAccountBalance, getTrialBalance } from '@/core/finance/ledger.service';
import { creditPoolExpiryHandler } from '@/core/jobs/handlers/recurring-billing';
import { splitWindowGuardHandler } from '@/core/jobs/handlers/split-window-guard';
import type { JobDeps } from '@/core/jobs/job-types';
import { AUTO_DELIVERY_DAY } from '@/core/payouts/auto-delivery-rules';
import { completeSignature, DoubleCheckNotAllowedError, requestSignature } from '@/core/security/double-check.service';
import type { MemberRole } from '@/generated/prisma/enums';
import { inTransaction } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { loadFundReceiptRows } from '@/repositories/activity-fund.repository';
import type { SessionActor } from '@/repositories/tenant-guard';
import { decideSuspendedFunds, releaseSuspendedFund, suspendEntity } from '@/services/admin/entity-standing.service';
import { startSponsorship } from '@/services/checkout/sponsorship.service';
import { loadDossier } from '@/services/dossier/dossier.service';
import { loadActivityFund } from '@/services/panel/activity-fund-data';
import { loadCampaignPayouts } from '@/services/panel/campaign-payouts-data';
import { approveAutoFundInTx } from '@/services/payments/activity-fund-approval';
import { approveFundPayout, executeFundPayout } from '@/services/payments/activity-fund-payout.service';
import { settleSignedCampaignPayout } from '@/services/payments/campaign-payout-settlement';
import { MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { approveAutoDeliveryInTx } from '@/services/payments/payout-approval';
import { handlePaymentWebhook } from '@/services/payments/paycomet-webhook.service';
import { approvePayout } from '@/services/payments/split-transfer.service';
import { deliverCampaignAutomatically, runCampaignAutoDeliveries } from '@/services/payouts/auto-delivery';
import { requestCampaignPayout } from '@/services/payouts/campaign-payout.service';
import { deliverFundAutomatically, fundAutoDeliveryCandidates, runFundAutoDeliveries } from '@/services/sponsors/activity-fund-auto-delivery';
import { requestFundPayout } from '@/services/sponsors/activity-fund.service';
import { expireCreditPools, sweepSponsorMoney } from '@/services/sponsors/sponsor-sweeps';
import { acceptedTermsFor } from './payment-terms';
import { closeReachedNow, createInitiative, createOrganization, createTestClient, createUser, table, TEST_HMAC_SECRET, TEST_KEYRING, testJobDeps, uniqueId, verifiedSuperadmin, openedPayload } from './test-database';

/**
 * Sprint 5.19a2 · Entrega automática contra PostgreSQL real (QA-PAY22; decisiones 36 y 148). Cinco días antes de que venza la ventana de 90 días del cobro más
 * antiguo de una campaña conseguida que nadie ha liquidado, todo su dinero se entrega de una vez a la cuenta verificada de la entidad, sin firmas, sin la
 * casilla del destino y sin justificante; lo mismo con todo lo disponible del Fondo de actividades. Con y sin una liquidación a medio firmar; con algo que la
 * impide no sale nada, no cambia nada y la consola lo ve como alerta crítica; lo firmado manda; nunca se reparte por encima de lo cobrado; y la base de datos
 * solo admite la marca cuando de verdad hay un cobro en su día 85, medido con su propio reloj.
 *
 * Los cobros se fechan hacia atrás y todo corre con la hora real: la base de datos no admite una entrega automática fechada en el futuro.
 */

const DAY = 86_400_000;
const SECRET = TEST_HMAC_SECRET;
const DEPS = { secret: SECRET };
const QR_SECRET = 'secreto-de-integracion-de-los-pases-qr-0123456789';
const secrets = { accountCode: 'KORUMOCK', terminal: '1', password: 'contraseña-de-integración-entrega-automática' };
const invoicing = { issuerTaxId: 'A58818501', issuerName: 'KORUM Pruebas, S.L.', keyring: TEST_KEYRING };
let db: KorumPrismaClient;
let mock: MockPaycometProvider;
let sponsorTerms: Awaited<ReturnType<typeof acceptedTermsFor>>;
let ipSequence = 0;
const created: string[] = [];

beforeAll(async () => {
  db = createTestClient();
  mock = new MockPaycometProvider({ secrets });
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
  sponsorTerms = await acceptedTermsFor(db, 'SPONSOR');
});

afterAll(async () => {
  await db.outboxMessage.deleteMany({ where: { organizationId: { in: created }, status: 'PENDING' } });
  // La base se comparte con las demás suites: lo que aquí queda bloqueado a propósito no debe seguir «tocándole» a las tareas diarias de otras pruebas, ni
  // sus alertas abiertas. Las pasadas globales de este archivo corren con la hora real, así que solo ven cobros de 85 días o más (los de aquí).
  await db.initiative.updateMany({ where: { organizationId: { in: created }, status: 'GOAL_REACHED' }, data: { status: 'CANCELLED' } });
  await db.opsAlert.updateMany({ where: { type: 'AUTO_DELIVERY_BLOCKED', status: 'OPEN' }, data: { status: 'RESOLVED', resolvedAt: new Date() } });
  await db.$disconnect();
});

const actorFor = (userId: string, organizationId: string, role: MemberRole): Extract<SessionActor, { kind: 'user' }> => ({ kind: 'user', userId, isSuperadmin: false, memberships: [{ organizationId, role }], secondFactor: true });

async function team(overrides: { kybStatus?: 'VERIFIED' | 'SUBMITTED'; generalEmail?: string } = {}) {
  const organization = await createOrganization(db, { paycometSplitId: uniqueId('split'), kybStatus: overrides.kybStatus ?? 'VERIFIED', sponsorRenewalRule: 'SOONEST', ...(overrides.generalEmail ? { generalEmail: overrides.generalEmail } : {}) });
  created.push(organization.id);
  const director = await createUser(db, { twoFactorEnabled: true });
  const cosigner = await createUser(db, { twoFactorEnabled: true });
  await db.organizationMember.createMany({ data: [{ organizationId: organization.id, userId: director.id, role: 'DIRECTOR' }, { organizationId: organization.id, userId: cosigner.id, role: 'COSIGNER' }] });
  return { organization, director: actorFor(director.id, organization.id, 'DIRECTOR'), cosigner: actorFor(cosigner.id, organization.id, 'COSIGNER') };
}

const deliver = (order: string, amountCents: number) => {
  const { rawBody, contentType } = mock.buildNotification({ kind: 'PAYMENT', order, amountCents });
  return handlePaymentWebhook(db, mock, rawBody, contentType, new Date(), { qrSecret: QR_SECRET, invoicing, documentsSecret: TEST_HMAC_SECRET });
};

let chargeSequence = 0;
/** Una donación cobrada hace `ageDays` días: el día de la entrega automática se cuenta desde el cobro. */
async function paid(organizationId: string, initiativeId: number, amountCents: number, ageDays: number) {
  chargeSequence += 1;
  const contribution = await db.contribution.create({
    data: {
      organizationId,
      initiativeId,
      fiscalYear: 2026,
      type: 'DONATION',
      amountCents,
      totalChargedCents: amountCents,
      paymentMethod: 'BIZUM',
      paycometOrder: uniqueId('ORD'),
      status: 'PENDING',
      guestEmail: `${uniqueId('familia')}@pruebas.example`,
      createdAt: new Date(Date.now() - ageDays * DAY + chargeSequence * 1_000)
    }
  });
  expect(await deliver(contribution.paycometOrder!, contribution.totalChargedCents)).toMatchObject({ status: 200, outcome: 'PROCESSED' });
  return contribution;
}

/** Campaña con presupuesto conseguida y cerrada: meta = suma de lo donado, comisión de tramo 200 y pasarela 100 (neto para la entidad: lo donado − 300). */
async function reached(organizationId: string, ages: number[], extra: Parameters<typeof createInitiative>[2] = {}) {
  const initiative = await createInitiative(db, organizationId, { status: 'FUNDRAISING', format: 'BUDGET', goalCents: ages.length * 1_000, bracketFeeCents: 200, gatewayFeeCents: 100, ...extra });
  const contributions = [];
  for (const age of ages) contributions.push(await paid(organizationId, initiative.id, 1_000, age));
  await closeReachedNow(db, initiative.id);
  expect((await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).status).toBe('GOAL_REACHED');
  return { initiative, contributions };
}

async function linkFor(userId: string) {
  const message = await db.outboxMessage.findFirstOrThrow({ where: { templateKey: 'doubleCheck.pending', userId }, orderBy: { id: 'desc' } });
  return openedPayload(message) as { token: string; otp: string };
}
const invoiceOf = (organizationId: string) =>
  db.fileAsset.create({ data: { bucket: 'korum-private', objectKey: `tests/${uniqueId('justificante')}.pdf`, visibility: 'PRIVATE', purpose: 'PROVIDER_INVOICE', mimeType: 'application/pdf', sizeBytes: 2_000, sha256: uniqueId('sha').padEnd(64, '0').slice(0, 64), organizationId } });
const openChallenges = (where: { payoutId: number } | { fundPayoutId: number }) => db.doubleCheckChallenge.count({ where: { ...where, consumedAt: null, revokedAt: null } });
const escrowOf = async (organizationId: string, initiativeId: number) => (await getAccountBalance(db, 'INITIATIVE_ESCROW', { organizationId, initiativeId })).balanceCents;
const payableOf = async (organizationId: string) => (await getAccountBalance(db, 'ORG_PAYABLE', { organizationId })).balanceCents;
const alertOf = (dedupeKey: string) => db.opsAlert.findUnique({ where: { dedupeKey } });
const templates = async (organizationId: string, templateKey: string) => db.outboxMessage.findMany({ where: { organizationId, templateKey }, orderBy: { id: 'asc' } });
const provider = async () => mock;
const dossierOf = (organizationId: string, initiative: { id: number; title: string }, payoutId: number) => loadDossier(db, 'entity', { kind: 'payout', id: payoutId, organizationId, initiativeId: initiative.id, initiativeTitle: initiative.title }, new Date());
const brokenDeps = (): JobDeps => ({
  ...testJobDeps(),
  paymentProvider: () => Promise.reject(new Error('PAYCOMET sin configurar')),
  invoicingProvider: () => {
    throw new Error('no se usa en este archivo');
  },
  refundOriginalIp: async () => '10.0.0.1'
});

describe('QA-PAY22 · entrega automática de una campaña conseguida que nadie ha liquidado', () => {
  it('antes del día 85 no sale nada; el día 85 entrega todo el neto de una vez, sin firmas, casilla ni justificante, y la campaña se cierra', async () => {
    const generalEmail = `${uniqueId('general')}@pruebas.example`;
    const context = await team({ generalEmail });
    const { organization } = context;

    // Su cobro más antiguo está en el día 84: aún no le toca, y no se crea nada.
    const young = await reached(organization.id, [AUTO_DELIVERY_DAY - 1, 40, 10]);
    expect(await deliverCampaignAutomatically(db, mock, young.initiative.id, DEPS)).toEqual({ status: 'NOT_DUE' });
    expect(await db.escrowPayout.count({ where: { initiativeId: young.initiative.id } })).toBe(0);
    const view = await loadCampaignPayouts(db, SECRET, context.director, organization.id);
    expect(view.ready.find((entry) => entry.id === young.initiative.id)).toMatchObject({ autoDeliveryDue: false });
    expect(new Date(view.ready.find((entry) => entry.id === young.initiative.id)!.autoDeliveryAt!).getTime()).toBe(young.contributions[0]!.createdAt.getTime() + AUTO_DELIVERY_DAY * DAY);

    // Su cobro más antiguo llegó al día 85: sale todo, también lo de los cobros recientes.
    const { initiative, contributions } = await reached(organization.id, [AUTO_DELIVERY_DAY + 1, 40, 10]);
    const outcome = await deliverCampaignAutomatically(db, mock, initiative.id, DEPS);
    expect(outcome).toMatchObject({ status: 'EXECUTED', reused: false, automatic: true });
    const payout = await db.escrowPayout.findUniqueOrThrow({ where: { initiativeId: initiative.id }, include: { splits: true } });
    expect(payout).toMatchObject({ status: 'EXECUTED', destinationType: 'ORGANIZATION', beneficiaryName: organization.legalName, destinationSplitId: organization.paycometSplitId, netPaidCents: 2_700, korumFeeSettledCents: 200, requestedById: null, purposeConfirmedAt: null, providerInvoiceFileId: null });
    expect(payout.autoDeliveredAt).not.toBeNull();
    expect(payout.autoDeliveredAt).toEqual(payout.approvedAt);
    // Todo de una vez y nunca por encima de lo cobrado: cada reparto cabe en su cobro y entre todos suman el neto exacto.
    expect(payout.splits.reduce((sum, split) => sum + split.amountCents, 0)).toBe(2_700);
    expect(payout.splits.every((split) => split.status === 'DONE' && split.amountCents <= 1_000 && contributions.some((contribution) => contribution.id === split.contributionId))).toBe(true);
    expect(await db.doubleCheckSignature.count({ where: { payoutId: payout.id } })).toBe(0);

    // Cierra como una firmada: la campaña, la hucha a cero, lo debido a la entidad a cero y el libro cuadrado.
    expect(await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).toMatchObject({ status: 'CLOSED', stepIndex: 6 });
    expect(await escrowOf(organization.id, initiative.id)).toBe(0);
    expect(await payableOf(organization.id)).toBe(0);
    expect(await db.ledgerJournal.count({ where: { payoutId: payout.id, kind: 'PAYOUT_APPROVAL' } })).toBe(1);
    const trial = await getTrialBalance(db);
    expect(trial.debitCents).toBe(trial.creditCents);
    expect((await db.organization.findUniqueOrThrow({ where: { id: organization.id } })).completedHistorical).toBe(organization.completedHistorical + 1);

    // Avisos, al aprobarla: a las dos personas que firman y al email general, con su propio texto; ni «liquidación hecha» ni el aviso de firma única.
    const notices = await templates(organization.id, 'payout.autoDelivered');
    expect(notices.map((notice) => notice.toAddress).filter((address) => address === generalEmail)).toHaveLength(1);
    expect(notices.filter((notice) => notice.userId !== null).map((notice) => notice.userId).sort()).toEqual([context.director.userId, context.cosigner.userId].sort());
    expect(notices.find((notice) => notice.toAddress === generalEmail)).toMatchObject({ userId: null, payloadJson: { payoutId: payout.id, amountCents: 2_700, initiativeId: initiative.id, general: true } });
    expect(await templates(organization.id, 'payout.executed')).toHaveLength(0);
    expect(await templates(organization.id, 'payout.released')).toHaveLength(0);

    // Auditoría y marca: en el registro (con lo que había antes: nada), en el historial del panel y en el expediente (sin firmas).
    expect((await db.auditLog.findFirstOrThrow({ where: { action: 'payout.auto_delivered', targetId: String(payout.id) } })).metadataJson).toMatchObject({
      initiativeId: initiative.id,
      netPaidCents: 2_700,
      invoice: false,
      discardedSignatures: 0,
      generalEmailNotified: true,
      reused: false,
      previousPurposeConfirmedAt: null,
      previousNetPaidCents: null
    });
    expect(await db.auditLog.count({ where: { action: 'payout.approved', targetId: String(payout.id) } })).toBe(0);
    expect((await db.auditLog.findFirstOrThrow({ where: { action: 'initiative.closed', targetId: String(initiative.id) } })).metadataJson).toMatchObject({ automatic: true });
    const after = await loadCampaignPayouts(db, SECRET, context.director, organization.id);
    expect(after.history.find((entry) => entry.id === payout.id)).toMatchObject({ automatic: true, status: 'EXECUTED', netPaidCents: 2_700 });
    const dossier = await dossierOf(organization.id, initiative, payout.id);
    expect(dossier.payout?.autoDeliveredAt).toEqual(payout.autoDeliveredAt);
    expect(dossier.signatures).toEqual([]);

    // Repetirla no hace nada: ya está entregada.
    expect(await deliverCampaignAutomatically(db, mock, initiative.id, DEPS)).toEqual({ status: 'NOT_DUE' });
    expect(await db.escrowPayoutSplit.count({ where: { payoutId: payout.id } })).toBe(payout.splits.length);
    expect(await templates(organization.id, 'payout.autoDelivered')).toHaveLength(notices.length);
  });

  it('con una liquidación a medio firmar: la reutiliza, conserva su justificante, anula sus enlaces, recalcula las cifras y deja rastro de lo que había', async () => {
    const context = await team();
    const { organization, director, cosigner } = context;
    const { initiative } = await reached(organization.id, [AUTO_DELIVERY_DAY + 2, 20, 20]);
    const invoice = await invoiceOf(organization.id);
    const requested = await requestCampaignPayout(db, DEPS, director, organization.id, { initiativeId: initiative.id, invoiceFileId: invoice.id, purposeConfirmed: true });
    expect(await completeSignature(db, SECRET, director, await linkFor(director.userId))).toMatchObject({ status: 'SIGNED', complete: false });
    // Solo ha firmado una persona; la otra tiene su enlace abierto.
    expect(await openChallenges({ payoutId: requested.payoutId })).toBe(1);
    // Unas cifras que ya no valen (como tras un contracargo): la entrega usa las de hoy.
    await db.escrowPayout.update({ where: { id: requested.payoutId }, data: { netPaidCents: 2_650 } });
    const before = await db.escrowPayout.findUniqueOrThrow({ where: { id: requested.payoutId } });

    const outcome = await deliverCampaignAutomatically(db, mock, initiative.id, DEPS);
    expect(outcome).toEqual({ status: 'EXECUTED', payoutId: requested.payoutId, reused: true, automatic: true });
    const payout = await db.escrowPayout.findUniqueOrThrow({ where: { id: requested.payoutId } });
    expect(payout).toMatchObject({ status: 'EXECUTED', netPaidCents: 2_700, providerInvoiceFileId: invoice.id, requestedById: null, purposeConfirmedAt: null });
    expect(payout.autoDeliveredAt).not.toBeNull();
    expect(await openChallenges({ payoutId: requested.payoutId })).toBe(0);
    // La firma que había queda como historia, pero no cuenta como aprobación: ni en la auditoría de la entrega ni en el expediente. Y lo que la fila ya no
    // dice (quién la pidió, cuándo confirmó el destino, el importe anterior) queda en la auditoría.
    expect((await db.auditLog.findFirstOrThrow({ where: { action: 'payout.auto_delivered', targetId: String(payout.id) } })).metadataJson).toMatchObject({
      invoice: true,
      discardedSignatures: 1,
      reused: true,
      previousPurposeConfirmedAt: before.purposeConfirmedAt!.toISOString(),
      previousNetPaidCents: 2_650
    });
    expect((await dossierOf(organization.id, initiative, payout.id)).signatures).toEqual([]);
    // El enlace de quien no llegó a firmar ya no sirve.
    await expect(completeSignature(db, SECRET, cosigner, await linkFor(cosigner.userId))).resolves.toMatchObject({ status: expect.not.stringMatching(/^SIGNED$/) });
    expect(await escrowOf(organization.id, initiative.id)).toBe(0);
  });

  it('lo firmado manda: con sus dos firmas completas sale como firmada, en la misma transacción, aunque le toque la entrega automática', async () => {
    const context = await team();
    const { organization, director, cosigner } = context;
    const { initiative } = await reached(organization.id, [AUTO_DELIVERY_DAY + 1, 30, 30]);
    const { payoutId } = await requestCampaignPayout(db, DEPS, director, organization.id, { initiativeId: initiative.id, invoiceFileId: null, purposeConfirmed: true });
    await completeSignature(db, SECRET, director, await linkFor(director.userId));
    // La segunda firma se completa justo antes de la pasada diaria, sin que nadie haya llegado a aprobarla.
    expect(await completeSignature(db, SECRET, cosigner, await linkFor(cosigner.userId))).toMatchObject({ status: 'SIGNED', complete: true });
    expect((await db.escrowPayout.findUniqueOrThrow({ where: { id: payoutId } })).status).toBe('PENDING_DOUBLE_CHECK');

    expect(await deliverCampaignAutomatically(db, mock, initiative.id, DEPS)).toEqual({ status: 'EXECUTED', payoutId, reused: true, automatic: false });
    const payout = await db.escrowPayout.findUniqueOrThrow({ where: { id: payoutId } });
    expect(payout).toMatchObject({ status: 'EXECUTED', autoDeliveredAt: null, requestedById: director.userId });
    expect(payout.purposeConfirmedAt).not.toBeNull();
    expect(await db.auditLog.count({ where: { action: 'payout.approved', targetId: String(payoutId) } })).toBe(1);
    expect(await db.auditLog.count({ where: { action: 'payout.auto_delivered', targetId: String(payoutId) } })).toBe(0);
    // Sus avisos son los de una firmada.
    expect(await templates(organization.id, 'payout.autoDelivered')).toHaveLength(0);
    expect(await templates(organization.id, 'payout.executed')).toHaveLength(2);

    // Unas firmas completas que ya no valen para las cifras de hoy no mandan: sale como automática y las descarta.
    const stale = await reached(organization.id, [AUTO_DELIVERY_DAY + 1, 30, 30]);
    const second = await requestCampaignPayout(db, DEPS, director, organization.id, { initiativeId: stale.initiative.id, invoiceFileId: null, purposeConfirmed: true });
    await completeSignature(db, SECRET, director, await linkFor(director.userId));
    await completeSignature(db, SECRET, cosigner, await linkFor(cosigner.userId));
    await db.escrowPayout.update({ where: { id: second.payoutId }, data: { netPaidCents: 2_600 } });
    expect(await deliverCampaignAutomatically(db, mock, stale.initiative.id, DEPS)).toEqual({ status: 'EXECUTED', payoutId: second.payoutId, reused: true, automatic: true });
    expect((await db.auditLog.findFirstOrThrow({ where: { action: 'payout.auto_delivered', targetId: String(second.payoutId) } })).metadataJson).toMatchObject({ discardedSignatures: 2, previousNetPaidCents: 2_600 });
  });

  it('un justificante adjunto que ya no vale no para el dinero: se suelta y la entrega sale', async () => {
    const context = await team();
    const { organization, director } = context;
    const { initiative } = await reached(organization.id, [AUTO_DELIVERY_DAY + 1, 30]);
    const invoice = await invoiceOf(organization.id);
    const { payoutId } = await requestCampaignPayout(db, DEPS, director, organization.id, { initiativeId: initiative.id, invoiceFileId: invoice.id, purposeConfirmed: true });
    await db.fileAsset.update({ where: { id: invoice.id }, data: { deletedAt: new Date() } });
    expect(await deliverCampaignAutomatically(db, mock, initiative.id, DEPS)).toMatchObject({ status: 'EXECUTED', payoutId, reused: true, automatic: true });
    expect(await db.escrowPayout.findUniqueOrThrow({ where: { id: payoutId } })).toMatchObject({ status: 'EXECUTED', providerInvoiceFileId: null, netPaidCents: 1_700 });
  });

  it('si algo la impide no sale nada ni cambia nada, y la consola lo ve como alerta crítica con su motivo', async () => {
    // 1. Documentos del titular sin verificar, con una liquidación a medio firmar que debe quedar intacta.
    const context = await team();
    const { organization, director } = context;
    const { initiative } = await reached(organization.id, [AUTO_DELIVERY_DAY + 1, 30, 30]);
    const { payoutId } = await requestCampaignPayout(db, DEPS, director, organization.id, { initiativeId: initiative.id, invoiceFileId: null, purposeConfirmed: true });
    await db.organization.update({ where: { id: organization.id }, data: { kybStatus: 'SUBMITTED' } });
    const before = await db.escrowPayout.findUniqueOrThrow({ where: { id: payoutId } });
    const blocked = await deliverCampaignAutomatically(db, mock, initiative.id, DEPS);
    expect(blocked).toMatchObject({ status: 'BLOCKED', reason: 'KYB_NOT_VERIFIED' });
    expect(await db.escrowPayout.findUniqueOrThrow({ where: { id: payoutId } })).toEqual(before);
    expect(before).toMatchObject({ status: 'PENDING_DOUBLE_CHECK', requestedById: director.userId, autoDeliveredAt: null });
    expect(await openChallenges({ payoutId })).toBe(1);
    expect(await escrowOf(organization.id, initiative.id)).toBe(3_000);
    expect(await db.escrowPayoutSplit.count({ where: { payoutId } })).toBe(0);
    expect(await templates(organization.id, 'payout.autoDelivered')).toHaveLength(0);

    // La tarea diaria abre su alerta crítica, con el motivo y sin datos personales, y la mantiene mientras siga bloqueada.
    const key = `AUTO_DELIVERY_BLOCKED:initiative:${initiative.id}`;
    const run = await runCampaignAutoDeliveries(db, provider, DEPS, new Date());
    expect(run.blocked).toBeGreaterThanOrEqual(1);
    expect(run.deferred).toBe(0);
    expect(await alertOf(key)).toMatchObject({ type: 'AUTO_DELIVERY_BLOCKED', severity: 'CRITICAL', status: 'OPEN', organizationId: organization.id, targetType: 'Initiative', targetId: String(initiative.id), detailJson: { reason: 'KYB_NOT_VERIFIED' } });
    expect(Object.keys((await alertOf(key))!.detailJson as object).sort()).toEqual(['dueAt', 'reason']);
    expect(await db.escrowPayout.findUniqueOrThrow({ where: { id: payoutId } })).toEqual(before);
    const view = await loadCampaignPayouts(db, SECRET, director, organization.id);
    expect(view.ready.find((entry) => entry.id === initiative.id)).toMatchObject({ autoDeliveryDue: true });

    // 2. Verificada pero suspendida por KORUM: tampoco sale, y sigue sin cambiar nada.
    await db.organization.update({ where: { id: organization.id }, data: { kybStatus: 'VERIFIED' } });
    const { actor: superadmin } = await verifiedSuperadmin(db, new Date(), 'organization.suspend');
    await suspendEntity(db, superadmin, { organizationId: organization.id, initiativeId: initiative.id, reason: 'ETHICS_MISLEADING_MONEY', facts: 'La descripción promete un destino que no es el real.' });
    expect(await deliverCampaignAutomatically(db, mock, initiative.id, DEPS)).toMatchObject({ status: 'BLOCKED', reason: 'ENTITY_SUSPENDED' });
    expect(await db.escrowPayout.findUniqueOrThrow({ where: { id: payoutId } })).toEqual(before);

    // Si KORUM deja que la entidad la liquide (condiciones §15.2) y nadie lo hace, también le alcanza la entrega automática: sale con la que esperaba firmas.
    const suspension = await db.organizationSuspension.findFirstOrThrow({ where: { organizationId: organization.id, initiativeId: initiative.id, liftedAt: null } });
    await decideSuspendedFunds(db, superadmin, { suspensionId: suspension.id, initiativeId: initiative.id, choice: 'RELEASE' });
    expect(await deliverCampaignAutomatically(db, mock, initiative.id, DEPS)).toMatchObject({ status: 'EXECUTED', payoutId, reused: true, automatic: true });
    expect(await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).toMatchObject({ status: 'CLOSED' });

    // 3. Un evento que cambió de fecha, con su plazo de devolución de 14 días abierto: espera. Otro con ese plazo ya cerrado: sale.
    const waiting = await reached(organization.id, [AUTO_DELIVERY_DAY + 1, 30], { format: 'TICKETING' });
    const reschedule = await db.eventReschedule.create({ data: { initiativeId: waiting.initiative.id, previousDate: new Date(Date.now() - 2 * DAY), newDate: new Date(Date.now() + 5 * DAY), refundUntil: new Date(Date.now() + 10 * DAY) } });
    const exposed = { organizationId: organization.id, fiscalYear: 2026, type: 'TICKET' as const, amountCents: 500, totalChargedCents: 500, paymentMethod: 'CARD' as const, status: 'PENDING' as const };
    await db.contribution.create({ data: { ...exposed, initiativeId: waiting.initiative.id, guestEmail: `${uniqueId('comprador')}@pruebas.example`, createdAt: new Date(reschedule.createdAt.getTime() - 60_000) } });
    expect(await deliverCampaignAutomatically(db, mock, waiting.initiative.id, DEPS)).toMatchObject({ status: 'BLOCKED', reason: 'REFUND_WINDOW_OPEN' });
    expect(await db.escrowPayout.count({ where: { initiativeId: waiting.initiative.id } })).toBe(0);
    const closed = await reached(organization.id, [AUTO_DELIVERY_DAY + 1, 30], { format: 'TICKETING' });
    await db.eventReschedule.create({ data: { initiativeId: closed.initiative.id, previousDate: new Date(Date.now() - 30 * DAY), newDate: new Date(Date.now() - 10 * DAY), refundUntil: new Date(Date.now() - DAY), createdAt: new Date(Date.now() - 15 * DAY) } });
    await db.contribution.create({ data: { ...exposed, initiativeId: closed.initiative.id, guestEmail: `${uniqueId('comprador')}@pruebas.example`, createdAt: new Date(Date.now() - 16 * DAY) } });
    expect(await deliverCampaignAutomatically(db, mock, closed.initiative.id, DEPS)).toMatchObject({ status: 'EXECUTED', reused: false, automatic: true });
    expect(await db.initiative.findUniqueOrThrow({ where: { id: closed.initiative.id } })).toMatchObject({ status: 'CLOSED' });
  });

  it('resuelto el bloqueo, la tarea diaria la entrega y cierra su alerta; sin tiempo, la deja para la siguiente pasada sin cerrar nada', async () => {
    const context = await team({ kybStatus: 'SUBMITTED' });
    const { organization } = context;
    const { initiative } = await reached(organization.id, [AUTO_DELIVERY_DAY + 1, 30, 30]);
    const key = `AUTO_DELIVERY_BLOCKED:initiative:${initiative.id}`;
    await runCampaignAutoDeliveries(db, provider, DEPS, new Date());
    expect(await alertOf(key)).toMatchObject({ status: 'OPEN', detailJson: { reason: 'KYB_NOT_VERIFIED' } });
    await db.organization.update({ where: { id: organization.id }, data: { kybStatus: 'VERIFIED' } });

    // Se acabó el tiempo de la pasada antes de empezar: no se toca ninguna, y como la lista no está completa no se cierra ninguna alerta.
    const outOfTime = await runCampaignAutoDeliveries(db, provider, DEPS, new Date(), { stopAt: 0 });
    expect(outOfTime).toMatchObject({ delivered: 0, blocked: 0 });
    expect(outOfTime.deferred).toBeGreaterThanOrEqual(1);
    expect(await alertOf(key)).toMatchObject({ status: 'OPEN' });
    expect(await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).toMatchObject({ status: 'GOAL_REACHED' });

    const run = await runCampaignAutoDeliveries(db, provider, DEPS, new Date());
    expect(run.delivered).toBeGreaterThanOrEqual(1);
    expect(await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).toMatchObject({ status: 'CLOSED' });
    expect(await alertOf(key)).toMatchObject({ status: 'RESOLVED' });
  });

  it('con el tiempo de la pasada agotado no se envía ningún reparto a PAYCOMET: queda aprobada y sin terminar, sin nada a medio enviar, y la siguiente pasada la acaba', async () => {
    const context = await team();
    const { organization } = context;
    const { initiative } = await reached(organization.id, [AUTO_DELIVERY_DAY + 1, 30, 30]);
    const sentBefore = mock.calls.filter((call) => call.operation === 'split').length;
    const cut = await deliverCampaignAutomatically(db, mock, initiative.id, DEPS, new Date(), 0);
    expect(cut).toMatchObject({ status: 'FAILED', automatic: true });
    if (cut.status === 'NOT_DUE' || cut.status === 'BLOCKED') throw new Error('La entrega tenía que quedar aprobada.');
    expect(mock.calls.filter((call) => call.operation === 'split')).toHaveLength(sentBefore);
    // Aprobada (el dinero ya es de la entidad en el libro mayor) y con todos sus repartos pendientes: ninguno a medias, nada que revisar a mano.
    expect(await db.escrowPayout.findUniqueOrThrow({ where: { id: cut.payoutId } })).toMatchObject({ status: 'FAILED', netPaidCents: 2_700 });
    expect(await db.escrowPayoutSplit.count({ where: { payoutId: cut.payoutId } })).toBeGreaterThanOrEqual(1);
    expect(await db.escrowPayoutSplit.count({ where: { payoutId: cut.payoutId, status: { not: 'PENDING' } } })).toBe(0);
    expect(await payableOf(organization.id)).toBe(2_700);
    expect(await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).toMatchObject({ status: 'GOAL_REACHED' });
    // Con el envío sin terminar y el plazo encima, la consola sigue viendo la alerta, pero a quienes firman no se les pide que liquiden lo que ya está saliendo.
    await db.initiative.update({ where: { id: initiative.id }, data: { firstPayinAt: new Date(Date.now() - 80 * DAY) } });
    await splitWindowGuardHandler({ db, now: new Date(), batchSize: 200, deps: brokenDeps() }).catch(() => undefined);
    expect(await alertOf(`SPLIT_WINDOW_EXPIRING:${initiative.id}`)).toMatchObject({ status: 'OPEN' });
    expect(await templates(organization.id, 'split.windowExpiring')).toHaveLength(0);
    expect(await db.escrowPayout.findUniqueOrThrow({ where: { id: cut.payoutId } })).toMatchObject({ status: 'FAILED' });
    // No se vuelve a aprobar ni a avisar: la entrega automática ya no le toca, y la reanudación de cada día la termina.
    expect(await deliverCampaignAutomatically(db, mock, initiative.id, DEPS)).toEqual({ status: 'NOT_DUE' });
    expect(await settleSignedCampaignPayout(db, provider, cut.payoutId, { secret: SECRET })).toEqual({ status: 'EXECUTED' });
    expect(await payableOf(organization.id)).toBe(0);
    expect(await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).toMatchObject({ status: 'CLOSED' });
    expect((await templates(organization.id, 'payout.autoDelivered')).length).toBeGreaterThanOrEqual(1);
    expect(await templates(organization.id, 'payout.executed')).toHaveLength(0);
  });

  it('la tarea diaria: un fallo general (PAYCOMET sin configurar) no deja sin salir los avisos del plazo, y la tarea falla para que se vea y se reintente', async () => {
    const context = await team();
    const { organization } = context;
    const { initiative } = await reached(organization.id, [AUTO_DELIVERY_DAY + 1, 30, 30], { firstPayinAt: new Date(Date.now() - 80 * DAY) });
    await db.initiative.update({ where: { id: initiative.id }, data: { firstPayinAt: new Date(Date.now() - 80 * DAY) } });
    await expect(splitWindowGuardHandler({ db, now: new Date(), batchSize: 200, deps: brokenDeps() })).rejects.toThrow('PAYCOMET sin configurar');
    // No salió nada, pero el aviso de los 15 días y su alerta sí.
    expect(await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).toMatchObject({ status: 'GOAL_REACHED' });
    expect(await alertOf(`SPLIT_WINDOW_EXPIRING:${initiative.id}`)).toMatchObject({ status: 'OPEN' });
    expect(await templates(organization.id, 'split.windowExpiring')).toHaveLength(2);

    // Con PAYCOMET disponible, la misma tarea la entrega; su alerta del plazo se cierra y no se le vuelve a pedir que liquide.
    const result = await splitWindowGuardHandler({ db, now: new Date(), batchSize: 200, deps: { ...brokenDeps(), paymentProvider: provider } });
    expect(result.detail?.autoDelivered).toBeGreaterThanOrEqual(1);
    // La tarea cuenta lo que entrega, aunque no haya avisos del plazo ese día: así queda su `job.completed` en la auditoría.
    expect(result.processed).toBeGreaterThanOrEqual(Number(result.detail?.autoDelivered));
    expect(await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).toMatchObject({ status: 'CLOSED' });
    expect(await alertOf(`SPLIT_WINDOW_EXPIRING:${initiative.id}`)).toMatchObject({ status: 'RESOLVED' });
    expect(await templates(organization.id, 'split.windowExpiring')).toHaveLength(2);
  });

  it('la puerta sin firmas solo se abre el día 85, en el servicio y en la base de datos, que no se fía de la fecha que le dan', async () => {
    const context = await team();
    const { organization } = context;
    const { initiative } = await reached(organization.id, [AUTO_DELIVERY_DAY - 5, 10]);
    const base = { organizationId: organization.id, destinationType: 'ORGANIZATION' as const, beneficiaryName: organization.legalName, netPaidCents: 1_700, korumFeeSettledCents: 200 };
    const approve = (id: number, mark: string) => db.$executeRawUnsafe(`UPDATE ${table('EscrowPayout')} SET "status" = 'APPROVED', "approvedAt" = ${mark}, "autoDeliveredAt" = ${mark}, "destinationSplitId" = 'x' WHERE "id" = $1`, id);
    // Una liquidación sin confirmación del destino, escrita a mano: la aprobación automática no la deja pasar antes de tiempo.
    const early = await db.escrowPayout.create({ data: { ...base, initiativeId: initiative.id } });
    await expect(inTransaction(db, (tx) => approveAutoDeliveryInTx(tx, early.id, new Date()))).rejects.toMatchObject({ code: 'AUTO_NOT_DUE' });
    // Tampoco la firmada: sin firmas ni confirmación del destino.
    await expect(approvePayout(db, early.id, SECRET)).rejects.toMatchObject({ code: 'PURPOSE_NOT_CONFIRMED' });
    // Ni la base de datos, aunque alguien escriba la marca a mano: ningún cobro suyo ha llegado al día 85…
    await expect(approve(early.id, `(now() AT TIME ZONE 'UTC')`)).rejects.toThrow(/día 85/);
    // …ni fechándola en el futuro para que lo parezca, ni con una fecha distinta de la de su aprobación.
    await expect(approve(early.id, `(now() AT TIME ZONE 'UTC') + interval '100 days'`)).rejects.toThrow(/aún no ha llegado/);
    await expect(db.$executeRawUnsafe(`UPDATE ${table('EscrowPayout')} SET "status" = 'APPROVED', "approvedAt" = now(), "autoDeliveredAt" = now() - interval '1 hour', "destinationSplitId" = 'x' WHERE "id" = $1`, early.id)).rejects.toThrow(/no es la de su aprobación/);
    // El cobro antiguo de un comercio cuyo dinero ya salió entero de esta campaña tampoco la abre; si parte de su dinero siguiera aquí (reasignado solo en
    // parte), el día 85 ya no sería el freno.
    const sponsor = await db.sponsor.create({
      data: { organizationId: organization.id, name: 'Papelería Nube', contactPerson: 'Iván Sanz', phone: '600 44 55 66', email: `${uniqueId('comercio')}@nube.example`, sector: 'Papelería', tierLabel: 'Plata', amountCents: 25_000, feeGeneratedCents: 3_750, promo: '', code: uniqueId('COD'), status: 'APPROVED', expiresAt: new Date(Date.now() + 300 * DAY), reassignedCents: 25_000 }
    });
    await db.contribution.create({
      data: { organizationId: organization.id, initiativeId: initiative.id, sponsorId: sponsor.id, fiscalYear: 2026, type: 'SPONSORSHIP', amountCents: 25_000, totalChargedCents: 29_538, paymentMethod: 'CARD', status: 'COMPLETED', guestEmail: `${uniqueId('comercio')}@nube.example`, createdAt: new Date(Date.now() - (AUTO_DELIVERY_DAY + 2) * DAY) }
    });
    await expect(approve(early.id, `(now() AT TIME ZONE 'UTC')`)).rejects.toThrow(/día 85/);
    const withItsMoneyHere = await inTransaction(db, async (tx) => {
      await tx.sponsor.update({ where: { id: sponsor.id }, data: { reassignedCents: 10_000 } });
      await tx.$executeRawUnsafe(`UPDATE ${table('EscrowPayout')} SET "status" = 'APPROVED', "approvedAt" = (now() AT TIME ZONE 'UTC'), "autoDeliveredAt" = (now() AT TIME ZONE 'UTC'), "destinationSplitId" = 'x' WHERE "id" = $1`, early.id);
      throw new Error('se deshace: solo se comprobaba la guarda');
    }).catch((error: unknown) => String((error as Error).message));
    expect(withItsMoneyHere).toMatch(/se deshace/);
    // La marca no se pone sin aprobar, ni al crear la fila (ya aprobada o no).
    await expect(db.$executeRawUnsafe(`UPDATE ${table('EscrowPayout')} SET "autoDeliveredAt" = now() WHERE "id" = $1`, early.id)).rejects.toThrow(/solo se pone al aprobarla/);
    const other = await reached(organization.id, [AUTO_DELIVERY_DAY + 1, 10]);
    await expect(db.escrowPayout.create({ data: { ...base, initiativeId: other.initiative.id, autoDeliveredAt: new Date() } })).rejects.toThrow();
    await expect(db.escrowPayout.create({ data: { ...base, initiativeId: other.initiative.id, status: 'APPROVED', approvedAt: new Date(), autoDeliveredAt: new Date(), destinationSplitId: 'x' } })).rejects.toThrow();
    expect(await db.escrowPayout.findUniqueOrThrow({ where: { id: early.id } })).toMatchObject({ status: 'PENDING_DOUBLE_CHECK', autoDeliveredAt: null });
    expect(await escrowOf(organization.id, initiative.id)).toBe(2_000);

    // Una entrega automática no lleva quién la pidió ni su confirmación, y una vez aprobada su marca no cambia.
    const withRequester = await db.escrowPayout.create({ data: { ...base, initiativeId: other.initiative.id, requestedById: context.director.userId } });
    await expect(approve(withRequester.id, `(now() AT TIME ZONE 'UTC')`)).rejects.toThrow();
    expect(await deliverCampaignAutomatically(db, mock, other.initiative.id, DEPS)).toMatchObject({ status: 'EXECUTED', payoutId: withRequester.id, reused: true, automatic: true });
    await expect(db.$executeRawUnsafe(`UPDATE ${table('EscrowPayout')} SET "autoDeliveredAt" = NULL WHERE "id" = $1`, withRequester.id)).rejects.toThrow();
  });

  it('con los cobros que quedan dentro de sus 90 días sin alcanzar para el neto, no sale nada y sigue tocándole (la alerta no se cierra sola)', async () => {
    const context = await team();
    const { organization } = context;
    // Dos cobros ya fuera de la ventana y uno dentro: 1.000 no alcanzan para el neto de 2.700.
    const { initiative } = await reached(organization.id, [95, 93, 20]);
    expect(await deliverCampaignAutomatically(db, mock, initiative.id, DEPS)).toMatchObject({ status: 'BLOCKED', reason: 'WINDOW_EXPIRED' });
    expect(await db.escrowPayout.count({ where: { initiativeId: initiative.id } })).toBe(0);
    expect(await escrowOf(organization.id, initiative.id)).toBe(3_000);
    await runCampaignAutoDeliveries(db, provider, DEPS, new Date());
    await runCampaignAutoDeliveries(db, provider, DEPS, new Date());
    expect(await alertOf(`AUTO_DELIVERY_BLOCKED:initiative:${initiative.id}`)).toMatchObject({ status: 'OPEN', severity: 'CRITICAL', detailJson: { reason: 'WINDOW_EXPIRED' } });
  });
});

// --- Fondo de actividades ---------------------------------------------------------------------------------------------------------------------------

const freshIp = () => {
  ipSequence += 1;
  return `172.${90 + (Math.floor(ipSequence / 250) % 5)}.${ipSequence % 250}.9`;
};

/**
 * Un comercio paga, su campaña fracasa, su dinero va a la bolsa y la bolsa vence: 25.000 céntimos en el Fondo. Después su cobro se fecha `ageDays` días atrás
 * (`age` lo cambia): la entrega automática se mide desde él y corre con la hora real.
 */
async function toFund(context: Awaited<ReturnType<typeof team>>, ageDays: number) {
  const origin = await createInitiative(db, context.organization.id, { status: 'FUNDRAISING', format: 'BUDGET', goalCents: 1_000_000 });
  const result = await startSponsorship(
    { db, provider: mock, keyring: TEST_KEYRING, hmacSecret: TEST_HMAC_SECRET },
    { orgSlug: context.organization.slug, initiativeId: origin.id, locale: 'es', method: 'CARD', tierCents: 25_000, matchingPool: false, businessName: 'Papelería Nube', taxId: 'B-12345674', contactPerson: 'Iván Sanz', phone: '600 44 55 66', email: `${uniqueId('comercio')}@nube.example`, sector: 'Papelería', promo: '10 % en material', promoCode: 'nube10', autoRenew: false, address: 'Calle Mayor 12, 28013 Madrid', terms: sponsorTerms },
    { session: null, ip: freshIp() }
  );
  if (result.status !== 'REDIRECT') throw new Error(`El patrocinio no arrancó: ${result.status}`);
  const order = new URL(result.url, 'http://localhost').searchParams.get('pedido')!;
  const charge = await db.contribution.findUniqueOrThrow({ where: { paycometOrder: order } });
  expect(await deliver(order, charge.totalChargedCents)).toMatchObject({ status: 200, outcome: 'PROCESSED' });
  await db.initiative.update({ where: { id: origin.id }, data: { status: 'REFUNDING' } });
  await sweepSponsorMoney(db, new Date(), 50);
  await expireCreditPools(db, new Date(Date.now() + 61 * DAY), 500);
  const age = (days: number) => db.contribution.update({ where: { id: charge.id }, data: { createdAt: new Date(Date.now() - days * DAY - 60_000) } });
  const contribution = await age(ageDays);
  return { sponsorId: charge.sponsorId!, contribution, age };
}

const fundOf = async (organizationId: string, sponsorId: number) => (await getAccountBalance(db, 'ORG_ACTIVITY_FUND', { organizationId, sponsorId })).balanceCents;
const PURPOSE = 'Material para las colonias de primavera y la fiesta de fin de curso';

describe('QA-PAY22 · entrega automática de todo lo disponible del Fondo de actividades', () => {
  it('antes del día 85 no sale nada; el día 85 entrega todo lo disponible, sin firmas ni destino escrito, y avisa', async () => {
    const generalEmail = `${uniqueId('general')}@pruebas.example`;
    const context = await team({ generalEmail });
    const { organization } = context;
    const { sponsorId, contribution, age } = await toFund(context, AUTO_DELIVERY_DAY - 2);
    expect(await fundOf(organization.id, sponsorId)).toBe(25_000);

    expect(await deliverFundAutomatically(db, mock, organization.id, DEPS)).toEqual({ status: 'NOT_DUE' });
    expect(await db.activityFundPayout.count({ where: { organizationId: organization.id } })).toBe(0);
    const view = await loadActivityFund(db, SECRET, context.director, organization.id);
    expect(view).toMatchObject({ availableCents: 25_000, autoDeliveryDue: false });
    expect(new Date(view.autoDeliveryAt!).getTime()).toBe(contribution.createdAt.getTime() + AUTO_DELIVERY_DAY * DAY);

    const charge = await age(AUTO_DELIVERY_DAY);
    const outcome = await deliverFundAutomatically(db, mock, organization.id, DEPS);
    expect(outcome).toMatchObject({ status: 'EXECUTED', replacedPayoutId: null, automatic: true });
    const payout = await db.activityFundPayout.findFirstOrThrow({ where: { organizationId: organization.id }, include: { splits: true } });
    expect(payout).toMatchObject({ status: 'EXECUTED', amountCents: 25_000, purpose: null, requestedById: null, destinationSplitId: organization.paycometSplitId });
    expect(payout.autoDeliveredAt).not.toBeNull();
    expect(payout.splits).toHaveLength(1);
    expect(payout.splits[0]).toMatchObject({ sponsorId, contributionId: charge.id, amountCents: 25_000, status: 'DONE' });
    // Nunca por encima de lo cobrado.
    expect(payout.splits[0]!.amountCents).toBeLessThanOrEqual(charge.totalChargedCents);
    expect(await fundOf(organization.id, sponsorId)).toBe(0);
    expect(await payableOf(organization.id)).toBe(0);
    const trial = await getTrialBalance(db);
    expect(trial.debitCents).toBe(trial.creditCents);

    // Avisos, al aprobarla: a quienes firman y al email general; no el de una liquidación firmada ni el de firma única.
    const notices = await templates(organization.id, 'activityFund.autoDelivered');
    expect(notices.filter((notice) => notice.userId !== null).map((notice) => notice.userId).sort()).toEqual([context.director.userId, context.cosigner.userId].sort());
    expect(notices.find((notice) => notice.toAddress === generalEmail)).toMatchObject({ userId: null, payloadJson: { payoutId: payout.id, amountCents: 25_000, general: true } });
    expect(await templates(organization.id, 'activityFund.paid')).toHaveLength(0);
    expect(await templates(organization.id, 'activityFund.released')).toHaveLength(0);
    expect((await db.auditLog.findFirstOrThrow({ where: { action: 'activity_fund.auto_delivered', targetId: String(payout.id) } })).metadataJson).toMatchObject({ amountCents: 25_000, splits: 1, generalEmailNotified: true, replacedPayoutId: null });
    expect(await db.auditLog.count({ where: { action: 'activity_fund.payout_approved', targetId: String(payout.id) } })).toBe(0);

    // Marcada como automática en el panel y en su justificante, que no nombra a nadie.
    const after = await loadActivityFund(db, SECRET, context.director, organization.id);
    expect(after).toMatchObject({ availableCents: 0, autoDeliveryAt: null });
    expect(after.history[0]).toMatchObject({ id: payout.id, automatic: true, purpose: null, requestedBy: '', status: 'EXECUTED' });
    const receipt = await loadFundReceiptRows(db, context.director, organization.id, payout.id);
    expect(receipt).toMatchObject({ purpose: null, signatures: [] });
    expect(receipt?.autoDeliveredAt).toEqual(payout.autoDeliveredAt);

    // Repetirla no hace nada: el Fondo está vacío.
    expect(await deliverFundAutomatically(db, mock, organization.id, DEPS)).toEqual({ status: 'NOT_DUE' });
    expect(await db.activityFundPayout.count({ where: { organizationId: organization.id } })).toBe(1);
  });

  it('con el tiempo de la pasada agotado, la del Fondo queda aprobada con sus repartos pendientes y la siguiente pasada la acaba; lo que no dio tiempo a mirar se deja para después', async () => {
    const context = await team();
    const { organization } = context;
    const { sponsorId } = await toFund(context, AUTO_DELIVERY_DAY);
    // Sin tiempo ni para el filtro: no se toca nada y queda apuntada para la siguiente pasada.
    const outOfTime = await runFundAutoDeliveries(db, provider, DEPS, new Date(), { stopAt: 0 });
    expect(outOfTime).toMatchObject({ delivered: 0, blocked: 0 });
    expect(outOfTime.deferred).toBeGreaterThanOrEqual(1);
    expect(await db.activityFundPayout.count({ where: { organizationId: organization.id } })).toBe(0);

    // El filtro de cada día solo mira las entidades con un cobro entre su día 85 y su día 90: una con el cobro ya fuera de plazo no entra, y la lista no crece con los años.
    const old = await team();
    await toFund(old, 91);
    const candidates = await fundAutoDeliveryCandidates(db, new Date());
    expect(candidates).toContain(organization.id);
    expect(candidates).not.toContain(old.organization.id);

    const cut = await deliverFundAutomatically(db, mock, organization.id, DEPS, new Date(), 0);
    expect(cut).toMatchObject({ status: 'FAILED', automatic: true });
    if (cut.status === 'NOT_DUE' || cut.status === 'BLOCKED') throw new Error('La entrega del Fondo tenía que quedar aprobada.');
    expect(await db.activityFundPayout.findUniqueOrThrow({ where: { id: cut.payoutId } })).toMatchObject({ status: 'FAILED', amountCents: 25_000 });
    expect(await db.activityFundSplit.count({ where: { payoutId: cut.payoutId, status: { not: 'PENDING' } } })).toBe(0);
    expect(await fundOf(organization.id, sponsorId)).toBe(0);
    expect(await payableOf(organization.id)).toBe(25_000);
    expect(await executeFundPayout(db, mock, cut.payoutId)).toMatchObject({ status: 'EXECUTED', doneCents: 25_000 });
    expect(await payableOf(organization.id)).toBe(0);
  });

  it('la liquidación que esperaba firmas se anula como sustituida y sus enlaces dejan de valer; se entrega todo con una nueva, con rastro de las dos', async () => {
    const context = await team();
    const { organization, director } = context;
    const { sponsorId } = await toFund(context, AUTO_DELIVERY_DAY);
    const pending = await requestFundPayout(db, SECRET, director, organization.id, { purpose: PURPOSE });
    expect(await completeSignature(db, SECRET, director, await linkFor(director.userId))).toMatchObject({ status: 'SIGNED', complete: false });
    expect(await openChallenges({ fundPayoutId: pending.payoutId })).toBe(1);
    // Con una liquidación esperando firmas, el panel sigue diciendo que le toca la entrega automática.
    expect(await loadActivityFund(db, SECRET, director, organization.id)).toMatchObject({ availableCents: 0, autoDeliveryDue: true });

    const outcome = await deliverFundAutomatically(db, mock, organization.id, DEPS);
    expect(outcome).toMatchObject({ status: 'EXECUTED', replacedPayoutId: pending.payoutId, automatic: true });
    expect(await db.activityFundPayout.findUniqueOrThrow({ where: { id: pending.payoutId } })).toMatchObject({ status: 'CANCELLED', cancelReason: 'AUTO_DELIVERY', purpose: PURPOSE, autoDeliveredAt: null });
    expect(await openChallenges({ fundPayoutId: pending.payoutId })).toBe(0);
    const delivered = await db.activityFundPayout.findFirstOrThrow({ where: { organizationId: organization.id, status: 'EXECUTED' } });
    expect(delivered).toMatchObject({ amountCents: 25_000, purpose: null, requestedById: null });
    expect(delivered.id).not.toBe(pending.payoutId);
    expect((await db.auditLog.findFirstOrThrow({ where: { action: 'activity_fund.payout_cancelled', targetId: String(pending.payoutId) } })).metadataJson).toMatchObject({ reason: 'AUTO_DELIVERY', replacedByPayoutId: delivered.id });
    expect((await db.auditLog.findFirstOrThrow({ where: { action: 'activity_fund.auto_delivered', targetId: String(delivered.id) } })).metadataJson).toMatchObject({ replacedPayoutId: pending.payoutId });
    expect(await db.doubleCheckSignature.count({ where: { fundPayoutId: delivered.id } })).toBe(0);
    expect(await fundOf(organization.id, sponsorId)).toBe(0);
    const view = await loadActivityFund(db, SECRET, director, organization.id);
    expect(view.pending).toBeNull();
    expect(view.history.find((entry) => entry.id === pending.payoutId)).toMatchObject({ status: 'CANCELLED', cancelReason: 'AUTO_DELIVERY', automatic: false });
  });

  it('lo firmado manda: con sus dos firmas completas la liquidación del Fondo sale como firmada, en la misma transacción', async () => {
    const context = await team();
    const { organization, director, cosigner } = context;
    const { sponsorId } = await toFund(context, AUTO_DELIVERY_DAY);
    const signed = await requestFundPayout(db, SECRET, director, organization.id, { purpose: PURPOSE });
    await completeSignature(db, SECRET, director, await linkFor(director.userId));
    expect(await completeSignature(db, SECRET, cosigner, await linkFor(cosigner.userId))).toMatchObject({ status: 'SIGNED', complete: true });
    expect((await db.activityFundPayout.findUniqueOrThrow({ where: { id: signed.payoutId } })).status).toBe('PENDING_DOUBLE_CHECK');

    expect(await deliverFundAutomatically(db, mock, organization.id, DEPS)).toEqual({ status: 'EXECUTED', payoutId: signed.payoutId, replacedPayoutId: null, automatic: false });
    expect(await db.activityFundPayout.findUniqueOrThrow({ where: { id: signed.payoutId } })).toMatchObject({ status: 'EXECUTED', autoDeliveredAt: null, purpose: PURPOSE, requestedById: director.userId });
    expect(await db.activityFundPayout.count({ where: { organizationId: organization.id } })).toBe(1);
    expect(await db.auditLog.count({ where: { action: 'activity_fund.payout_approved', targetId: String(signed.payoutId) } })).toBe(1);
    expect(await templates(organization.id, 'activityFund.autoDelivered')).toHaveLength(0);
    expect(await templates(organization.id, 'activityFund.paid')).toHaveLength(2);
    expect(await fundOf(organization.id, sponsorId)).toBe(0);
  });

  it('si algo la impide no sale nada, la liquidación que esperaba firmas queda intacta y la consola lo ve como alerta crítica; resuelto, sale y la cierra', async () => {
    const context = await team();
    const { organization, director } = context;
    const { sponsorId } = await toFund(context, AUTO_DELIVERY_DAY);
    const pending = await requestFundPayout(db, SECRET, director, organization.id, { purpose: PURPOSE });
    await db.organization.update({ where: { id: organization.id }, data: { kybStatus: 'SUBMITTED' } });

    expect(await deliverFundAutomatically(db, mock, organization.id, DEPS)).toMatchObject({ status: 'BLOCKED', reason: 'KYB_NOT_VERIFIED' });
    expect(await db.activityFundPayout.findMany({ where: { organizationId: organization.id } })).toMatchObject([{ id: pending.payoutId, status: 'PENDING_DOUBLE_CHECK', purpose: PURPOSE, cancelReason: null }]);
    expect(await openChallenges({ fundPayoutId: pending.payoutId })).toBe(1);
    expect(await fundOf(organization.id, sponsorId)).toBe(25_000);
    expect(await templates(organization.id, 'activityFund.autoDelivered')).toHaveLength(0);

    const key = `AUTO_DELIVERY_BLOCKED:fund:${organization.id}`;
    const blocked = await runFundAutoDeliveries(db, provider, DEPS, new Date());
    expect(blocked.blocked).toBeGreaterThanOrEqual(1);
    expect(await alertOf(key)).toMatchObject({ type: 'AUTO_DELIVERY_BLOCKED', severity: 'CRITICAL', status: 'OPEN', organizationId: organization.id, targetType: 'Organization', detailJson: { reason: 'KYB_NOT_VERIFIED' } });

    // Otra entidad, suspendida por KORUM sin que nadie haya dejado liquidar su Fondo: tampoco sale.
    await db.organization.update({ where: { id: organization.id }, data: { kybStatus: 'VERIFIED' } });
    const { actor: superadmin } = await verifiedSuperadmin(db, new Date(), 'organization.suspend');
    const other = await team();
    const second = await toFund(other, AUTO_DELIVERY_DAY);
    await suspendEntity(db, superadmin, { organizationId: other.organization.id, reason: 'FRAUD', facts: 'Indicios de cobros fraudulentos en la entidad.' });
    expect(await deliverFundAutomatically(db, mock, other.organization.id, DEPS)).toMatchObject({ status: 'BLOCKED', reason: 'ENTITY_SUSPENDED' });
    expect(await fundOf(other.organization.id, second.sponsorId)).toBe(25_000);
    expect(await db.activityFundPayout.count({ where: { organizationId: other.organization.id } })).toBe(0);

    // Resuelto lo de la primera, la tarea diaria la entrega y cierra su alerta; la de la suspendida sigue abierta.
    const delivered = await runFundAutoDeliveries(db, provider, DEPS, new Date());
    expect(delivered.delivered).toBeGreaterThanOrEqual(1);
    expect(await fundOf(organization.id, sponsorId)).toBe(0);
    expect(await alertOf(key)).toMatchObject({ status: 'RESOLVED' });
    expect(await alertOf(`AUTO_DELIVERY_BLOCKED:fund:${other.organization.id}`)).toMatchObject({ status: 'OPEN', detailJson: { reason: 'ENTITY_SUSPENDED' } });

    // Si KORUM deja que la entidad suspendida liquide su Fondo (condiciones §15.2) y nadie lo hace, también le alcanza la entrega automática.
    const suspension = await db.organizationSuspension.findFirstOrThrow({ where: { organizationId: other.organization.id, initiativeId: null, liftedAt: null } });
    await releaseSuspendedFund(db, superadmin, { suspensionId: suspension.id });
    expect(await deliverFundAutomatically(db, mock, other.organization.id, DEPS)).toMatchObject({ status: 'EXECUTED', automatic: true });
    expect(await fundOf(other.organization.id, second.sponsorId)).toBe(0);
  });

  it('la tarea diaria: con PAYCOMET sin configurar, los Fondos se siguen vigilando (alerta y recordatorio del plazo) y la tarea falla para que se vea', async () => {
    const context = await team();
    const { organization } = context;
    const { sponsorId } = await toFund(context, AUTO_DELIVERY_DAY);
    await expect(creditPoolExpiryHandler({ db, now: new Date(), batchSize: 100, deps: brokenDeps() })).rejects.toThrow('PAYCOMET sin configurar');
    expect(await fundOf(organization.id, sponsorId)).toBe(25_000);
    expect(await alertOf(`ACTIVITY_FUND_WINDOW:${organization.id}`)).toMatchObject({ status: 'OPEN' });
    expect(await templates(organization.id, 'activityFund.reminder')).toHaveLength(2);
  });

  it('la puerta sin firmas solo se abre para una entrega automática en su día 85, en el servicio y en la base de datos; y una automática no se firma', async () => {
    const context = await team();
    const { organization, director } = context;
    const { sponsorId, contribution, age } = await toFund(context, 60);
    const split = { sponsorId, contributionId: contribution.id, amountCents: 25_000 };
    const automatic = { organizationId: organization.id, amountCents: 25_000, purpose: null, requestedById: null, autoDeliveredAt: new Date() };
    // La base no admite mezclas: una automática con destino o con quién la pidió, ni una normal sin ellos.
    await expect(db.activityFundPayout.create({ data: { ...automatic, purpose: PURPOSE } })).rejects.toThrow();
    await expect(db.activityFundPayout.create({ data: { ...automatic, requestedById: director.userId } })).rejects.toThrow();
    await expect(db.activityFundPayout.create({ data: { ...automatic, autoDeliveredAt: null } })).rejects.toThrow();
    // Ni una automática que nazca ya aprobada, ni fechada en el futuro para que su cobro parezca más antiguo.
    await expect(db.activityFundPayout.create({ data: { ...automatic, status: 'APPROVED', approvedAt: new Date(), destinationSplitId: 'x', splits: { create: [split] } } })).rejects.toThrow();
    await expect(db.activityFundPayout.create({ data: { ...automatic, autoDeliveredAt: new Date(Date.now() + 100 * DAY), splits: { create: [split] } } })).rejects.toThrow();

    // Una automática escrita a mano antes del día 85: ni el servicio ni la base la aprueban.
    const early = await db.activityFundPayout.create({ data: { ...automatic, splits: { create: [split] } } });
    await expect(inTransaction(db, (tx) => approveAutoFundInTx(tx, early.id, new Date()))).rejects.toMatchObject({ reason: 'AUTO_NOT_DUE' });
    await expect(db.$executeRawUnsafe(`UPDATE ${table('ActivityFundPayout')} SET "status" = 'APPROVED', "approvedAt" = now(), "destinationSplitId" = 'x' WHERE "id" = $1`, early.id)).rejects.toThrow(/día 85/);
    // Con el cobro ya en su día 85 pero devuelto, la base tampoco la abre: solo cuenta un cobro que sigue en pie.
    await expect(
      inTransaction(db, async (tx) => {
        await tx.$executeRawUnsafe(`UPDATE ${table('Contribution')} SET "status" = 'REFUNDED', "createdAt" = "createdAt" - interval '30 days' WHERE "id" = $1`, contribution.id);
        await tx.$executeRawUnsafe(`UPDATE ${table('ActivityFundPayout')} SET "status" = 'APPROVED', "approvedAt" = now(), "destinationSplitId" = 'x' WHERE "id" = $1`, early.id);
      })
    ).rejects.toThrow(/día 85/);
    // Su marca no se retoca, y tampoco se aprueba por el camino de las firmadas ni admite una firma.
    await expect(db.$executeRawUnsafe(`UPDATE ${table('ActivityFundPayout')} SET "autoDeliveredAt" = "autoDeliveredAt" - interval '30 days' WHERE "id" = $1`, early.id)).rejects.toThrow();
    await expect(approveFundPayout(db, early.id, SECRET)).rejects.toMatchObject({ reason: 'WRONG_STATUS' });
    await expect(requestSignature(db, SECRET, director, organization.id, { targetType: 'ACTIVITY_FUND_PAYOUT', fundPayoutId: early.id })).rejects.toBeInstanceOf(DoubleCheckNotAllowedError);
    expect(await fundOf(organization.id, sponsorId)).toBe(25_000);
    expect((await db.activityFundPayout.findUniqueOrThrow({ where: { id: early.id } })).status).toBe('PENDING_DOUBLE_CHECK');

    // Una liquidación pedida por la entidad no pasa por la puerta sin firmas, aunque su cobro esté en el día 85.
    await db.$executeRawUnsafe(`UPDATE ${table('ActivityFundPayout')} SET "status" = 'CANCELLED', "cancelledAt" = now(), "cancelReason" = 'WITHDRAWN' WHERE "id" = $1`, early.id);
    await age(AUTO_DELIVERY_DAY);
    const requested = await requestFundPayout(db, SECRET, director, organization.id, { purpose: PURPOSE });
    await expect(inTransaction(db, (tx) => approveAutoFundInTx(tx, requested.payoutId, new Date()))).rejects.toMatchObject({ reason: 'WRONG_STATUS' });
    expect(await fundOf(organization.id, sponsorId)).toBe(25_000);
  });
});
