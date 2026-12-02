import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getAccountBalance, getTrialBalance } from '@/core/finance/ledger.service';
import { createDonationIntent, DonationIntentError } from '@/core/checkout/donation-intent.service';
import { campaignExpiryHandler } from '@/core/jobs/handlers/campaign-expiry';
import { checkOverGoal } from '@/core/jobs/handlers/psp-reconciliation';
import type { JobDeps } from '@/core/jobs/job-types';
import { completeSignature } from '@/core/security/double-check.service';
import type { MemberRole } from '@/generated/prisma/enums';
import type { KorumPrismaClient } from '@/lib/prisma';
import { TenantAccessError, type SessionActor } from '@/repositories/tenant-guard';
import { closeCampaignEarly, EarlyCloseError } from '@/services/panel/campaign-early-close.service';
import { settleSignedCampaignPayout } from '@/services/payments/campaign-payout-settlement';
import { runSupporterBroadcasts } from '@/services/notifications/supporter-broadcast';
import { formatBankDateTime, MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { handlePaymentWebhook } from '@/services/payments/paycomet-webhook.service';
import { requestCampaignPayout } from '@/services/payouts/campaign-payout.service';
import { closeReachedNow, createInitiative, createOrganization, createTestClient, createUser, TEST_HMAC_SECRET, TEST_KEYRING, testJobDeps, uniqueId } from './test-database';

/**
 * Sprint 5.17b · campañas que superan la meta, contra PostgreSQL real (QA-PAY18 y QA-PAY21; decisiones 68, 79, 128, 129 y 131).
 *
 * Una campaña con presupuesto que llega a su meta sigue recaudando hasta su fecha, avisa una sola vez, deja de duplicar con la bolsa Matching 2x y guarda lo que
 * pasa de la meta con su pasarela; la entidad puede cerrarla antes con una firma; al liquidar, la reserva adicional paga la comisión de la campaña y la pasarela de
 * esos pagos, con su asiento y cuadrado al céntimo; los pagos se cierran 20 minutos antes y un cobro confirmado tras el cierre se devuelve entero.
 */

const secrets = { accountCode: 'KORUMOCK', terminal: '1', password: 'contraseña-de-integración-5-17b' };
const MINUTE = 60_000;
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

const actorFor = (userId: string, organizationId: string, role: MemberRole, secondFactor = true): Extract<SessionActor, { kind: 'user' }> => ({ kind: 'user', userId, isSuperadmin: false, memberships: [{ organizationId, role }], secondFactor });

async function team() {
  const organization = await createOrganization(db, { paycometSplitId: uniqueId('split'), kybStatus: 'VERIFIED' });
  created.push(organization.id);
  const director = await createUser(db, { twoFactorEnabled: true });
  const cosigner = await createUser(db, { twoFactorEnabled: true });
  await db.organizationMember.createMany({ data: [{ organizationId: organization.id, userId: director.id, role: 'DIRECTOR' }, { organizationId: organization.id, userId: cosigner.id, role: 'COSIGNER' }] });
  return { organization, director: actorFor(director.id, organization.id, 'DIRECTOR'), cosigner: actorFor(cosigner.id, organization.id, 'COSIGNER') };
}

const deliver = (kind: 'PAYMENT' | 'CHARGEBACK', order: string, amountCents: number, bankAt?: Date) => {
  const { rawBody, contentType } = mock.buildNotification({ kind, order, amountCents, ...(bankAt ? { bankDateTime: formatBankDateTime(bankAt) } : {}) });
  return handlePaymentWebhook(db, mock, rawBody, contentType, bankAt ?? new Date());
};

let sequence = 0;
/** Una donación pendiente (como la deja el pago al abrirse) y su confirmación por PAYCOMET. */
async function pending(organizationId: string, initiativeId: number, amountCents: number, guaranteeCents = 0, createdAt = new Date(Date.now() - (5_000 - (sequence += 1)) * MINUTE)) {
  const email = `${uniqueId('familia')}@pruebas.example`;
  return db.contribution.create({
    data: { organizationId, initiativeId, fiscalYear: 2026, type: 'DONATION', amountCents, guaranteeContributionCents: guaranteeCents, totalChargedCents: amountCents + guaranteeCents, paymentMethod: 'BIZUM', paycometOrder: uniqueId('ORD'), status: 'PENDING', guestEmail: email, canonicalEmail: email, createdAt }
  });
}
async function donate(organizationId: string, initiativeId: number, amountCents: number, guaranteeCents = 0) {
  const contribution = await pending(organizationId, initiativeId, amountCents, guaranteeCents);
  expect(await deliver('PAYMENT', contribution.paycometOrder!, contribution.totalChargedCents)).toEqual({ status: 200, outcome: 'PROCESSED' });
  return db.contribution.findUniqueOrThrow({ where: { id: contribution.id } });
}

/** Campaña de 300 € al 5 % (15 € de tramo y 9 € de pasarela dentro de la meta). */
const campaign = (organizationId: string, overrides: Parameters<typeof createInitiative>[2] = {}) =>
  createInitiative(db, organizationId, { status: 'FUNDRAISING', goalCents: 30_000, costMatCents: 25_000, costInstCents: 1_000, contingencyBps: 0, bracketRateAppliedBps: 500, bracketFeeCents: 1_500, gatewayFeeCents: 900, ...overrides });
const read = (id: number) => db.initiative.findUniqueOrThrow({ where: { id } });
const outbox = (organizationId: string, templateKey: string) => db.outboxMessage.findMany({ where: { organizationId, templateKey }, orderBy: { id: 'asc' } });

describe('QA-PAY18 · la campaña que llega a su meta sigue recaudando hasta su fecha', () => {
  it('sigue «Recaudando», avisa una vez a quienes firman y a quienes donaron, y guarda lo que pasa de la meta con su pasarela', async () => {
    const { organization } = await team();
    const initiative = await campaign(organization.id);
    for (let i = 0; i < 11; i += 1) await donate(organization.id, initiative.id, 2_500);
    expect(await read(initiative.id)).toMatchObject({ status: 'FUNDRAISING', raisedCents: 27_500, goalReachedAt: null, overGoalCents: 0 });

    // La que completa la meta justo: nada pasa de los 300 €.
    const crossing = await donate(organization.id, initiative.id, 2_500);
    expect(crossing).toMatchObject({ overGoalCents: 0, overGoalGatewayCents: 0 });
    let current = await read(initiative.id);
    expect(current).toMatchObject({ status: 'FUNDRAISING', stepIndex: initiative.stepIndex, raisedCents: 30_000, overGoalCents: 0 });
    expect(current.goalReachedAt).not.toBeNull();
    const reached = await donate(organization.id, initiative.id, 2_500, 180);
    // Entera por encima de la meta; su cobro de 26,80 € cuesta 0,36 € de pasarela y a la donación le tocan 0,34 € (la aportación voluntaria es de KORUM).
    expect(reached).toMatchObject({ overGoalCents: 2_500, overGoalGatewayCents: 34 });
    await donate(organization.id, initiative.id, 1_000);
    current = await read(initiative.id);
    expect(current).toMatchObject({ status: 'FUNDRAISING', raisedCents: 33_500, overGoalCents: 3_500, overGoalGatewayCents: 34 + 19, totalContributions: 14 });

    // Los avisos, una sola vez.
    const notices = await outbox(organization.id, 'initiative.goalReached');
    expect(notices).toHaveLength(2);
    expect(notices.every((notice) => (notice.payloadJson as { stillOpen?: boolean }).stillOpen === true)).toBe(true);
    expect(await db.supporterBroadcast.count({ where: { initiativeId: initiative.id, templateKey: 'initiative.goalReachedSupporter' } })).toBe(1);
    // «¡Lo hemos conseguido!» sale ya, con la campaña aún abierta (decisión 131): una vez por persona que donó.
    await runSupporterBroadcasts(db, { now: new Date(), batchSize: 50, hmacSecret: jobDeps.hmacSecret() });
    expect((await db.supporterBroadcast.findUniqueOrThrow({ where: { initiativeId_templateKey: { initiativeId: initiative.id, templateKey: 'initiative.goalReachedSupporter' } } })).completedAt).not.toBeNull();
    expect(await db.outboxMessage.count({ where: { organizationId: organization.id, templateKey: 'initiative.goalReachedSupporter' } })).toBe(14);
    expect(await db.auditLog.count({ where: { action: 'initiative.goal_surpassed', targetId: String(initiative.id) } })).toBe(1);
    // Sin cambio de estado: la campaña sigue recaudando.
    expect(await db.auditLog.count({ where: { action: 'initiative.status_changed', targetId: String(initiative.id) } })).toBe(0);
    expect((await getTrialBalance(db)).balanced).toBe(true);
    expect((await getAccountBalance(db, 'INITIATIVE_ESCROW', { organizationId: organization.id, initiativeId: initiative.id })).balanceCents).toBe(33_500);
  });

  it('la bolsa Matching 2x deja de duplicar al llegar a la meta: solo completa lo que falta', async () => {
    const { organization } = await team();
    const initiative = await campaign(organization.id, { goalCents: 10_000, matchingPoolTotalCents: 8_000, matchingPoolRemainingCents: 8_000 });
    const sponsor = await db.sponsor.create({
      data: { organizationId: organization.id, initiativeId: initiative.id, name: 'Comercio', cifEnc: null, contactPerson: 'Persona', phone: '600000000', email: 'c@pruebas.example', sector: 'Comercio', categoryLevel: 'PLATA', tierRank: 2, tierLabel: 'Plata', amountCents: 8_000, feeGeneratedCents: 1_200, isMatchingPool: true, promo: 'x', code: uniqueId('C'), status: 'APPROVED', expiresAt: new Date('2027-01-01') }
    });
    await db.ledgerJournal.create({
      data: {
        idempotencyKey: uniqueId('pool'),
        kind: 'PAYIN_SPONSOR',
        description: 'Bolsa',
        organizationId: organization.id,
        initiativeId: initiative.id,
        entries: { create: [{ account: 'PSP_CLEARING', direction: 'DEBIT', amountCents: 8_000, organizationId: organization.id }, { account: 'MATCHING_POOL', direction: 'CREDIT', amountCents: 8_000, organizationId: organization.id, initiativeId: initiative.id, sponsorId: sponsor.id }] }
      }
    });
    await donate(organization.id, initiative.id, 3_000);
    expect(await read(initiative.id)).toMatchObject({ raisedCents: 6_000, matchingPoolRemainingCents: 5_000 });
    // Faltan 40 €: una de 30 € deja 90 € y la bolsa solo pone los 10 € que faltan.
    const filling = await donate(organization.id, initiative.id, 3_000);
    expect(filling.matchedBonusCents).toBe(1_000);
    expect(await read(initiative.id)).toMatchObject({ status: 'FUNDRAISING', raisedCents: 10_000, matchingPoolRemainingCents: 4_000, overGoalCents: 0 });
    // Con la meta cumplida ya no duplica nada: la siguiente suma sola y va entera a la reserva adicional.
    const after = await donate(organization.id, initiative.id, 2_000);
    expect(after).toMatchObject({ matchedBonusCents: 0, overGoalCents: 2_000 });
    expect(await read(initiative.id)).toMatchObject({ raisedCents: 12_000, matchingPoolRemainingCents: 4_000 });
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });
});

describe('QA-PAY18 · la entidad cierra antes de tiempo con una firma', () => {
  it('solo quien firma, con su segundo factor, con la meta cumplida y sin suspensión; queda en la auditoría y ya no admite pagos', async () => {
    const { organization, director, cosigner } = await team();
    const initiative = await campaign(organization.id, { goalCents: 5_000 });
    // Sin la meta: no se cierra así.
    await donate(organization.id, initiative.id, 2_500);
    await expect(closeCampaignEarly(db, director, organization.id, { initiativeId: initiative.id })).rejects.toMatchObject({ reason: 'GOAL_NOT_MET' });
    await donate(organization.id, initiative.id, 2_500);
    // Un pago abierto antes del cierre que el banco confirmará después.
    const inFlight = await pending(organization.id, initiative.id, 2_000, 0, new Date(Date.now() - MINUTE));

    // Sin segundo factor, una cuenta de portería u otra entidad: no.
    await expect(closeCampaignEarly(db, actorFor(director.userId, organization.id, 'DIRECTOR', false), organization.id, { initiativeId: initiative.id })).rejects.toBeInstanceOf(TenantAccessError);
    const gatekeeper = await createUser(db, { twoFactorEnabled: true });
    await db.organizationMember.create({ data: { organizationId: organization.id, userId: gatekeeper.id, role: 'GATEKEEPER' } });
    await expect(closeCampaignEarly(db, actorFor(gatekeeper.id, organization.id, 'GATEKEEPER'), organization.id, { initiativeId: initiative.id })).rejects.toBeInstanceOf(TenantAccessError);
    const other = await team();
    await expect(closeCampaignEarly(db, other.director, other.organization.id, { initiativeId: initiative.id })).rejects.toMatchObject({ reason: 'NOT_FOUND' });
    await expect(closeCampaignEarly(db, director, organization.id, { initiativeId: initiative.id, extra: 1 })).rejects.toBeInstanceOf(EarlyCloseError);

    const receipt = await closeCampaignEarly(db, cosigner, organization.id, { initiativeId: initiative.id });
    expect(receipt.initiativeId).toBe(initiative.id);
    const closed = await read(initiative.id);
    expect(closed).toMatchObject({ status: 'GOAL_REACHED', stepIndex: 5, closedEarlyById: cosigner.userId });
    expect(closed.closedEarlyAt).not.toBeNull();
    expect(await db.auditLog.findFirst({ where: { action: 'initiative.closed_early', targetId: String(initiative.id), actorUserId: cosigner.userId } })).not.toBeNull();
    const change = await db.auditLog.findFirstOrThrow({ where: { action: 'initiative.status_changed', targetId: String(initiative.id) } });
    expect(change.metadataJson).toMatchObject({ from: 'FUNDRAISING', to: 'GOAL_REACHED', reason: 'CLOSED_EARLY_BY_ENTITY' });
    const closedNotices = (await outbox(organization.id, 'initiative.goalReached')).filter((notice) => (notice.payloadJson as { closedEarly?: boolean }).closedEarly === true);
    expect(closedNotices).toHaveLength(2);
    // Repetirlo no hace nada.
    await expect(closeCampaignEarly(db, director, organization.id, { initiativeId: initiative.id })).rejects.toMatchObject({ reason: 'WRONG_STATUS' });

    // Ningún pago nuevo...
    await expect(createDonationIntent(db, { organizationId: organization.id, initiativeId: initiative.id, amountCents: 1_000, guaranteeCents: 0, buyer: { guestEmail: 'tarde@pruebas.example' }, groupName: null, fiscal: null, method: 'BIZUM', locale: 'es' }, { keyring: TEST_KEYRING, hmacSecret: TEST_HMAC_SECRET })).rejects.toMatchObject({ reason: 'NOT_OPEN' });
    // ... y el que estaba en curso se devuelve entero.
    // La hora del banco va en segundos: se confirma un par de segundos después del cierre.
    expect(await deliver('PAYMENT', inFlight.paycometOrder!, 2_000, new Date(Date.now() + 2_000))).toEqual({ status: 200, outcome: 'PROCESSED' });
    expect(await db.contribution.findUniqueOrThrow({ where: { id: inFlight.id } })).toMatchObject({ status: 'REFUND_PENDING', overGoalCents: 0 });
    expect(await read(initiative.id)).toMatchObject({ raisedCents: 5_000, status: 'GOAL_REACHED' });
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it('con la entidad suspendida no se puede cerrar', async () => {
    const { organization, director } = await team();
    const initiative = await campaign(organization.id, { goalCents: 2_500 });
    await donate(organization.id, initiative.id, 2_500);
    await db.organizationSuspension.create({ data: { organizationId: organization.id, reason: 'KYB_DOCUMENTS', facts: 'Falta un documento del titular (prueba del 5.17b).', hidesPublic: false, createdById: director.userId } });
    await expect(closeCampaignEarly(db, director, organization.id, { initiativeId: initiative.id })).rejects.toMatchObject({ reason: 'ENTITY_SUSPENDED' });
    expect((await read(initiative.id)).status).toBe('FUNDRAISING');
  });

  it('un contracargo que la baja de la meta la reabre hasta su fecha, sin el cierre anticipado y sin repetir los avisos', async () => {
    const { organization, director } = await team();
    const initiative = await campaign(organization.id, { goalCents: 5_000 });
    const first = await donate(organization.id, initiative.id, 2_500);
    await donate(organization.id, initiative.id, 2_500);
    const extra = await donate(organization.id, initiative.id, 1_000);
    expect(extra.overGoalCents).toBe(1_000);
    await closeCampaignEarly(db, director, organization.id, { initiativeId: initiative.id });
    // El contracargo de la donación de 10 € por encima de la meta: sale de la reserva adicional, y la campaña sigue cerrada con la meta cumplida.
    await deliver('CHARGEBACK', extra.paycometOrder!, 1_000);
    expect(await read(initiative.id)).toMatchObject({ status: 'GOAL_REACHED', raisedCents: 5_000, overGoalCents: 0, overGoalGatewayCents: 0 });
    // Otro que la baja de la meta: vuelve a recaudar y el cierre anticipado se borra.
    await deliver('CHARGEBACK', first.paycometOrder!, 2_500);
    expect(await read(initiative.id)).toMatchObject({ status: 'FUNDRAISING', raisedCents: 2_500, closedEarlyAt: null, closedEarlyById: null });
    await donate(organization.id, initiative.id, 2_500);
    expect((await read(initiative.id)).status).toBe('FUNDRAISING');
    expect((await outbox(organization.id, 'initiative.goalReached')).filter((notice) => (notice.payloadJson as { stillOpen?: boolean }).stillOpen === true)).toHaveLength(2);
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });
});

describe('QA-PAY18 · al llegar su fecha pasa a liquidable y la liquidación descuenta la comisión y la pasarela de lo recaudado de más', () => {
  it('la tarea de vencimiento la cierra con la meta conseguida y la liquidación cuadra al céntimo con su asiento', async () => {
    const context = await team();
    const { organization } = context;
    const initiative = await campaign(organization.id, { goalCents: 5_000, bracketFeeCents: 250, gatewayFeeCents: 100 });
    await donate(organization.id, initiative.id, 2_500);
    await donate(organization.id, initiative.id, 2_500);
    // 50 € de más en dos donaciones de 25 € (0,34 € de pasarela cada una).
    await donate(organization.id, initiative.id, 2_500);
    await donate(organization.id, initiative.id, 2_500);
    await db.initiative.update({ where: { id: initiative.id }, data: { closesAt: new Date(Date.now() - MINUTE) } });
    await campaignExpiryHandler({ db, now: new Date(), batchSize: 50, deps: jobDeps });
    const closed = await read(initiative.id);
    expect(closed).toMatchObject({ status: 'GOAL_REACHED', closedEarlyAt: null, raisedCents: 10_000, overGoalCents: 5_000, overGoalGatewayCents: 68 });
    expect((await db.auditLog.findFirstOrThrow({ where: { action: 'initiative.status_changed', targetId: String(initiative.id) } })).metadataJson).toMatchObject({ reason: 'DEADLINE_WITH_GOAL' });
    expect((await outbox(organization.id, 'initiative.goalReached')).filter((notice) => (notice.payloadJson as { closedEarly?: boolean }).closedEarly === false)).toHaveLength(2);

    const invoice = await db.fileAsset.create({
      data: { bucket: 'korum-private', objectKey: `tests/${uniqueId('factura')}.pdf`, visibility: 'PRIVATE', purpose: 'PROVIDER_INVOICE', mimeType: 'application/pdf', sizeBytes: 2_000, sha256: uniqueId('sha').padEnd(64, '0').slice(0, 64), organizationId: organization.id }
    });
    const { payoutId } = await requestCampaignPayout(db, { secret: TEST_HMAC_SECRET }, context.director, organization.id, { initiativeId: initiative.id, invoiceFileId: invoice.id, purposeConfirmed: true });
    // Comisión: 2,50 € de tramo + 5 % de 50 € = 5,00 €. Pasarela: 1,00 € de la meta + 0,68 € de lo de más. Neto: 100 − 5 − 1,68 = 93,32 €.
    expect(await db.escrowPayout.findUniqueOrThrow({ where: { id: payoutId } })).toMatchObject({ korumFeeSettledCents: 500, netPaidCents: 9_332 });
    const link = async (userId: string) => (await db.outboxMessage.findFirstOrThrow({ where: { templateKey: 'doubleCheck.pending', userId }, orderBy: { id: 'desc' } })).payloadJson as { token: string; otp: string };
    expect(await completeSignature(db, TEST_HMAC_SECRET, context.director, await link(context.director.userId))).toMatchObject({ status: 'SIGNED' });
    expect(await completeSignature(db, TEST_HMAC_SECRET, context.cosigner, await link(context.cosigner.userId))).toMatchObject({ status: 'SIGNED', complete: true });
    expect(await settleSignedCampaignPayout(db, async () => mock, payoutId, { secret: TEST_HMAC_SECRET })).toEqual({ status: 'EXECUTED' });

    const approval = await db.ledgerJournal.findFirstOrThrow({ where: { payoutId, kind: 'PAYOUT_APPROVAL' }, include: { entries: true } });
    const line = (account: string) => approval.entries.filter((entry) => entry.account === account).reduce((sum, entry) => sum + entry.amountCents, 0);
    expect(line('INITIATIVE_ESCROW')).toBe(10_000);
    expect(line('ORG_PAYABLE')).toBe(9_332);
    // Lo que retiene KORUM no cambia (5,00 € de comisión y 1,68 € de pasarela), pero cada importe lleva el IVA dentro (Sprint 5.20a):
    // 500 = 413 de ingreso + 87 de cuota; 168 = 139 de pasarela recuperada + 29 de cuota, que asume KORUM (decisión 161).
    expect(line('KORUM_REVENUE_BRACKET')).toBe(413);
    expect(line('GATEWAY_FEES_RECOVERED')).toBe(139);
    expect(line('TAX_PAYABLE_VAT')).toBe(87 + 29);
    expect(line('KORUM_REVENUE_BRACKET') + line('GATEWAY_FEES_RECOVERED') + line('TAX_PAYABLE_VAT')).toBe(500 + 168);
    expect((await getAccountBalance(db, 'INITIATIVE_ESCROW', { organizationId: organization.id, initiativeId: initiative.id })).balanceCents).toBe(0);
    expect((await getTrialBalance(db)).balanced).toBe(true);
    expect((await read(initiative.id)).status).toBe('CLOSED');
  });
});

describe('QA-PAY21 · los pagos se cierran 20 minutos antes y un cobro confirmado tras el cierre se devuelve entero', () => {
  it('a 21 minutos se abre el pago; a 19, no; el que el banco confirma con la campaña ya cerrada se devuelve', async () => {
    const { organization } = await team();
    const closesAt = new Date(Date.now() + 30 * MINUTE);
    const initiative = await campaign(organization.id, { closesAt });
    const intent = (now: Date) => createDonationIntent(db, { organizationId: organization.id, initiativeId: initiative.id, amountCents: 1_000, guaranteeCents: 0, buyer: { guestEmail: 'familia@pruebas.example' }, groupName: null, fiscal: null, method: 'BIZUM', locale: 'es' }, { keyring: TEST_KEYRING, hmacSecret: TEST_HMAC_SECRET }, now);
    const opened = await intent(new Date(closesAt.getTime() - 21 * MINUTE));
    await expect(intent(new Date(closesAt.getTime() - 19 * MINUTE))).rejects.toBeInstanceOf(DonationIntentError);

    // El banco confirma un minuto después del cierre: el dinero entró, así que se asienta y se devuelve entero; no suma a la campaña.
    const order = (await db.contribution.findUniqueOrThrow({ where: { id: opened.contributionId } })).paycometOrder!;
    expect(await deliver('PAYMENT', order, 1_000, new Date(closesAt.getTime() + MINUTE))).toEqual({ status: 200, outcome: 'PROCESSED' });
    expect(await db.contribution.findUniqueOrThrow({ where: { id: opened.contributionId } })).toMatchObject({ status: 'REFUND_PENDING' });
    expect(await read(initiative.id)).toMatchObject({ raisedCents: 0, totalContributions: 0 });

    // Uno confirmado por el banco antes del cierre, aunque el aviso llegue tarde, cuenta.
    const onTime = await pending(organization.id, initiative.id, 1_000, 0, new Date(closesAt.getTime() - 25 * MINUTE));
    expect(await deliver('PAYMENT', onTime.paycometOrder!, 1_000, new Date(closesAt.getTime() - 2 * MINUTE))).toEqual({ status: 200, outcome: 'PROCESSED' });
    expect(await db.contribution.findUniqueOrThrow({ where: { id: onTime.id } })).toMatchObject({ status: 'COMPLETED' });
    expect((await read(initiative.id)).raisedCents).toBe(1_000);
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });
});

describe('Conciliación diaria · las cifras de lo recaudado de más cuadran con sus donaciones', () => {
  it('una caché que no suma lo de sus donaciones abre una alerta crítica, y se cierra sola al cuadrar', async () => {
    const { organization } = await team();
    const initiative = await campaign(organization.id, { goalCents: 2_500 });
    await donate(organization.id, initiative.id, 2_500);
    await donate(organization.id, initiative.id, 2_500);
    const dedupeKey = `RECONCILIATION_MISMATCH:OVER_GOAL:${initiative.id}`;
    await checkOverGoal(db, new Date());
    expect(await db.opsAlert.findFirst({ where: { dedupeKey, status: 'OPEN' } })).toBeNull();
    await db.initiative.update({ where: { id: initiative.id }, data: { overGoalCents: { increment: 1 } } });
    await checkOverGoal(db, new Date());
    expect((await db.opsAlert.findFirstOrThrow({ where: { dedupeKey, status: 'OPEN' } })).detailJson).toMatchObject({ kind: 'OVER_GOAL_MISMATCH', cachedCents: 2_501, contributionsCents: 2_500 });
    await db.initiative.update({ where: { id: initiative.id }, data: { overGoalCents: { decrement: 1 } } });
    await checkOverGoal(db, new Date());
    expect(await db.opsAlert.findFirst({ where: { dedupeKey, status: 'OPEN' } })).toBeNull();
    // También cerrada y sin liquidar, que es cuando la liquidación usa esas cifras (auditoría financiera del 5.17b, H3).
    await closeReachedNow(db, initiative.id);
    await db.initiative.update({ where: { id: initiative.id }, data: { overGoalGatewayCents: { increment: 1 } } });
    await checkOverGoal(db, new Date());
    expect((await db.opsAlert.findFirstOrThrow({ where: { dedupeKey, status: 'OPEN' } })).detailJson).toMatchObject({ kind: 'OVER_GOAL_MISMATCH', cachedGatewayCents: 35, contributionsGatewayCents: 34 });
    await db.initiative.update({ where: { id: initiative.id }, data: { overGoalGatewayCents: { decrement: 1 } } });
    await checkOverGoal(db, new Date());
    expect(await db.opsAlert.findFirst({ where: { dedupeKey, status: 'OPEN' } })).toBeNull();
  });
});
