import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getAccountBalance } from '@/core/finance/ledger.service';
import { massRefundHandler } from '@/core/jobs/handlers/mass-refund';
import type { JobDeps } from '@/core/jobs/job-types';
import { completeSignature } from '@/core/security/double-check.service';
import type { MemberRole } from '@/generated/prisma/enums';
import type { KorumPrismaClient } from '@/lib/prisma';
import { authorizeTenant, type SessionActor } from '@/repositories/tenant-guard';
import { loadBiSnapshot } from '@/services/admin/bi-snapshot';
import { decideSuspendedFunds, releaseSuspendedFund, suspendEntity } from '@/services/admin/entity-standing.service';
import { settleSignedCampaignPayout } from '@/services/payments/campaign-payout-settlement';
import { MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { handlePaymentWebhook } from '@/services/payments/paycomet-webhook.service';
import { approvePayout, executeApprovedPayout } from '@/services/payments/split-transfer.service';
import { requestCampaignPayout } from '@/services/payouts/campaign-payout.service';
import { closeReachedNow, createInitiative, createOrganization, createTestClient, createUser, TEST_HMAC_SECRET, testJobDeps, uniqueId, verifiedSuperadmin, openedPayload } from './test-database';

/**
 * Sprint 5.10d · el dinero de una entidad suspendida contra PostgreSQL real, con cobros de verdad del simulador (auditoría financiera del 5.10d, H10; decisiones 97 y
 * 100): una campaña conseguida y suspendida se devuelve entera por `MASS_REFUND` sin dejar nada en su hucha; sin liberar no se pide, no se aprueba ni se envía su
 * liquidación; liberada, se liquida con las firmas de siempre y solo a la cuenta de la entidad; una liquidación aprobada antes de la suspensión solo sale si se
 * libera; y el Fondo de actividades solo se pide si el Super-Admin lo deja.
 */

const secrets = { accountCode: 'KORUMOCK', terminal: '1', password: 'contraseña-de-integración-suspensiones' };
const SECRET = TEST_HMAC_SECRET;
let db: KorumPrismaClient;
let mock: MockPaycometProvider;
let jobDeps: JobDeps;
const created: string[] = [];

beforeAll(async () => {
  db = createTestClient();
  mock = new MockPaycometProvider({ secrets });
  jobDeps = { paymentProvider: async () => mock, invoicingProvider: () => { throw new Error('sin facturación'); }, refundOriginalIp: async () => '10.0.0.1', ...testJobDeps() };
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
});

afterAll(async () => {
  await db.outboxMessage.deleteMany({ where: { organizationId: { in: created }, status: 'PENDING' } });
  await db.$disconnect();
});

const actorFor = (userId: string, memberships: Array<{ organizationId: string; role: MemberRole }>): Extract<SessionActor, { kind: 'user' }> => ({ kind: 'user', userId, isSuperadmin: false, memberships, secondFactor: true });
const deps = { secret: SECRET };
const settleDeps = { secret: SECRET };

async function team() {
  const organization = await createOrganization(db, { paycometSplitId: uniqueId('split'), kybStatus: 'VERIFIED' });
  created.push(organization.id);
  const [director, cosigner] = await Promise.all([createUser(db, { twoFactorEnabled: true }), createUser(db, { twoFactorEnabled: true })]);
  await db.organizationMember.createMany({ data: [{ organizationId: organization.id, userId: director.id, role: 'DIRECTOR' }, { organizationId: organization.id, userId: cosigner.id, role: 'COSIGNER' }] });
  return { organization, director: actorFor(director.id, [{ organizationId: organization.id, role: 'DIRECTOR' }]), cosigner: actorFor(cosigner.id, [{ organizationId: organization.id, role: 'COSIGNER' }]) };
}

let sequence = 0;
async function paid(organizationId: string, initiativeId: number, amountCents: number) {
  sequence += 1;
  const contribution = await db.contribution.create({
    data: {
      organizationId,
      initiativeId,
      fiscalYear: 2026,
      type: 'DONATION',
      amountCents,
      guaranteeContributionCents: 0,
      totalChargedCents: amountCents,
      paymentMethod: 'BIZUM',
      paycometOrder: uniqueId('ORD'),
      status: 'PENDING',
      guestEmail: `${uniqueId('familia')}@pruebas.example`,
      createdAt: new Date(Date.now() - (1_000 - sequence) * 60_000)
    }
  });
  const { rawBody, contentType } = mock.buildNotification({ kind: 'PAYMENT', order: contribution.paycometOrder!, amountCents });
  expect(await handlePaymentWebhook(db, mock, rawBody, contentType)).toEqual({ status: 200, outcome: 'PROCESSED' });
}

/**
 * Campaña de presupuesto conseguida con tres cobros de verdad: meta = lo donado, comisión de tramo 200 y pasarela 100. Con la meta cumplida sigue recaudando
 * hasta su fecha (Sprint 5.17b): se cierra ya, como su fecha, para que quede conseguida y liquidable.
 */
async function reached(organizationId: string) {
  const initiative = await createInitiative(db, organizationId, { status: 'FUNDRAISING', goalCents: 3_000, bracketFeeCents: 200, gatewayFeeCents: 100 });
  for (let i = 0; i < 3; i += 1) await paid(organizationId, initiative.id, 1_000);
  await closeReachedNow(db, initiative.id);
  expect((await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).status).toBe('GOAL_REACHED');
  return initiative;
}

async function invoiceOf(organizationId: string) {
  return db.fileAsset.create({
    data: { bucket: 'korum-private', objectKey: `tests/${uniqueId('factura')}.pdf`, visibility: 'PRIVATE', purpose: 'PROVIDER_INVOICE', mimeType: 'application/pdf', sizeBytes: 2_000, sha256: uniqueId('sha').padEnd(64, '0').slice(0, 64), organizationId }
  });
}

async function linkFor(userId: string) {
  const message = await db.outboxMessage.findFirstOrThrow({ where: { templateKey: 'doubleCheck.pending', userId }, orderBy: { id: 'desc' } });
  return openedPayload(message) as { token: string; otp: string };
}

async function runMassRefund(now: Date) {
  for (let round = 0; round < 20; round += 1) {
    const result = await massRefundHandler({ db, now, batchSize: 50, deps: jobDeps });
    if (!result.hasMore || result.processed === 0) return;
  }
}

const suspend = async (organizationId: string, actor: Awaited<ReturnType<typeof verifiedSuperadmin>>['actor']) => {
  await suspendEntity(db, actor, { organizationId, reason: 'FRAUD', facts: 'Cobros que sus titulares no reconocen en varias campañas.' });
  return db.organizationSuspension.findFirstOrThrow({ where: { organizationId, liftedAt: null } });
};

describe('el dinero de una entidad suspendida (decisión 97)', () => {
  it('devolver una campaña conseguida: MASS_REFUND devuelve todo y la hucha queda a cero', async () => {
    const { organization } = await team();
    const initiative = await reached(organization.id);
    const { actor } = await verifiedSuperadmin(db, new Date(), 'organization.suspend');
    const suspension = await suspend(organization.id, actor);
    await decideSuspendedFunds(db, actor, { suspensionId: suspension.id, initiativeId: initiative.id, choice: 'REFUND' });
    expect((await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).status).toBe('REFUNDING');
    await runMassRefund(new Date());
    expect((await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).status).toBe('REFUNDED');
    expect((await getAccountBalance(db, 'INITIATIVE_ESCROW', { organizationId: organization.id, initiativeId: initiative.id })).balanceCents).toBe(0);
    expect(await db.contribution.count({ where: { initiativeId: initiative.id, type: 'DONATION', status: 'REFUNDED' } })).toBe(3);
  });

  it('la campaña con presupuesto que KORUM devuelve no enciende el 🚨 ni ofrece «Ajustar precios»: su pérdida es una decisión de KORUM (decisión 241, N117)', async () => {
    const { organization } = await team();
    const initiative = await reached(organization.id);
    const { actor } = await verifiedSuperadmin(db, new Date(), 'organization.suspend');
    const suspension = await suspend(organization.id, actor);
    await decideSuspendedFunds(db, actor, { suspensionId: suspension.id, initiativeId: initiative.id, choice: 'REFUND' });
    const rowOf = async () => (await loadBiSnapshot(db, { organizationId: organization.id })).initiatives.find((row) => row.id === initiative.id)!;
    // En devolución (lo marca su auditoría) y ya devuelta (también sus cobros, con la causa KORUM_SUSPENSION): la pasarela pagada la deja en negativo, sin aviso.
    expect(await rowOf()).toMatchObject({ status: 'REFUNDING', isNegativeReturnAlert: false, tariffFixApplies: false });
    await runMassRefund(new Date());
    expect(await db.contribution.count({ where: { initiativeId: initiative.id, refundCause: 'KORUM_SUSPENSION' } })).toBe(3);
    const row = await rowOf();
    expect(row).toMatchObject({ status: 'REFUNDED', isNegativeReturnAlert: false, tariffFixApplies: false });
    // Las cifras no cambian: el neto sigue diciendo lo que costó (la pasarela de los tres cobros).
    expect(row.pricingNetCents).toBeLessThan(0);
    expect(row.netRevenueCents).toBe(row.pricingNetCents);
  });

  it('sin liberar no se pide la liquidación; liberada, se liquida con las firmas de siempre y solo a la cuenta de la entidad', async () => {
    const context = await team();
    const { organization, director, cosigner } = context;
    const initiative = await reached(organization.id);
    const invoice = await invoiceOf(organization.id);
    const { actor } = await verifiedSuperadmin(db, new Date(), 'organization.suspend');
    const suspension = await suspend(organization.id, actor);
    const request = { initiativeId: initiative.id, invoiceFileId: invoice.id, purposeConfirmed: true };
    await expect(requestCampaignPayout(db, deps, director, organization.id, request)).rejects.toMatchObject({ reason: 'ENTITY_SUSPENDED' });

    await decideSuspendedFunds(db, actor, { suspensionId: suspension.id, initiativeId: initiative.id, choice: 'RELEASE' });
    // Liberada, se liquida solo a la cuenta verificada de la entidad: desde el Sprint 5.19 no existe otro destino que pedir (decisión 36).
    await expect(requestCampaignPayout(db, deps, director, organization.id, { ...request, destination: 'PROVIDER' })).rejects.toMatchObject({ reason: 'INVALID_INPUT' });
    const { payoutId } = await requestCampaignPayout(db, deps, director, organization.id, request);
    expect(await completeSignature(db, SECRET, director, await linkFor(director.userId))).toMatchObject({ status: 'SIGNED' });
    expect(await completeSignature(db, SECRET, cosigner, await linkFor(cosigner.userId))).toMatchObject({ status: 'SIGNED', complete: true });
    expect(await settleSignedCampaignPayout(db, async () => mock, payoutId, settleDeps)).toMatchObject({ status: 'EXECUTED' });
  });

  it('una liquidación aprobada antes de suspender no sale hasta que se libera; devolverla ya no se puede', async () => {
    const context = await team();
    const { organization, director, cosigner } = context;
    const initiative = await reached(organization.id);
    const { payoutId } = await requestCampaignPayout(db, deps, director, organization.id, { initiativeId: initiative.id, invoiceFileId: (await invoiceOf(organization.id)).id, purposeConfirmed: true });
    await completeSignature(db, SECRET, director, await linkFor(director.userId));
    await completeSignature(db, SECRET, cosigner, await linkFor(cosigner.userId));
    await approvePayout(db, payoutId, SECRET);
    expect((await db.escrowPayout.findUniqueOrThrow({ where: { id: payoutId } })).status).toBe('APPROVED');

    const { actor } = await verifiedSuperadmin(db, new Date(), 'organization.suspend');
    const suspension = await suspend(organization.id, actor);
    await expect(executeApprovedPayout(db, mock, payoutId)).rejects.toMatchObject({ code: 'ENTITY_SUSPENDED' });
    await expect(decideSuspendedFunds(db, actor, { suspensionId: suspension.id, initiativeId: initiative.id, choice: 'REFUND' })).rejects.toMatchObject({ reason: 'ALREADY_SETTLED' });
    await decideSuspendedFunds(db, actor, { suspensionId: suspension.id, initiativeId: initiative.id, choice: 'RELEASE' });
    expect((await executeApprovedPayout(db, mock, payoutId)).status).toBe('EXECUTED');
  });

  it('el Fondo de actividades solo se pide si el Super-Admin lo deja (decisión 100)', async () => {
    const { organization, director } = await team();
    const { actor } = await verifiedSuperadmin(db, new Date(), 'organization.suspend');
    const suspension = await suspend(organization.id, actor);
    const guard = () => authorizeTenant(db, director, organization.id, { roles: ['DIRECTOR', 'COSIGNER'], action: 'activity_fund.request', targetType: 'Organization' });
    await expect(guard()).rejects.toMatchObject({ reason: 'ENTITY_SUSPENDED' });
    await releaseSuspendedFund(db, actor, { suspensionId: suspension.id });
    await expect(guard()).resolves.toMatchObject({ allowed: true });
    await expect(releaseSuspendedFund(db, actor, { suspensionId: suspension.id })).rejects.toMatchObject({ reason: 'ALREADY_RELEASED' });
    // Lo demás sigue suspendido.
    await expect(authorizeTenant(db, director, organization.id, { roles: ['DIRECTOR'], action: 'studio.publish', targetType: 'Organization' })).rejects.toMatchObject({ reason: 'ENTITY_SUSPENDED' });
  });
});
