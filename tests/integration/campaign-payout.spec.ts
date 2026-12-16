import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getAccountBalance, getTrialBalance } from '@/core/finance/ledger.service';
import { CampaignPayoutError } from '@/core/payouts/campaign-payout-rules';
import { createKeyring, CRYPTO_CONTEXT, openValue, sealValue } from '@/core/security/crypto';
import { completeSignature, DoubleCheckNotAllowedError } from '@/core/security/double-check.service';
import { rotateEncryptedData } from '@/core/security/key-rotation';
import { computeSignatureHash, payoutDigestFor } from '@/core/security/signature-hash';
import type { MemberRole } from '@/generated/prisma/enums';
import type { KorumPrismaClient } from '@/lib/prisma';
import { ResourceNotFoundError, TenantAccessError, type SessionActor } from '@/repositories/tenant-guard';
import { loadCampaignPayouts } from '@/services/panel/campaign-payouts-data';
import { loadTodayTasks } from '@/services/panel/today-tasks.service';
import { replanBlockedSplits, resumeCampaignPayouts, settleSignedCampaignPayout } from '@/services/payments/campaign-payout-settlement';
import { MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { handlePaymentWebhook } from '@/services/payments/paycomet-webhook.service';
import type { PaymentProvider } from '@/services/payments/payment-provider';
import { resolveUnknownSplit } from '@/services/payments/payout-splits';
import { approvePayout, executeApprovedPayout } from '@/services/payments/split-transfer.service';
import { requestCampaignPayout, requestPayoutSignature } from '@/services/payouts/campaign-payout.service';
import { deliverCampaignAutomatically } from '@/services/payouts/auto-delivery';
import { openPayoutInvoice, uploadPayoutInvoice } from '@/services/payouts/payout-invoice.service';
import { MemoryStorage } from '@/services/storage/memory-storage';
import { closeReachedNow, createInitiative, createOrganization, createTestClient, createUser, TEST_HMAC_SECRET, TEST_KEYRING, uniqueId, verifiedSuperadmin, openedPayload } from './test-database';
import { createLegacyPayout } from './payout-fixtures';

/**
 * Sprint 4.4a · Liquidación de una campaña conseguida contra PostgreSQL real (QA-S03): pedirla exige la meta y quien firma; las dos firmas la aprueban y
 * PAYCOMET reparte cobro a cobro; la campaña se cierra y se avisa. También: cambiarla mientras espera, un cobro o un contracargo que descuadran las cifras, la
 * replanificación de repartos bloqueados, la tarea diaria, el aislamiento, las defensas de la base y la rotación de claves.
 *
 * Sprint 5.19 (QA-PAY14, QA-SEC14; decisiones 36, 37, 149 y 151): el dinero va solo a la cuenta de la entidad (una liquidación antigua hacia un proveedor ya no
 * se firma, ni se aprueba, ni se envía), el justificante es opcional, quien la pide confirma el destino del dinero y, con firma única, la liberación se avisa
 * al email general de la entidad si lo tiene.
 */

const secrets = { accountCode: 'KORUMOCK', terminal: '1', password: 'contraseña-de-integración-liquidaciones' };
const SECRET = TEST_HMAC_SECRET;
const IBAN = 'ES9121000418450200051332';
let db: KorumPrismaClient;
let mock: MockPaycometProvider;
const storage = new MemoryStorage();
const ROLLBACK = new Error('deshacer la rotación: la base de pruebas se comparte');
const created: string[] = [];

beforeAll(async () => {
  db = createTestClient();
  mock = new MockPaycometProvider({ secrets });
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
});

afterAll(async () => {
  await db.outboxMessage.deleteMany({ where: { organizationId: { in: created }, status: 'PENDING' } });
  await db.$disconnect();
});

const actorFor = (userId: string, memberships: Array<{ organizationId: string; role: MemberRole }>, secondFactor = true): Extract<SessionActor, { kind: 'user' }> => ({ kind: 'user', userId, isSuperadmin: false, memberships, secondFactor });
const deps = () => ({ secret: SECRET });
const settleDeps = { secret: SECRET };
const asProvider = (provider: PaymentProvider) => async () => provider;

async function team(kybStatus: 'VERIFIED' | 'SUBMITTED' = 'VERIFIED') {
  const organization = await createOrganization(db, { paycometSplitId: uniqueId('split'), kybStatus });
  created.push(organization.id);
  const director = await createUser(db, { twoFactorEnabled: true });
  const cosigner = await createUser(db, { twoFactorEnabled: true });
  await db.organizationMember.createMany({ data: [{ organizationId: organization.id, userId: director.id, role: 'DIRECTOR' }, { organizationId: organization.id, userId: cosigner.id, role: 'COSIGNER' }] });
  return { organization, director: actorFor(director.id, [{ organizationId: organization.id, role: 'DIRECTOR' }]), cosigner: actorFor(cosigner.id, [{ organizationId: organization.id, role: 'COSIGNER' }]) };
}

const deliver = (kind: 'PAYMENT' | 'CHARGEBACK', order: string, amountCents: number) => {
  const { rawBody, contentType } = mock.buildNotification({ kind, order, amountCents });
  return handlePaymentWebhook(db, mock, rawBody, contentType);
};

let chargeSequence = 0;
async function paid(organizationId: string, initiativeId: number, amountCents: number, guaranteeCents = 0) {
  chargeSequence += 1;
  const contribution = await db.contribution.create({
    data: {
      organizationId,
      initiativeId,
      fiscalYear: 2026,
      type: 'DONATION',
      amountCents,
      guaranteeContributionCents: guaranteeCents,
      totalChargedCents: amountCents + guaranteeCents,
      paymentMethod: 'BIZUM',
      paycometOrder: uniqueId('ORD'),
      status: 'PENDING',
      guestEmail: `${uniqueId('familia')}@pruebas.example`,
      // Uno detrás de otro: el reparto empieza por el cobro más antiguo.
      createdAt: new Date(Date.now() - (1_000 - chargeSequence) * 60_000)
    }
  });
  expect(await deliver('PAYMENT', contribution.paycometOrder!, contribution.totalChargedCents)).toEqual({ status: 200, outcome: 'PROCESSED' });
  return contribution;
}

/**
 * Campaña de presupuesto lograda: meta = suma de lo donado, comisión de tramo 200 y pasarela 100. Con la meta cumplida sigue recaudando hasta su fecha
 * (Sprint 5.17b): se cierra ya, como su fecha, para que quede liquidable.
 */
async function reached(organizationId: string, charges: Array<[number, number?]> = [[1_000], [1_000], [1_000]], format: 'BUDGET' | 'TICKETING' = 'BUDGET', extra: Parameters<typeof createInitiative>[2] = {}) {
  const goalCents = charges.reduce((sum, [amount]) => sum + amount, 0);
  const initiative = await createInitiative(db, organizationId, { status: 'FUNDRAISING', format, goalCents, bracketFeeCents: 200, gatewayFeeCents: 100, ...extra });
  const contributions = [];
  for (const [amount, guarantee] of charges) contributions.push(await paid(organizationId, initiative.id, amount, guarantee ?? 0));
  if (format === 'BUDGET') await closeReachedNow(db, initiative.id);
  expect((await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).status).toBe('GOAL_REACHED');
  return { initiative, contributions };
}

async function invoiceOf(organizationId: string, extra: { deletedAt?: Date; purpose?: 'PROVIDER_INVOICE' | 'KYB_DOCUMENT' } = {}) {
  return db.fileAsset.create({
    data: { bucket: 'korum-private', objectKey: `tests/${uniqueId('factura')}.pdf`, visibility: 'PRIVATE', purpose: extra.purpose ?? 'PROVIDER_INVOICE', mimeType: 'application/pdf', sizeBytes: 2_000, sha256: uniqueId('sha').padEnd(64, '0').slice(0, 64), organizationId, deletedAt: extra.deletedAt ?? null }
  });
}

async function linkFor(userId: string) {
  const message = await db.outboxMessage.findFirstOrThrow({ where: { templateKey: 'doubleCheck.pending', userId }, orderBy: { id: 'desc' } });
  return openedPayload(message) as { token: string; otp: string };
}

/** Las dos personas firman con su enlace y su código (la de dirección ya lo tiene al pedirla; la otra lo recibe al firmar la primera). */
async function signBoth(context: Awaited<ReturnType<typeof team>>) {
  expect(await completeSignature(db, SECRET, context.director, await linkFor(context.director.userId))).toMatchObject({ status: 'SIGNED', complete: false });
  expect(await completeSignature(db, SECRET, context.cosigner, await linkFor(context.cosigner.userId))).toMatchObject({ status: 'SIGNED', complete: true, target: { targetType: 'ESCROW_PAYOUT' } });
}

const organizationRequest = (initiativeId: number, invoiceFileId: string | null) => ({ initiativeId, invoiceFileId, purposeConfirmed: true });

/**
 * Una liquidación hacia un proveedor como las que se podían pedir antes del Sprint 5.19 (solo con el simulador), escrita directamente en la base con sus
 * guardas apagadas (`createLegacyPayout`): el servicio ya no las crea y la base no deja que nazca ninguna así. Con su IBAN y su CIF cifrados y atados a la iniciativa, como los guardaba entonces.
 */
async function legacyProviderPayout(organizationId: string, initiativeId: number, requestedById: string, status: 'PENDING_DOUBLE_CHECK' | 'APPROVED' | 'EXECUTED' = 'PENDING_DOUBLE_CHECK') {
  const iban = sealValue(TEST_KEYRING, IBAN, CRYPTO_CONTEXT.payoutIban(initiativeId));
  const taxId = sealValue(TEST_KEYRING, 'B12345674', CRYPTO_CONTEXT.payoutTaxId(initiativeId));
  return createLegacyPayout(db, {
      organizationId,
      initiativeId,
      destinationType: 'PROVIDER',
      beneficiaryName: 'Toldos Mediterráneo, S.L.',
      beneficiaryIbanEnc: iban.sealed,
      providerCifEnc: taxId.sealed,
      beneficiaryKeyVersion: iban.keyVersion,
      beneficiaryDigest: uniqueId('digest'),
      beneficiaryIbanLast4: '1332',
      beneficiaryIbanBank: '2100',
      netPaidCents: 2_700,
      korumFeeSettledCents: 200,
      requestedById,
      status,
      ...(status === 'PENDING_DOUBLE_CHECK' ? {} : { approvedAt: new Date(), destinationSplitId: 'MOCK-PRV-legacy' }),
      ...(status === 'EXECUTED' ? { executedAt: new Date() } : {})
  });
}

describe('«Hoy toca» con una liquidación sin justificante (Sprint 5.25b, QA-PRD02)', () => {
  it('pide la firma que falta y, con las firmas puestas, ofrece cobrar: el justificante es opcional', async () => {
    const context = await team();
    const { organization, director } = context;
    const { initiative } = await reached(organization.id);
    const payoutKinds = async () => (await loadTodayTasks(db, SECRET, director, organization.id)).tasks.filter((task) => task.kind === 'SIGN' || task.kind === 'PAYOUT_REDO' || task.kind === 'CASH_PAYOUT');
    await requestCampaignPayout(db, deps(), director, organization.id, organizationRequest(initiative.id, null));
    expect(await payoutKinds()).toEqual([expect.objectContaining({ kind: 'SIGN', what: 'PAYOUT', targetId: initiative.id })]);
    await signBoth(context);
    expect(await payoutKinds()).toEqual([expect.objectContaining({ kind: 'CASH_PAYOUT', initiativeId: initiative.id })]);
  });
});

describe('QA-S03 · pedir la liquidación exige meta, la casilla del destino y quien firma', () => {
  it('rechaza lo que no se puede liquidar, con su motivo', async () => {
    const context = await team();
    const { organization, director } = context;
    const fundraising = await createInitiative(db, organization.id, { status: 'FUNDRAISING' });
    const invoice = await invoiceOf(organization.id);
    await expect(requestCampaignPayout(db, deps(), director, organization.id, organizationRequest(fundraising.id, invoice.id))).rejects.toMatchObject({ reason: 'NOT_READY' });

    const { initiative } = await reached(organization.id);
    // Sin la casilla del destino del dinero no se pide (decisión 149).
    await expect(requestCampaignPayout(db, deps(), director, organization.id, { ...organizationRequest(initiative.id, invoice.id), purposeConfirmed: false })).rejects.toMatchObject({ reason: 'PURPOSE_NOT_CONFIRMED' });
    const foreign = await invoiceOf((await team()).organization.id);
    await expect(requestCampaignPayout(db, deps(), director, organization.id, organizationRequest(initiative.id, foreign.id))).rejects.toMatchObject({ reason: 'INVOICE_INVALID' });
    await expect(requestCampaignPayout(db, deps(), director, organization.id, organizationRequest(initiative.id, (await invoiceOf(organization.id, { deletedAt: new Date() })).id))).rejects.toMatchObject({ reason: 'INVOICE_INVALID' });
    await expect(requestCampaignPayout(db, deps(), director, organization.id, organizationRequest(initiative.id, (await invoiceOf(organization.id, { purpose: 'KYB_DOCUMENT' })).id))).rejects.toMatchObject({ reason: 'INVOICE_INVALID' });
    // Ya no se puede pedir hacia un proveedor ni elegir destino (decisión 36): la petición no admite esos campos.
    await expect(requestCampaignPayout(db, deps(), director, organization.id, { ...organizationRequest(initiative.id, invoice.id), destination: 'PROVIDER', providerName: 'Toldos Mediterráneo, S.L.', providerTaxId: 'B12345674', iban: IBAN })).rejects.toMatchObject({ reason: 'INVALID_INPUT' });
    await expect(requestCampaignPayout(db, deps(), director, organization.id, { ...organizationRequest(initiative.id, invoice.id), destination: 'ORGANIZATION' })).rejects.toMatchObject({ reason: 'INVALID_INPUT' });
    await expect(requestCampaignPayout(db, deps(), director, organization.id, { ...organizationRequest(initiative.id, invoice.id), extra: 1 })).rejects.toMatchObject({ reason: 'INVALID_INPUT' });

    // Sin el segundo factor, de otra entidad o el Super-Admin: nadie más la pide.
    await expect(requestCampaignPayout(db, deps(), { ...director, secondFactor: false }, organization.id, organizationRequest(initiative.id, invoice.id))).rejects.toBeInstanceOf(TenantAccessError);
    const other = await team();
    await expect(requestCampaignPayout(db, deps(), other.director, other.organization.id, organizationRequest(initiative.id, invoice.id))).rejects.toMatchObject({ reason: 'NOT_FOUND' });
    expect(await db.auditLog.count({ where: { organizationId: other.organization.id, actorUserId: other.director.userId, metadataJson: { path: ['ownerOrganizationId'], equals: organization.id } } })).toBeGreaterThan(0);
    expect(await db.escrowPayout.count({ where: { initiativeId: initiative.id } })).toBe(0);
  });

  it('QA-PAY14 · sin justificante se pide igual: va a la cuenta de la entidad, queda la confirmación del destino y se liquida', async () => {
    const context = await team();
    // Campaña al 0 % con su destino declarado: quien pide y quien firma lo tienen a la vista (decisión 143).
    const { initiative } = await reached(context.organization.id, undefined, 'BUDGET', { exemptPurposeType: 'NGO_DONATION', exemptPayeeName: 'Banco de Alimentos' });
    const result = await requestCampaignPayout(db, deps(), context.director, context.organization.id, organizationRequest(initiative.id, null));
    expect(result).toMatchObject({ netPaidCents: 2_700, updated: false });
    const payout = await db.escrowPayout.findUniqueOrThrow({ where: { id: result.payoutId } });
    expect(payout).toMatchObject({ destinationType: 'ORGANIZATION', beneficiaryName: context.organization.legalName, beneficiaryIbanEnc: null, beneficiaryDigest: null, korumFeeSettledCents: 200, providerInvoiceFileId: null, requestedById: context.director.userId });
    expect(payout.purposeConfirmedAt).not.toBeNull();
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: 'payout.requested', targetId: String(payout.id) } });
    expect(audit.metadataJson).toMatchObject({ destinationType: 'ORGANIZATION', invoice: false, purposeConfirmed: true });
    // El enlace de firma ya está en la bandeja de quien la pide.
    expect(await db.outboxMessage.count({ where: { templateKey: 'doubleCheck.pending', userId: context.director.userId } })).toBe(1);
    const view = await loadCampaignPayouts(db, SECRET, context.director, context.organization.id);
    expect(view).toMatchObject({ beneficiaryName: context.organization.legalName, organizationAccount: true, generalEmailMissing: false });
    expect(view.ready[0]).toMatchObject({ declared: { purposeType: 'NGO_DONATION', payeeName: 'Banco de Alimentos' }, pending: { purposeConfirmed: true, invoice: null, destinationType: 'ORGANIZATION' } });

    await signBoth(context);
    expect(await settleSignedCampaignPayout(db, asProvider(mock), result.payoutId, settleDeps)).toEqual({ status: 'EXECUTED' });
    // Con doble firma no hay aviso al email general: ya la ven dos personas.
    expect(await db.outboxMessage.count({ where: { templateKey: 'payout.released', organizationId: context.organization.id } })).toBe(0);
    // La confirmación del destino queda fija con lo firmado.
    await expect(db.escrowPayout.update({ where: { id: result.payoutId }, data: { purposeConfirmedAt: new Date() } })).rejects.toThrow();
  });
});

describe('QA-S03 · de extremo a extremo: firman las dos personas, PAYCOMET reparte y la campaña se cierra', () => {
  it('a la cuenta de la entidad: aprueba, reparte hasta el neto exacto, cierra la campaña y avisa a quien firma', async () => {
    const context = await team();
    const { initiative } = await reached(context.organization.id);
    const { payoutId } = await requestCampaignPayout(db, deps(), context.director, context.organization.id, organizationRequest(initiative.id, (await invoiceOf(context.organization.id)).id));
    await signBoth(context);
    expect(await settleSignedCampaignPayout(db, asProvider(mock), payoutId, settleDeps)).toEqual({ status: 'EXECUTED' });
    expect(await settleSignedCampaignPayout(db, asProvider(mock), payoutId, settleDeps)).toEqual({ status: 'EXECUTED' });

    expect(await db.escrowPayout.findUniqueOrThrow({ where: { id: payoutId } })).toMatchObject({ status: 'EXECUTED', destinationSplitId: context.organization.paycometSplitId });
    const closed = await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } });
    expect(closed).toMatchObject({ status: 'CLOSED', stepIndex: 6 });
    expect(closed.closedAt).not.toBeNull();
    const splits = await db.escrowPayoutSplit.findMany({ where: { payoutId } });
    expect(splits.reduce((sum, split) => sum + split.amountCents, 0)).toBe(2_700);
    expect(splits.every((split) => split.status === 'DONE')).toBe(true);
    expect((await getAccountBalance(db, 'INITIATIVE_ESCROW', { organizationId: context.organization.id, initiativeId: initiative.id })).balanceCents).toBe(0);
    expect((await getAccountBalance(db, 'ORG_PAYABLE', { organizationId: context.organization.id })).balanceCents).toBe(0);
    expect(await db.ledgerJournal.count({ where: { payoutId, kind: 'PAYOUT_APPROVAL' } })).toBe(1);
    expect(await db.outboxMessage.count({ where: { templateKey: 'payout.executed', organizationId: context.organization.id } })).toBe(2);
    // «¡Lo hemos conseguido!» a quienes donaron quedó pendiente al llegar a la meta.
    expect(await db.supporterBroadcast.count({ where: { initiativeId: initiative.id, templateKey: 'initiative.goalReachedSupporter' } })).toBe(1);
    const trial = await getTrialBalance(db);
    expect(trial.debitCents).toBe(trial.creditCents);
  });

  it('QA-PAY14 · una liquidación antigua hacia un proveedor ya no se firma, ni se aprueba, ni se envía; pedirla de nuevo la lleva a la cuenta de la entidad', async () => {
    const context = await team();
    const { initiative } = await reached(context.organization.id);
    const legacy = await legacyProviderPayout(context.organization.id, initiative.id, context.director.userId);
    // No se puede pedir un enlace para firmarla: ya no espera firmas tal como está.
    await expect(requestPayoutSignature(db, SECRET, context.director, context.organization.id, { initiativeId: initiative.id })).rejects.toBeInstanceOf(DoubleCheckNotAllowedError);
    // Ni la aprobación ni la tarea diaria la dejan pasar, y la base tampoco, aunque alguien la marque a mano.
    expect(await settleSignedCampaignPayout(db, asProvider(mock), legacy.id, settleDeps)).toEqual({ status: 'NOT_APPROVED', reason: 'PROVIDER_UNAVAILABLE' });
    await expect(approvePayout(db, legacy.id, SECRET)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    await expect(db.escrowPayout.update({ where: { id: legacy.id }, data: { status: 'APPROVED', approvedAt: new Date(), destinationSplitId: 'MOCK-PRV-x' } })).rejects.toThrow();
    expect((await db.escrowPayout.findUniqueOrThrow({ where: { id: legacy.id } })).status).toBe('PENDING_DOUBLE_CHECK');
    const view = await loadCampaignPayouts(db, SECRET, context.director, context.organization.id);
    expect(view.ready[0]?.pending).toMatchObject({ destinationType: 'PROVIDER', ibanLast4: '1332', purposeConfirmed: false });

    // Pedirla de nuevo la reescribe hacia la cuenta de la entidad, sin rastro de los datos del proveedor.
    const again = await requestCampaignPayout(db, deps(), context.director, context.organization.id, organizationRequest(initiative.id, null));
    expect(again).toMatchObject({ payoutId: legacy.id, updated: true });
    expect(await db.escrowPayout.findUniqueOrThrow({ where: { id: legacy.id } })).toMatchObject({ destinationType: 'ORGANIZATION', beneficiaryName: context.organization.legalName, beneficiaryIbanEnc: null, providerCifEnc: null, beneficiaryDigest: null, beneficiaryIbanLast4: null });
    await signBoth(context);
    expect(await settleSignedCampaignPayout(db, asProvider(mock), legacy.id, settleDeps)).toEqual({ status: 'EXECUTED' });
    expect((await db.escrowPayout.findUniqueOrThrow({ where: { id: legacy.id } })).destinationSplitId).toBe(context.organization.paycometSplitId);
    expect(await db.ledgerJournal.count({ where: { payoutId: legacy.id, kind: 'SPLIT_PAYOUT_PROVIDER' } })).toBe(0);
  });

  it('QA-PAY14 · una liquidación ya aprobada hacia un proveedor (un estado que la migración no deja existir) no envía nada, ni deja resolver a mano un reparto suyo', async () => {
    const context = await team();
    const { initiative, contributions } = await reached(context.organization.id);
    const legacy = await legacyProviderPayout(context.organization.id, initiative.id, context.director.userId, 'APPROVED');
    await expect(executeApprovedPayout(db, mock, legacy.id)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(await settleSignedCampaignPayout(db, asProvider(mock), legacy.id, settleDeps)).toEqual({ status: 'NOT_APPROVED', reason: 'PROVIDER_UNAVAILABLE' });
    expect(await db.escrowPayoutSplit.count({ where: { payoutId: legacy.id } })).toBe(0);
    // La tarea diaria no la recoge: no ocupa el lote ni se reintenta para siempre.
    const before = await db.escrowPayout.findUniqueOrThrow({ where: { id: legacy.id } });
    await resumeCampaignPayouts(db, mock, settleDeps, new Date(), 500);
    expect(await db.escrowPayout.findUniqueOrThrow({ where: { id: legacy.id } })).toMatchObject({ status: before.status });

    // Un reparto suyo con resultado desconocido tampoco se resuelve a mano: se asentaría como enviado a la entidad, y no fue así.
    const split = await db.escrowPayoutSplit.create({ data: { payoutId: legacy.id, contributionId: contributions[0]!.id, amountCents: 1_000, status: 'SENDING', sentAt: new Date() } });
    const { actor } = await verifiedSuperadmin(db);
    await expect(resolveUnknownSplit(db, actor, split.id, { splitAuthCode: 'S-ANTIGUO' })).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(await db.ledgerJournal.count({ where: { idempotencyKey: `payment:split:${split.id}` } })).toBe(0);
    expect((await db.escrowPayoutSplit.findUniqueOrThrow({ where: { id: split.id } })).status).toBe('SENDING');
  });

  it('QA-PAY14 · una liquidación pedida antes de que existiera la casilla (sin la confirmación del destino) no se firma ni se aprueba: se pide de nuevo', async () => {
    const context = await team();
    const { initiative } = await reached(context.organization.id);
    const { payoutId } = await requestCampaignPayout(db, deps(), context.director, context.organization.id, organizationRequest(initiative.id, null));
    // Como las que esperaban firmas al desplegar: a la entidad, pero sin la fecha de la confirmación.
    await db.escrowPayout.update({ where: { id: payoutId }, data: { purposeConfirmedAt: null } });
    expect((await loadCampaignPayouts(db, SECRET, context.director, context.organization.id)).ready[0]?.pending).toMatchObject({ purposeConfirmed: false, destinationType: 'ORGANIZATION' });
    // Ni un enlace nuevo ni el que ya tenía sirven para firmarla.
    await expect(requestPayoutSignature(db, SECRET, context.director, context.organization.id, { initiativeId: initiative.id })).rejects.toBeInstanceOf(DoubleCheckNotAllowedError);
    expect(await completeSignature(db, SECRET, context.director, await linkFor(context.director.userId))).toMatchObject({ status: 'NOT_ALLOWED', reason: 'TARGET_CLOSED' });
    // Tampoco se aprueba, ni desde el servicio ni forzando la base.
    await expect(approvePayout(db, payoutId, SECRET)).rejects.toMatchObject({ code: 'PURPOSE_NOT_CONFIRMED' });
    expect(await settleSignedCampaignPayout(db, asProvider(mock), payoutId, settleDeps)).toEqual({ status: 'NOT_APPROVED', reason: 'PURPOSE_NOT_CONFIRMED' });
    await expect(db.escrowPayout.update({ where: { id: payoutId }, data: { status: 'APPROVED', approvedAt: new Date(), destinationSplitId: context.organization.paycometSplitId } })).rejects.toThrow();
    expect((await db.escrowPayout.findUniqueOrThrow({ where: { id: payoutId } })).status).toBe('PENDING_DOUBLE_CHECK');

    // Pedida de nuevo, con la casilla, sigue su camino.
    await requestCampaignPayout(db, deps(), context.director, context.organization.id, organizationRequest(initiative.id, null));
    await signBoth(context);
    expect(await settleSignedCampaignPayout(db, asProvider(mock), payoutId, settleDeps)).toEqual({ status: 'EXECUTED' });
  });

  it('QA-PAY14 · las firmas dadas antes de la casilla no valen al pedirla de nuevo, aunque no cambie nada más: se vuelve a firmar (auditoría financiera del 5.19, R1)', async () => {
    const context = await team();
    const { initiative } = await reached(context.organization.id);
    const { payoutId } = await requestCampaignPayout(db, deps(), context.director, context.organization.id, organizationRequest(initiative.id, null));
    // Firmada por las dos personas antes del sprint: sin la confirmación, con sus firmas sobre la huella de entonces.
    await db.escrowPayout.update({ where: { id: payoutId }, data: { purposeConfirmedAt: null } });
    const old = await db.escrowPayout.findUniqueOrThrow({ where: { id: payoutId }, include: { providerInvoiceFile: { select: { sha256: true } } } });
    const digest = payoutDigestFor(SECRET, old, context.organization.paycometSplitId);
    for (const signer of [context.director, context.cosigner]) {
      const role = signer.memberships[0]!.role as 'DIRECTOR' | 'COSIGNER';
      const membership = await db.organizationMember.findFirstOrThrow({ where: { organizationId: context.organization.id, userId: signer.userId, role } });
      const signedAt = new Date(Date.now() - 3_600_000);
      const input = { organizationId: context.organization.id, targetType: 'ESCROW_PAYOUT' as const, targetId: payoutId, targetDigest: digest, signerUserId: signer.userId, signerRole: role, membershipId: membership.id, signedAt, otpVerifiedAt: signedAt };
      await db.doubleCheckSignature.create({ data: { organizationId: context.organization.id, targetType: 'ESCROW_PAYOUT', payoutId, signerUserId: signer.userId, signerRole: role, targetDigest: digest, membershipId: membership.id, signatureHash: computeSignatureHash(SECRET, input), otpVerifiedAt: signedAt, signedAt } });
    }
    expect(await settleSignedCampaignPayout(db, asProvider(mock), payoutId, settleDeps)).toEqual({ status: 'NOT_APPROVED', reason: 'PURPOSE_NOT_CONFIRMED' });

    // La cofirma la pide de nuevo con su casilla, sin cambiar nada más: las dos firmas anteriores dejan de valer y el panel pide las dos otra vez.
    await requestCampaignPayout(db, deps(), context.cosigner, context.organization.id, organizationRequest(initiative.id, null));
    expect((await loadCampaignPayouts(db, SECRET, context.director, context.organization.id)).ready[0]?.pending).toMatchObject({ signed: 0, purposeConfirmed: true });
    expect(await settleSignedCampaignPayout(db, asProvider(mock), payoutId, settleDeps)).toEqual({ status: 'NOT_APPROVED', reason: 'SIGNATURES' });
    expect((await db.escrowPayout.findUniqueOrThrow({ where: { id: payoutId } })).status).toBe('PENDING_DOUBLE_CHECK');
    // Firmando las dos de nuevo, viendo ya la confirmación, sale.
    expect(await completeSignature(db, SECRET, context.cosigner, await linkFor(context.cosigner.userId))).toMatchObject({ status: 'SIGNED', complete: false });
    expect(await completeSignature(db, SECRET, context.director, await linkFor(context.director.userId))).toMatchObject({ status: 'SIGNED', complete: true });
    expect(await settleSignedCampaignPayout(db, asProvider(mock), payoutId, settleDeps)).toEqual({ status: 'EXECUTED' });
  });
});

describe('Sprint 5.2 · firma única (decisión de la propia entidad)', () => {
  it('con doble firma una sola no basta; con firma única basta la de Dirección y el panel pide solo esa', async () => {
    const context = await team();
    const { organization, director } = context;
    const { initiative } = await reached(organization.id);
    const invoice = await invoiceOf(organization.id);
    const { payoutId } = await requestCampaignPayout(db, deps(), director, organization.id, organizationRequest(initiative.id, invoice.id));
    await completeSignature(db, SECRET, director, await linkFor(director.userId));
    let view = await loadCampaignPayouts(db, SECRET, director, organization.id);
    expect(view.ready[0]?.pending?.slots.map((slot) => slot.role)).toEqual(['DIRECTOR', 'COSIGNER']);
    // Con doble firma falta la de la cofirma: no se aprueba.
    expect(await settleSignedCampaignPayout(db, asProvider(mock), payoutId, settleDeps)).toEqual({ status: 'NOT_APPROVED', reason: 'SIGNATURES' });
    expect((await db.escrowPayout.findUniqueOrThrow({ where: { id: payoutId } })).status).toBe('PENDING_DOUBLE_CHECK');

    // La entidad pasa a firma única: la firma de Dirección que ya estaba vale y no hace falta ninguna más.
    await db.organization.update({ where: { id: organization.id }, data: { signatureMode: 'SINGLE' } });
    view = await loadCampaignPayouts(db, SECRET, director, organization.id);
    expect(view.ready[0]?.pending).toMatchObject({ signed: 1 });
    expect(view.ready[0]?.pending?.slots.map((slot) => slot.role)).toEqual(['DIRECTOR']);
    expect(await settleSignedCampaignPayout(db, asProvider(mock), payoutId, settleDeps)).toEqual({ status: 'EXECUTED' });
  });

  it('con firma única la tarea diaria también reanuda la liquidación con solo la firma de Dirección; con doble firma no', async () => {
    const context = await team();
    const { organization, director } = context;
    const { initiative } = await reached(organization.id);
    const { payoutId } = await requestCampaignPayout(db, deps(), director, organization.id, organizationRequest(initiative.id, (await invoiceOf(organization.id)).id));
    await completeSignature(db, SECRET, director, await linkFor(director.userId));
    await resumeCampaignPayouts(db, mock, settleDeps, new Date(), 50);
    expect((await db.escrowPayout.findUniqueOrThrow({ where: { id: payoutId } })).status).toBe('PENDING_DOUBLE_CHECK');
    await db.organization.update({ where: { id: organization.id }, data: { signatureMode: 'SINGLE' } });
    await resumeCampaignPayouts(db, mock, settleDeps, new Date(), 50);
    expect((await db.escrowPayout.findUniqueOrThrow({ where: { id: payoutId } })).status).not.toBe('PENDING_DOUBLE_CHECK');
  });

  it('con firma única la cofirma que quedara de antes no puede firmar', async () => {
    const context = await team();
    const { organization, cosigner } = context;
    const { initiative } = await reached(organization.id);
    await requestCampaignPayout(db, deps(), context.director, organization.id, organizationRequest(initiative.id, (await invoiceOf(organization.id)).id));
    await db.organization.update({ where: { id: organization.id }, data: { signatureMode: 'SINGLE' } });
    await expect(requestPayoutSignature(db, SECRET, cosigner, organization.id, { initiativeId: initiative.id })).rejects.toMatchObject({ reason: 'NOT_A_SIGNER' });
  });

  it('QA-SEC14 · con firma única, cada liberación se avisa al email general de la entidad y queda en la auditoría', async () => {
    const context = await team();
    const { organization, director } = context;
    const generalEmail = `${uniqueId('general')}@pruebas.example`;
    await db.organization.update({ where: { id: organization.id }, data: { signatureMode: 'SINGLE', generalEmail, contentLocale: 'ca' } });
    await db.organizationMember.updateMany({ where: { organizationId: organization.id, role: 'DIRECTOR' }, data: { roleLabel: 'Presidència del club' } });
    const { initiative } = await reached(organization.id);
    const { payoutId } = await requestCampaignPayout(db, deps(), director, organization.id, organizationRequest(initiative.id, null));
    expect((await loadCampaignPayouts(db, SECRET, director, organization.id)).generalEmailMissing).toBe(false);
    expect(await completeSignature(db, SECRET, director, await linkFor(director.userId))).toMatchObject({ status: 'SIGNED', complete: true });
    expect(await settleSignedCampaignPayout(db, asProvider(mock), payoutId, settleDeps)).toEqual({ status: 'EXECUTED' });

    const notices = await db.outboxMessage.findMany({ where: { templateKey: 'payout.released', organizationId: organization.id } });
    expect(notices).toHaveLength(1);
    // Va al buzón de la entidad, no a una persona, y en el idioma de la entidad.
    expect(notices[0]).toMatchObject({ toAddress: generalEmail, userId: null, locale: 'ca' });
    expect(notices[0]?.payloadJson).toMatchObject({ payoutId, initiativeId: initiative.id, amountCents: 2_700 });
    expect((notices[0]?.payloadJson as { signedBy?: string }).signedBy).toContain('Presidència del club');
    const approved = await db.auditLog.findFirstOrThrow({ where: { action: 'payout.approved', targetId: String(payoutId) } });
    expect(approved.metadataJson).toMatchObject({ signatureMode: 'SINGLE', generalEmailNotified: true });
    // Repetir la tarea diaria no lo envía otra vez.
    await resumeCampaignPayouts(db, mock, settleDeps, new Date(), 50);
    expect(await db.outboxMessage.count({ where: { templateKey: 'payout.released', organizationId: organization.id } })).toBe(1);
  });

  it('QA-SEC14 · con firma única y sin email general (es opcional, decisión 151) se libera igual, el panel lo recuerda y la auditoría dice que no se avisó', async () => {
    const context = await team();
    const { organization, director } = context;
    await db.organization.update({ where: { id: organization.id }, data: { signatureMode: 'SINGLE', generalEmail: null } });
    const { initiative } = await reached(organization.id);
    const { payoutId } = await requestCampaignPayout(db, deps(), director, organization.id, organizationRequest(initiative.id, null));
    expect((await loadCampaignPayouts(db, SECRET, director, organization.id)).generalEmailMissing).toBe(true);
    await completeSignature(db, SECRET, director, await linkFor(director.userId));
    expect(await settleSignedCampaignPayout(db, asProvider(mock), payoutId, settleDeps)).toEqual({ status: 'EXECUTED' });
    expect(await db.outboxMessage.count({ where: { templateKey: 'payout.released', organizationId: organization.id } })).toBe(0);
    const approved = await db.auditLog.findFirstOrThrow({ where: { action: 'payout.approved', targetId: String(payoutId) } });
    expect(approved.metadataJson).toMatchObject({ signatureMode: 'SINGLE', generalEmailNotified: false });
  });
});

describe('Cambiar la liquidación y cifras que dejan de cuadrar', () => {
  it('cambiarla mientras espera: la firma que había deja de valer y los enlaces abiertos se anulan', async () => {
    const context = await team();
    const { initiative } = await reached(context.organization.id);
    await requestCampaignPayout(db, deps(), context.director, context.organization.id, organizationRequest(initiative.id, (await invoiceOf(context.organization.id)).id));
    await completeSignature(db, SECRET, context.director, await linkFor(context.director.userId));
    const cosignerLink = await linkFor(context.cosigner.userId);
    let view = await loadCampaignPayouts(db, SECRET, context.director, context.organization.id);
    expect(view.ready[0]?.pending).toMatchObject({ signed: 1, stale: false, invoiceValid: true });

    // La cofirma la cambia: otro justificante. Lo firmado ya no es lo mismo.
    const changed = await requestCampaignPayout(db, deps(), context.cosigner, context.organization.id, organizationRequest(initiative.id, (await invoiceOf(context.organization.id)).id));
    expect(changed.updated).toBe(true);
    expect(await completeSignature(db, SECRET, context.cosigner, cosignerLink)).toEqual({ status: 'INVALID_LINK' });
    view = await loadCampaignPayouts(db, SECRET, context.director, context.organization.id);
    expect(view.ready[0]?.pending).toMatchObject({ signed: 0, destinationType: 'ORGANIZATION', ibanLast4: null, purposeConfirmed: true });
    expect(await db.auditLog.count({ where: { action: 'payout.updated', targetId: String(changed.payoutId) } })).toBe(1);
    // La otra persona (dirección) recibe el aviso del cambio; quien lo hizo, no (auditoría de seguridad del 4.4a, I1).
    expect(await db.outboxMessage.count({ where: { templateKey: 'payout.changed', userId: context.director.userId } })).toBe(1);
    expect(await db.outboxMessage.count({ where: { templateKey: 'payout.changed', userId: context.cosigner.userId } })).toBe(0);
    expect(view.ready[0]?.pending).toMatchObject({ requestedBy: expect.any(String) });
  });

  it('N114 · si un contracargo reabre la campaña, la liquidación que esperaba firmas queda anulada, con sus enlaces; al lograr la meta otra vez se pide de nuevo y se liquida', async () => {
    const context = await team();
    const { initiative, contributions } = await reached(context.organization.id);
    const { payoutId } = await requestCampaignPayout(db, deps(), context.director, context.organization.id, organizationRequest(initiative.id, null));
    await completeSignature(db, SECRET, context.director, await linkFor(context.director.userId));
    const cosignerLink = await linkFor(context.cosigner.userId);

    await deliver('CHARGEBACK', contributions[0]!.paycometOrder!, 1_000);
    expect((await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).status).toBe('FUNDRAISING');
    expect(await db.escrowPayout.findUniqueOrThrow({ where: { id: payoutId } })).toMatchObject({ status: 'PENDING_DOUBLE_CHECK', purposeConfirmedAt: null, voidedByReopenAt: expect.any(Date) });
    expect(await completeSignature(db, SECRET, context.cosigner, cosignerLink)).toEqual({ status: 'INVALID_LINK' });
    expect(await db.doubleCheckChallenge.count({ where: { payoutId, consumedAt: null, revokedAt: null } })).toBe(0);
    expect(await db.auditLog.count({ where: { action: 'payout.voided_on_reopen', targetId: String(payoutId), actorType: 'SYSTEM' } })).toBe(1);
    await expect(approvePayout(db, payoutId, SECRET)).rejects.toMatchObject({ code: 'CAMPAIGN_REOPENED' });

    // La meta se vuelve a lograr y la campaña se cierra: la liquidación se ve como anulada y se pide de nuevo en la misma fila.
    await paid(context.organization.id, initiative.id, 1_000);
    await closeReachedNow(db, initiative.id);
    let view = await loadCampaignPayouts(db, SECRET, context.director, context.organization.id);
    expect(view.ready[0]?.pending).toMatchObject({ signed: 0, requestAgain: 'CAMPAIGN_REOPENED', purposeConfirmed: false });
    expect((await requestCampaignPayout(db, deps(), context.director, context.organization.id, organizationRequest(initiative.id, null))).payoutId).toBe(payoutId);
    view = await loadCampaignPayouts(db, SECRET, context.director, context.organization.id);
    expect(view.ready[0]?.pending).toMatchObject({ requestAgain: null, purposeConfirmed: true });
    expect((await db.escrowPayout.findUniqueOrThrow({ where: { id: payoutId } })).voidedByReopenAt).toBeNull();
    await signBoth(context);
    expect(await approvePayout(db, payoutId, SECRET)).toMatchObject({ approved: true });
    expect((await executeApprovedPayout(db, mock, payoutId)).status).toBe('EXECUTED');
  });

  /** Una liquidación pedida y anulada porque un contracargo reabrió la campaña (N114). */
  async function voided() {
    const context = await team();
    const { initiative, contributions } = await reached(context.organization.id);
    const { payoutId } = await requestCampaignPayout(db, deps(), context.director, context.organization.id, organizationRequest(initiative.id, null));
    await completeSignature(db, SECRET, context.director, await linkFor(context.director.userId));
    await deliver('CHARGEBACK', contributions[0]!.paycometOrder!, 1_000);
    return { context, initiative, payoutId };
  }

  it('N114 · anulada y sin volver a pedirla, el día 85 la entrega la plataforma como automática, no como firmada', async () => {
    const { context, initiative, payoutId } = await voided();
    await paid(context.organization.id, initiative.id, 1_000);
    await closeReachedNow(db, initiative.id);
    await db.contribution.updateMany({ where: { initiativeId: initiative.id }, data: { createdAt: new Date(Date.now() - 86 * 86_400_000) } });
    expect(await deliverCampaignAutomatically(db, mock, initiative.id, { secret: SECRET })).toMatchObject({ status: 'EXECUTED', payoutId, reused: true, automatic: true });
    expect(await db.escrowPayout.findUniqueOrThrow({ where: { id: payoutId } })).toMatchObject({ voidedByReopenAt: null, autoDeliveredAt: expect.any(Date) });
  });

  it('N114 · anulada, si la campaña acaba devolviéndose, la liquidación queda cancelada y conserva la marca', async () => {
    const { initiative, payoutId } = await voided();
    await db.initiative.update({ where: { id: initiative.id }, data: { status: 'REFUNDING' } });
    expect(await db.escrowPayout.findUniqueOrThrow({ where: { id: payoutId } })).toMatchObject({ status: 'CANCELLED', cancelReason: 'CAMPAIGN_REFUNDED', voidedByReopenAt: expect.any(Date) });
  });

  it('una factura subida y sin adjuntar se guarda 30 días; adjuntada a la liquidación, 6 años (auditoría de seguridad del 4.4a, I2)', async () => {
    const context = await team();
    const { initiative } = await reached(context.organization.id);
    const pdf = new Uint8Array(Buffer.from('%PDF-1.4\n1 0 obj << >> endobj\n%%EOF\n'));
    const upload = () => uploadPayoutInvoice(db, storage, context.director, { organizationId: context.organization.id, initiativeId: initiative.id, bytes: pdf, declaredMimeType: 'application/pdf', fileName: 'factura.pdf' });
    const attached = await upload();
    const orphan = await upload();
    const days = async (fileId: string) => ((await db.fileAsset.findUniqueOrThrow({ where: { id: fileId } })).retainUntil!.getTime() - Date.now()) / 86_400_000;
    expect(await days(orphan.fileId)).toBeLessThanOrEqual(30);
    await requestCampaignPayout(db, deps(), context.director, context.organization.id, organizationRequest(initiative.id, attached.fileId));
    expect(await days(attached.fileId)).toBeGreaterThan(5 * 365);
    expect(await days(orphan.fileId)).toBeLessThanOrEqual(30);

    // Sprint 5.19: sustituirlo por otro, o quitarlo, devuelve el anterior al plazo de un justificante sin adjuntar; ya no es parte de ninguna liquidación.
    const second = await upload();
    await requestCampaignPayout(db, deps(), context.director, context.organization.id, organizationRequest(initiative.id, second.fileId));
    expect(await days(attached.fileId)).toBeLessThanOrEqual(30);
    expect(await days(second.fileId)).toBeGreaterThan(5 * 365);
    await requestCampaignPayout(db, deps(), context.director, context.organization.id, organizationRequest(initiative.id, null));
    expect(await days(second.fileId)).toBeLessThanOrEqual(30);
    expect((await db.escrowPayout.findUniqueOrThrow({ where: { initiativeId: initiative.id } })).providerInvoiceFileId).toBeNull();
    // Volver a pedirla con el mismo justificante no lo toca.
    await requestCampaignPayout(db, deps(), context.director, context.organization.id, organizationRequest(initiative.id, second.fileId));
    await requestCampaignPayout(db, deps(), context.director, context.organization.id, organizationRequest(initiative.id, second.fileId));
    expect(await days(second.fileId)).toBeGreaterThan(5 * 365);
  });

  it('un cobro que llega antes de aprobar descuadra las cifras: se pide de nuevo, se vuelve a firmar y el excedente va a la entidad menos su pasarela', async () => {
    const context = await team();
    const { initiative } = await reached(context.organization.id);
    const invoice = await invoiceOf(context.organization.id);
    const { payoutId } = await requestCampaignPayout(db, deps(), context.director, context.organization.id, organizationRequest(initiative.id, invoice.id));
    await signBoth(context);
    await paid(context.organization.id, initiative.id, 500);
    expect(await settleSignedCampaignPayout(db, asProvider(mock), payoutId, settleDeps)).toEqual({ status: 'NOT_APPROVED', reason: 'FIGURES_CHANGED' });
    const view = await loadCampaignPayouts(db, SECRET, context.director, context.organization.id);
    // Desde el Sprint 5.17b la reserva adicional paga la pasarela real de su cobro (1 % + 0,09 € de 5,00 € = 0,14 €) y la comisión de tramo de la campaña (aquí, 0 %):
    // 27,00 € + 5,00 € − 0,14 € = 31,86 €.
    expect(view.ready[0]).toMatchObject({ netPaidCents: 3_186, pending: { stale: true, netPaidCents: 2_700 } });

    expect((await requestCampaignPayout(db, deps(), context.director, context.organization.id, organizationRequest(initiative.id, invoice.id))).netPaidCents).toBe(3_186);
    await signBoth(context);
    expect(await settleSignedCampaignPayout(db, asProvider(mock), payoutId, settleDeps)).toEqual({ status: 'EXECUTED' });
  });

  it('pedir el enlace propio solo vale para una liquidación que espera firmas de esta entidad', async () => {
    const context = await team();
    const other = await team();
    const { initiative } = await reached(context.organization.id);
    await expect(requestPayoutSignature(db, SECRET, context.director, context.organization.id, { initiativeId: initiative.id })).rejects.toMatchObject({ reason: 'WRONG_STATUS' });
    await requestCampaignPayout(db, deps(), context.director, context.organization.id, organizationRequest(initiative.id, (await invoiceOf(context.organization.id)).id));
    await expect(requestPayoutSignature(db, SECRET, context.cosigner, context.organization.id, { initiativeId: initiative.id })).resolves.toMatchObject({ signerRole: 'COSIGNER' });
    await expect(requestPayoutSignature(db, SECRET, other.director, other.organization.id, { initiativeId: initiative.id })).rejects.toBeInstanceOf(CampaignPayoutError);
  });
});

describe('Repartos bloqueados, tarea diaria y defensas', () => {
  it('un contracargo después de aprobar: su reparto se anula y se replanifica desde otro cobro; sin margen, alerta PAYOUT_BLOCKED', async () => {
    const context = await team();
    // 900 + 900 + 900 + (300 + 700 de aportación a KORUM): el neto 2.700 sale de los tres primeros; el cuarto tiene margen.
    const { initiative, contributions } = await reached(context.organization.id, [[900], [900], [900], [300, 700]]);
    const { payoutId } = await requestCampaignPayout(db, deps(), context.director, context.organization.id, organizationRequest(initiative.id, (await invoiceOf(context.organization.id)).id));
    await signBoth(context);
    expect(await approvePayout(db, payoutId, SECRET)).toMatchObject({ approved: true, splits: 3 });
    await deliver('CHARGEBACK', contributions[0]!.paycometOrder!, 900);
    expect((await executeApprovedPayout(db, mock, payoutId)).status).toBe('NEEDS_REVIEW');
    expect(await replanBlockedSplits(db, payoutId, new Date())).toEqual({ replanned: 3, blockedCents: 0 });
    expect((await executeApprovedPayout(db, mock, payoutId)).status).toBe('EXECUTED');
    const splits = await db.escrowPayoutSplit.findMany({ where: { payoutId }, orderBy: { id: 'asc' } });
    // Con un reparto bloqueado no se envía ninguno: se anulan los tres sin enviar y se vuelve a repartir todo desde los cobros que valen.
    expect(splits.map((split) => [split.contributionId, split.amountCents, split.status])).toEqual([
      [contributions[0]!.id, 900, 'CANCELLED'],
      [contributions[1]!.id, 900, 'CANCELLED'],
      [contributions[2]!.id, 900, 'CANCELLED'],
      [contributions[1]!.id, 900, 'DONE'],
      [contributions[2]!.id, 900, 'DONE'],
      [contributions[3]!.id, 900, 'DONE']
    ]);
    expect(await db.ledgerJournal.count({ where: { payoutId, kind: 'SPLIT_PAYOUT_ORGANIZATION' } })).toBe(3);
    expect((await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).status).toBe('CLOSED');

    // Sin otro cobro con margen: no se anula nada y lo revisa el Super-Admin.
    const tight = await team();
    const short = await reached(tight.organization.id, [[900], [900], [900], [300]]);
    const second = await requestCampaignPayout(db, deps(), tight.director, tight.organization.id, organizationRequest(short.initiative.id, (await invoiceOf(tight.organization.id)).id));
    await signBoth(tight);
    await approvePayout(db, second.payoutId, SECRET);
    await deliver('CHARGEBACK', short.contributions[0]!.paycometOrder!, 900);
    expect((await executeApprovedPayout(db, mock, second.payoutId)).status).toBe('NEEDS_REVIEW');
    expect(await replanBlockedSplits(db, second.payoutId, new Date())).toEqual({ replanned: 0, blockedCents: 2_700 });
    expect(await db.escrowPayoutSplit.count({ where: { payoutId: second.payoutId, status: 'CANCELLED' } })).toBe(0);
    expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `PAYOUT_BLOCKED:${second.payoutId}` } })).toMatchObject({ type: 'PAYOUT_BLOCKED', severity: 'CRITICAL', status: 'OPEN' });
    const history = (await loadCampaignPayouts(db, SECRET, tight.director, tight.organization.id)).history;
    expect(history[0]).toMatchObject({ underReview: true, doneCents: 0 });
  });

  it('el margen de un cobro que ya tenía un reparto parcial también sirve al replanificar (auditoría financiera del 4.4a, I1)', async () => {
    const context = await team();
    // 1.000 + 1.000 + (1.000 + 1.000 de aportación a KORUM): el neto 2.700 se planifica 1.000 + 1.000 + 700; al tercero le quedan 1.300.
    const { initiative, contributions } = await reached(context.organization.id, [[1_000], [1_000], [1_000, 1_000]]);
    const { payoutId } = await requestCampaignPayout(db, deps(), context.director, context.organization.id, organizationRequest(initiative.id, (await invoiceOf(context.organization.id)).id));
    await signBoth(context);
    await approvePayout(db, payoutId, SECRET);
    await deliver('CHARGEBACK', contributions[0]!.paycometOrder!, 1_000);
    expect(await settleSignedCampaignPayout(db, asProvider(mock), payoutId, settleDeps)).toEqual({ status: 'EXECUTED' });
    const done = await db.escrowPayoutSplit.findMany({ where: { payoutId, status: 'DONE' }, orderBy: { id: 'asc' } });
    expect(done.map((split) => [split.contributionId, split.amountCents])).toEqual([
      [contributions[1]!.id, 1_000],
      [contributions[2]!.id, 1_700]
    ]);
    expect(await db.opsAlert.count({ where: { dedupeKey: `PAYOUT_BLOCKED:${payoutId}` } })).toBe(0);
  });

  it('sin los documentos verificados no se aprueba al firmar; la tarea diaria la aprueba y la envía cuando ya lo están', async () => {
    const context = await team();
    const { initiative } = await reached(context.organization.id);
    const { payoutId } = await requestCampaignPayout(db, deps(), context.director, context.organization.id, organizationRequest(initiative.id, (await invoiceOf(context.organization.id)).id));
    await signBoth(context);
    await db.organization.update({ where: { id: context.organization.id }, data: { kybStatus: 'SUBMITTED' } });
    expect(await settleSignedCampaignPayout(db, asProvider(mock), payoutId, settleDeps)).toEqual({ status: 'NOT_APPROVED', reason: 'KYB_NOT_VERIFIED' });
    await db.organization.update({ where: { id: context.organization.id }, data: { kybStatus: 'VERIFIED' } });
    const resumed = await resumeCampaignPayouts(db, mock, settleDeps, new Date(), 500);
    expect(resumed.executed).toBeGreaterThanOrEqual(1);
    expect((await db.escrowPayout.findUniqueOrThrow({ where: { id: payoutId } })).status).toBe('EXECUTED');
  });

  it('la base protege lo firmado y lo hecho: no se cambia, no se borra, y un reparto solo se anula si no se pudo enviar', async () => {
    const context = await team();
    const { initiative } = await reached(context.organization.id);
    const { payoutId } = await requestCampaignPayout(db, deps(), context.director, context.organization.id, organizationRequest(initiative.id, (await invoiceOf(context.organization.id)).id));
    await signBoth(context);
    await approvePayout(db, payoutId, SECRET);
    await expect(db.escrowPayout.update({ where: { id: payoutId }, data: { netPaidCents: 2_600 } })).rejects.toThrow();
    await expect(db.escrowPayout.update({ where: { id: payoutId }, data: { status: 'PENDING_DOUBLE_CHECK' } })).rejects.toThrow();
    await expect(db.escrowPayout.delete({ where: { id: payoutId } })).rejects.toThrow();
    const split = await db.escrowPayoutSplit.findFirstOrThrow({ where: { payoutId } });
    await expect(db.escrowPayoutSplit.update({ where: { id: split.id }, data: { amountCents: split.amountCents + 1 } })).rejects.toThrow();
    // Un reparto solo se crea en una liquidación aprobada y desde un cobro de su iniciativa (M4).
    const foreign = await reached((await team()).organization.id);
    await expect(db.escrowPayoutSplit.create({ data: { payoutId, contributionId: foreign.contributions[0]!.id, amountCents: 1 } })).rejects.toThrow();
    // Un reparto hecho ya no se anula ni cambia.
    expect((await executeApprovedPayout(db, mock, payoutId)).status).toBe('EXECUTED');
    await expect(db.escrowPayoutSplit.update({ where: { id: split.id }, data: { status: 'CANCELLED' } })).rejects.toThrow();
    // Una liquidación nueva hacia un proveedor no se puede ni guardar (desde el Sprint 5.11c, ninguna nace así).
    const bare = await createInitiative(db, context.organization.id, { status: 'GOAL_REACHED' });
    await expect(db.escrowPayout.create({ data: { organizationId: context.organization.id, initiativeId: bare.id, destinationType: 'PROVIDER', beneficiaryName: 'X', netPaidCents: 100, korumFeeSettledCents: 0 } })).rejects.toThrow();
  });

  it('la rotación de claves vuelve a cifrar el IBAN del proveedor de una liquidación antigua ya hecha, sin cambiar lo firmado', async () => {
    const context = await team();
    const { initiative } = await reached(context.organization.id);
    // Los datos de un proveedor ya no se escriben, pero los de las liquidaciones anteriores siguen guardados y cifrados: la rotación los sigue cubriendo.
    const before = await legacyProviderPayout(context.organization.id, initiative.id, context.director.userId, 'EXECUTED');
    const payoutId = before.id;
    const rotated = createKeyring({ version: 2, key: Buffer.alloc(32, 7).toString('base64') }, [{ version: 1, key: TEST_KEYRING.keys.get(1)! }]);
    // Dentro de una transacción que se deshace: la rotación recorre toda la base, que comparten las demás pruebas.
    await expect(
      db.$transaction(
        async (tx) => {
          await rotateEncryptedData(tx, rotated, 500);
          const after = await tx.escrowPayout.findUniqueOrThrow({ where: { id: payoutId } });
          expect(after).toMatchObject({ beneficiaryKeyVersion: 2, beneficiaryDigest: before.beneficiaryDigest, status: 'EXECUTED' });
          expect(after.beneficiaryIbanEnc).not.toBe(before.beneficiaryIbanEnc);
          expect(openValue(rotated, after.beneficiaryIbanEnc!, after.beneficiaryKeyVersion, CRYPTO_CONTEXT.payoutIban(initiative.id))).toBe(IBAN);
          throw ROLLBACK;
        },
        { timeout: 180_000, maxWait: 30_000 }
      )
    ).rejects.toBe(ROLLBACK);
  });

  it('la factura solo la abren quienes firman en su entidad; la de otra entidad responde como si no existiera y queda registrada', async () => {
    const context = await team();
    const other = await team();
    const invoice = await invoiceOf(context.organization.id);
    await storage.put({ bucket: invoice.bucket, objectKey: invoice.objectKey, body: new Uint8Array([37, 80, 68, 70]), contentType: 'application/pdf' });
    await expect(openPayoutInvoice(db, storage, context.cosigner, context.organization.id, invoice.id)).resolves.toMatch(/./);
    expect(await db.auditLog.count({ where: { action: 'payout.invoice_opened', targetId: invoice.id } })).toBe(1);
    await expect(openPayoutInvoice(db, storage, other.director, other.organization.id, invoice.id)).rejects.toBeInstanceOf(ResourceNotFoundError);
    await expect(openPayoutInvoice(db, storage, { ...context.director, secondFactor: false }, context.organization.id, invoice.id)).rejects.toBeInstanceOf(TenantAccessError);
  });
});
