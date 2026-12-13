import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptedTermsFor } from './payment-terms';
import { signPaymentSimulator } from '@/core/checkout/checkout-rules';
import { postJournal } from '@/core/finance/ledger.service';
import { monthlyTopupHandler } from '@/core/jobs/handlers/recurring-billing';
import { checkRefundsPayable } from '@/core/jobs/handlers/refund-checks';
import type { JobDeps } from '@/core/jobs/job-types';
import type { LedgerAccount } from '@/generated/prisma/enums';
import { inTransaction } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { cancelPledgeForWithdrawal, lookupPledgesForWithdrawal } from '@/services/admin/pledge-withdrawal-console';
import { saveSettingsSection, SettingsRejectedError } from '@/services/admin/platform-settings.service';
import { settleSimulatedPayment } from '@/services/checkout/payment-simulator';
import { archiveLegalVersion, LegalVersionConflictError } from '@/services/legal/legal-archive.service';
import { formatBankDateTime, MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { handlePaymentWebhook } from '@/services/payments/paycomet-webhook.service';
import { PaymentProviderError } from '@/services/payments/payment-provider';
import { approvePledgeFeeRefundInTx, executePartialRefund } from '@/services/payments/partial-refunds';
import { applyConfirmedRefundInTx } from '@/services/payments/payment-provider-reversals';
import { approveRefundInTx, executePendingRefund, refundContribution } from '@/services/payments/payment-reversals';
import { payoutCandidates } from '@/services/payments/payout-candidates';
import { KEPT_DONATION_WHERE } from '@/core/tax/kept-donation';
import { buildDonationDocument } from '@/core/tax/donation-document';
import { stopPledgesWhileDisabled } from '@/services/pledges/pledge-shutdown';
import type { PaymentProvider } from '@/services/payments/payment-provider';
import { stopPledgesAndRefund } from '@/services/pledges/pledge-shutdown';
import { loadRealSourceMargins } from '@/services/admin/pricing-health-data';
import { cancelPledge, startPledge, type PledgeStart } from '@/services/pledges/pledge.service';
import { invalidateSettingsCache } from '@/services/settings/settings.service';
import { createInitiative, createOrganization, createTestClient, createUser, TEST_HMAC_SECRET, TEST_KEYRING, testJobDeps, uniqueId, verifiedSuperadmin } from './test-database';
import { createPayout } from './payout-fixtures';

/**
 * QA-PAY12 (Sprint 5.15) · Mi Hucha y la regla de los 14 días contra PostgreSQL real (decisiones 38, 106, 107 y 108):
 * - cancelar en los 14 días devuelve **solo la gestión** (asiento, devolución parcial y su email) y la donación sigue en la campaña;
 * - si después la campaña no se consigue, se devuelve **el resto** del cobro, una sola vez, y el libro cuadra;
 * - fuera de los 14 días no se devuelve nada;
 * - el desistimiento pedido por email lo cancela el Super-Admin con el día del email;
 * - apagar Mi Hucha con aportaciones vivas pide confirmación y las cancela con su aviso;
 * - una versión nueva de sus condiciones se avisa con 30 días a quien tiene una aportación viva.
 */

const QR_SECRET = 'secreto-de-integracion-de-los-pases-qr-0123456789';
const secrets = { accountCode: 'KORUMOCK', terminal: '1', password: 'contraseña-de-integración-desistimiento' };
const DAY_MS = 86_400_000;
const FEE_CENTS = 25;
let db: KorumPrismaClient;
let mock: MockPaycometProvider;
let ipSequence = 0;
let terms: Awaited<ReturnType<typeof acceptedTermsFor>>;
const createdOrganizations: string[] = [];

async function setHuchaMode(mode: 'PLEDGE' | 'DISABLED'): Promise<void> {
  await db.platformSetting.upsert({ where: { key: 'hucha.mode' }, create: { key: 'hucha.mode', valueJson: mode }, update: { valueJson: mode } });
  invalidateSettingsCache('hucha.mode');
}

beforeAll(async () => {
  db = createTestClient();
  mock = new MockPaycometProvider({ secrets });
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
  await setHuchaMode('PLEDGE');
  terms = await acceptedTermsFor(db, 'PLEDGE');
});

afterAll(async () => {
  await db.walletSubscription.updateMany({ where: { organizationId: { in: createdOrganizations }, status: { in: ['PENDING', 'ACTIVE', 'PAUSED'] } }, data: { status: 'CANCELLED' } });
  await db.outboxMessage.deleteMany({ where: { organizationId: { in: createdOrganizations }, status: 'PENDING' } });
  await db.platformSetting.deleteMany({ where: { key: 'hucha.mode' } });
  invalidateSettingsCache('hucha.mode');
  await db.$disconnect();
});

const freshIp = () => {
  ipSequence += 1;
  return `10.91.${ipSequence % 250}.9`;
};
const cancelDeps = () => ({ db, keyring: TEST_KEYRING, paymentProvider: async () => mock as PaymentProvider });

function orderOf(result: PledgeStart): string {
  if (result.status !== 'REDIRECT') throw new Error(`sin redirección: ${result.status}`);
  return new URL(result.url, 'http://localhost').searchParams.get('pedido') ?? '';
}

/** Alta y primer mes pagado (10 € + 0,25 € de gestión) en una entidad propia. */
async function activePledge() {
  const org = await createOrganization(db, { paycometSplitId: uniqueId('split'), kybStatus: 'VERIFIED' });
  createdOrganizations.push(org.id);
  const campaign = await createInitiative(db, org.id, { status: 'FUNDRAISING', format: 'BUDGET', goalCents: 1_000_000, closesAt: new Date(Date.now() + 120 * DAY_MS) });
  const family = await createUser(db);
  const order = orderOf(await startPledge({ db, provider: mock, keyring: TEST_KEYRING, hmacSecret: TEST_HMAC_SECRET }, { orgSlug: org.slug, initiativeId: null, amountCents: 1_000, months: 9, fiscal: null, locale: 'es', terms }, { session: { userId: family.id, email: family.email }, ip: freshIp() }));
  const settled = await settleSimulatedPayment(db, mock, { orgSlug: org.slug, initiativeId: campaign.id, order, signature: signPaymentSimulator(TEST_HMAC_SECRET, order), approve: true }, { hmacSecret: TEST_HMAC_SECRET, qrSecret: QR_SECRET, keyring: TEST_KEYRING });
  expect(settled).toBe('SETTLED');
  const pledge = await db.walletSubscription.findFirstOrThrow({ where: { userId: family.id, organizationId: org.id } });
  const charge = await db.contribution.findUniqueOrThrow({ where: { paycometOrder: order } });
  return { org, campaign, family, pledge, charge, order };
}

/** Saldo natural (abonos menos cargos) de una cuenta en los asientos de un cobro. */
async function netOf(account: LedgerAccount, contributionId: number): Promise<number> {
  const rows = await db.escrowLedgerEntry.groupBy({ by: ['direction'], where: { account, journal: { contributionId } }, _sum: { amountCents: true } });
  const sum = (direction: 'DEBIT' | 'CREDIT') => rows.find((row) => row.direction === direction)?._sum.amountCents ?? 0;
  return sum('CREDIT') - sum('DEBIT');
}

describe('Cancelar en los 14 días: solo la gestión', () => {
  it('se devuelve la gestión con su asiento y su email; la donación sigue en la campaña; y si la campaña no se consigue, vuelve el resto, una sola vez', async () => {
    // QA-PAY25 (Sprint 5.20a3, decisión 175): cada devolución confirmada, la parcial y la del resto, asienta el coste de PAYCOMET una vez.
    await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { refundFeeCents: 30 } });
    try {
      const { pledge, family, charge, campaign, org } = await activePledge();
      expect(pledge.activatedAt).not.toBeNull();
      expect(charge.totalChargedCents).toBe(1_000 + FEE_CENTS);

      const cancelled = await cancelPledge(cancelDeps(), family.id, pledge.id);
      expect(cancelled).toMatchObject({ status: 'DONE', feeRefundCents: FEE_CENTS, refundContributionIds: [charge.id] });
      expect(await db.walletSubscription.findUniqueOrThrow({ where: { id: pledge.id } })).toMatchObject({ status: 'CANCELLED', statusReason: 'BY_FAMILY' });
      expect(await db.partialRefund.findUniqueOrThrow({ where: { contributionId: charge.id } })).toMatchObject({ reason: 'PLEDGE_FEE_WITHDRAWAL', vouchers: 0, amountCents: FEE_CENTS, escrowCents: 0, feeCents: FEE_CENTS, status: 'PENDING' });
      // La gestión sale de los ingresos de KORUM; la hucha de la campaña no se toca.
      // La gestión vuelve entera (0,25 €): su base y su cuota de IVA salen de donde entraron (Sprint 5.20a).
      expect(await netOf('KORUM_REVENUE_TOPUP_FEE', charge.id)).toBe(0);
      expect(await netOf('TAX_PAYABLE_VAT', charge.id)).toBe(0);
      expect(await netOf('INITIATIVE_ESCROW', charge.id)).toBe(1_000);
      expect(await db.initiative.findUniqueOrThrow({ where: { id: campaign.id }, select: { raisedCents: true } })).toEqual({ raisedCents: 1_000 });
      // QA-PAY24: lo pendiente de devolver de la entidad es la gestión aprobada, y cuadra.
      await checkRefundsPayable(db, new Date());
      expect(await db.opsAlert.findUnique({ where: { dedupeKey: `RECONCILIATION_MISMATCH:REFUNDS:${org.id}` } })).toBeNull();

      // Se envía a Paycomet por el importe de la gestión y queda asentada, con su email propio.
      expect(await executePartialRefund(db, mock, charge.id, '127.0.0.1')).toEqual({ refunded: true, outcome: 'REFUNDED' });
      expect(mock.calls.at(-1)).toMatchObject({ operation: 'refund', order: charge.paycometOrder, amountCents: FEE_CENTS });
      expect(await db.contribution.findUniqueOrThrow({ where: { id: charge.id } })).toMatchObject({ status: 'COMPLETED', refundedCents: FEE_CENTS });
      expect(await db.outboxMessage.findUniqueOrThrow({ where: { idempotencyKey: `refund.issued:${charge.id}:fee` }, select: { payloadJson: true } })).toMatchObject({ payloadJson: { amountCents: FEE_CENTS, pledgeFee: true } });

      // La campaña no se consigue: vuelve el resto (la donación), no otra vez la gestión.
      await db.initiative.update({ where: { id: campaign.id }, data: { status: 'REFUNDING' } });
      expect(await refundContribution(db, mock, charge.id, '127.0.0.1')).toEqual({ refunded: true, outcome: 'REFUNDED' });
      expect(mock.calls.at(-1)).toMatchObject({ operation: 'refund', order: charge.paycometOrder, amountCents: 1_000 });
      expect(await db.contribution.findUniqueOrThrow({ where: { id: charge.id } })).toMatchObject({ status: 'REFUNDED', refundedCents: 1_000 + FEE_CENTS });
      expect(await db.outboxMessage.findUniqueOrThrow({ where: { idempotencyKey: `refund.issued:${charge.id}:rest` }, select: { payloadJson: true } })).toMatchObject({ payloadJson: { amountCents: 1_000 } });
      // El libro cuadra: nada en la hucha, nada de gestión y nada pendiente de devolver para este cobro.
      expect(await netOf('INITIATIVE_ESCROW', charge.id)).toBe(0);
      expect(await netOf('KORUM_REVENUE_TOPUP_FEE', charge.id)).toBe(0);
      expect(await netOf('TAX_PAYABLE_VAT', charge.id)).toBe(0);
      expect(await netOf('REFUNDS_PAYABLE', charge.id)).toBe(0);
      // Volver a pedirlo no devuelve nada más.
      expect(await refundContribution(db, mock, charge.id, '127.0.0.1')).toEqual({ refunded: false, outcome: 'ALREADY_REFUNDED' });
      // Dos devoluciones, dos costes de PAYCOMET, cada uno una sola vez; el cobro guarda por qué se devolvió el resto.
      expect(await db.ledgerJournal.count({ where: { kind: 'REFUND_FEE', contributionId: charge.id } })).toBe(2);
      expect(await db.ledgerJournal.findUnique({ where: { idempotencyKey: `payment:refund-fee:partial:${charge.id}` } })).not.toBeNull();
      expect(await db.ledgerJournal.findUnique({ where: { idempotencyKey: `payment:refund-fee:${charge.id}` } })).not.toBeNull();
      expect(await netOf('REFUND_FEES_EXPENSE', charge.id)).toBe(-60);
      expect(await db.contribution.findUniqueOrThrow({ where: { id: charge.id } })).toMatchObject({ refundCause: 'CAMPAIGN_FAILED' });
      await checkRefundsPayable(db, new Date());
      expect(await db.opsAlert.findUnique({ where: { dedupeKey: `RECONCILIATION_MISMATCH:REFUNDS:${org.id}` } })).toBeNull();
    } finally {
      await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { refundFeeCents: 0 } });
    }
  });

  it('el aviso de Paycomet del resto de un cobro con la gestión ya devuelta se confirma; uno por otro importe se revisa a mano', async () => {
    const { pledge, family, charge, campaign } = await activePledge();
    await cancelPledge(cancelDeps(), family.id, pledge.id);
    await executePartialRefund(db, mock, charge.id, '127.0.0.1');
    await db.initiative.update({ where: { id: campaign.id }, data: { status: 'REFUNDING' } });
    await inTransaction(db, (tx) => approveRefundInTx(tx, charge.id, { cause: 'CAMPAIGN_FAILED' }));
    const notice = (amountCents: number) => ({ externalEventId: uniqueId('evt'), kind: 'REFUND_COMPLETED' as const, order: charge.paycometOrder ?? '', amountCents, currency: 'EUR', authCode: null, occurredAt: new Date(), payload: {} });
    await expect(inTransaction(db, (tx) => applyConfirmedRefundInTx(tx, notice(1_025), new Date()))).rejects.toThrow(/revisa a mano/);
    await inTransaction(db, (tx) => applyConfirmedRefundInTx(tx, notice(1_000), new Date()));
    expect(await db.contribution.findUniqueOrThrow({ where: { id: charge.id } })).toMatchObject({ status: 'REFUNDED', refundedCents: 1_025 });
    expect(await netOf('REFUNDS_PAYABLE', charge.id)).toBe(0);
  });

  it('N141 (Sprint 5.11c): con la gestión y el resto reservados a la vez, el aviso de fallo de una solo suelta la suya; la otra no se pide dos veces', async () => {
    const { pledge, family, charge, campaign } = await activePledge();
    await cancelPledge(cancelDeps(), family.id, pledge.id);
    // Las dos devoluciones se piden y se cortan: ninguna sabe si PAYCOMET la hizo, así que las dos quedan reservadas en su primer intento.
    const cut = new MockPaycometProvider({ secrets, failRefund: new PaymentProviderError('corte', 'NETWORK', true) });
    expect(await executePartialRefund(db, cut, charge.id, '127.0.0.1')).toMatchObject({ outcome: 'UNKNOWN' });
    await db.initiative.update({ where: { id: campaign.id }, data: { status: 'REFUNDING' } });
    expect(await refundContribution(db, cut, charge.id, '127.0.0.1')).toMatchObject({ outcome: 'UNKNOWN' });
    const failed = (amountCents: number) => mock.buildNotification({ kind: 'REFUND', order: charge.paycometOrder ?? '', amountCents, response: 'KO', bankDateTime: formatBankDateTime(new Date(Date.now() + 60_000)) });
    const claims = async () => ({
      rest: (await db.contribution.findUniqueOrThrow({ where: { id: charge.id }, select: { refundSendingAt: true } })).refundSendingAt !== null,
      fee: (await db.partialRefund.findUniqueOrThrow({ where: { contributionId: charge.id }, select: { sendingAt: true } })).sendingAt !== null
    });

    expect(await claims()).toEqual({ rest: true, fee: true });

    // Falla la del resto (10 €): se suelta esa y la de la gestión sigue reservada, así que no se vuelve a pedir.
    const rest = failed(1_000);
    expect((await handlePaymentWebhook(db, mock, rest.rawBody, rest.contentType)).status).toBe(200);
    expect(await claims()).toEqual({ rest: false, fee: true });
    const retry = new MockPaycometProvider({ secrets });
    expect(await executePartialRefund(db, retry, charge.id, '127.0.0.1')).toEqual({ refunded: false, outcome: 'IN_PROGRESS' });
    expect(retry.calls).toHaveLength(0);

    // Un aviso por un importe que no es de ninguna de las dos no suelta nada.
    const other = failed(1_025);
    await handlePaymentWebhook(db, mock, other.rawBody, other.contentType);
    expect(await claims()).toEqual({ rest: false, fee: true });

    // Falla la de la gestión (0,25 €): ahora se suelta la suya. Las dos se piden otra vez, una sola vez cada una.
    const fee = failed(FEE_CENTS);
    await handlePaymentWebhook(db, mock, fee.rawBody, fee.contentType);
    expect(await claims()).toEqual({ rest: false, fee: false });
    expect(await executePartialRefund(db, retry, charge.id, '127.0.0.1')).toEqual({ refunded: true, outcome: 'REFUNDED' });
    expect(await executePendingRefund(db, retry, charge.id, '127.0.0.1')).toEqual({ refunded: true, outcome: 'REFUNDED' });
    expect(retry.calls.filter((call) => call.operation === 'refund').map((call) => call.amountCents)).toEqual([FEE_CENTS, 1_000]);
    expect(await db.contribution.findUniqueOrThrow({ where: { id: charge.id } })).toMatchObject({ status: 'REFUNDED', refundedCents: 1_025 });
    expect(await netOf('REFUNDS_PAYABLE', charge.id)).toBe(0);
  });

  it('N141 (Sprint 5.11c): si el importe del aviso de fallo es el de las dos devoluciones, no suelta ninguna y ninguna se pide otra vez', async () => {
    const { pledge, family, charge, campaign } = await activePledge();
    await cancelPledge(cancelDeps(), family.id, pledge.id);
    const cut = new MockPaycometProvider({ secrets, failRefund: new PaymentProviderError('corte', 'NETWORK', true) });
    expect(await executePartialRefund(db, cut, charge.id, '127.0.0.1')).toMatchObject({ outcome: 'UNKNOWN' });
    await db.initiative.update({ where: { id: campaign.id }, data: { status: 'REFUNDING' } });
    expect(await refundContribution(db, cut, charge.id, '127.0.0.1')).toMatchObject({ outcome: 'UNKNOWN' });
    // En Mi Hucha el resto es lo cobrado menos la gestión: los dos importes solo coinciden si la gestión es la mitad del cobro, que no pasa con 5 € de mínimo.
    // Para llegar a la rama, la devolución parcial pasa a ser una de vales por todo el cobro (10,25 €), con las guardas apagadas solo en esta transacción.
    await inTransaction(db, async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
      await tx.partialRefund.update({ where: { contributionId: charge.id }, data: { reason: 'VOUCHER_SALE_CANCELLED', vouchers: 1, escrowCents: 1_000, feeCents: FEE_CENTS, amountCents: 1_000 + FEE_CENTS } });
    });
    const claims = async () => ({
      rest: (await db.contribution.findUniqueOrThrow({ where: { id: charge.id }, select: { refundSendingAt: true } })).refundSendingAt !== null,
      fee: (await db.partialRefund.findUniqueOrThrow({ where: { contributionId: charge.id }, select: { sendingAt: true } })).sendingAt !== null
    });
    expect(await claims()).toEqual({ rest: true, fee: true });

    const both = mock.buildNotification({ kind: 'REFUND', order: charge.paycometOrder ?? '', amountCents: 1_000 + FEE_CENTS, response: 'KO', bankDateTime: formatBankDateTime(new Date(Date.now() + 60_000)) });
    expect((await handlePaymentWebhook(db, mock, both.rawBody, both.contentType)).status).toBe(200);
    // No se sabe cuál falló: las dos siguen reservadas y quedan para una persona; ninguna se vuelve a pedir a PAYCOMET.
    expect(await claims()).toEqual({ rest: true, fee: true });
    const retry = new MockPaycometProvider({ secrets });
    await executePartialRefund(db, retry, charge.id, '127.0.0.1');
    await executePendingRefund(db, retry, charge.id, '127.0.0.1');
    expect(retry.calls.filter((call) => call.operation === 'refund')).toHaveLength(0);
  });

  it('un aviso de PAYCOMET por el resto de un cobro ya liquidado, con la gestión ya devuelta aparte, no se asienta solo: se revisa a mano', async () => {
    const { pledge, family, charge, campaign, org } = await activePledge();
    await cancelPledge(cancelDeps(), family.id, pledge.id);
    await executePartialRefund(db, mock, charge.id, '127.0.0.1');
    // La campaña se consigue y se liquida; después PAYCOMET avisa de una devolución hecha desde su panel por el resto (10,00 € de un cobro de 10,25 €).
    await db.initiative.update({ where: { id: campaign.id }, data: { status: 'CLOSED' } });
    await createPayout(db, { purposeConfirmedAt: new Date(), organizationId: org.id, initiativeId: campaign.id, destinationType: 'ORGANIZATION', beneficiaryName: 'AFA', netPaidCents: 1_000, korumFeeSettledCents: 0, status: 'EXECUTED' });
    const notice = { externalEventId: uniqueId('evt'), kind: 'REFUND_COMPLETED' as const, order: charge.paycometOrder ?? '', amountCents: 1_000, currency: 'EUR', authCode: null, occurredAt: new Date(), payload: {} };
    // KORUM no pidió devolver ese resto (el cobro sigue completado): no se adivina. Ni asiento de pérdida por el cobro entero ni por el resto (N38, Sprint 6.1b).
    await expect(inTransaction(db, (tx) => applyConfirmedRefundInTx(tx, notice, new Date()))).rejects.toThrow(/revisa a mano/);
    expect(await db.ledgerJournal.count({ where: { idempotencyKey: `payment:refund-after-settlement:${charge.id}` } })).toBe(0);
    expect(await db.contribution.findUniqueOrThrow({ where: { id: charge.id } })).toMatchObject({ status: 'COMPLETED', refundedCents: FEE_CENTS });
    // La gestión y su cuota quedaron deshechas una sola vez, con su devolución.
    expect(await netOf('KORUM_REVENUE_TOPUP_FEE', charge.id)).toBe(0);
    expect(await netOf('TAX_PAYABLE_VAT', charge.id)).toBe(0);
  });

  it('el aviso de Paycomet del resto que llega después de que la API ya lo asentó no hace nada (ni retiene nada)', async () => {
    const { pledge, family, charge, campaign } = await activePledge();
    await cancelPledge(cancelDeps(), family.id, pledge.id);
    await db.initiative.update({ where: { id: campaign.id }, data: { status: 'REFUNDING' } });
    // La gestión aún sin enviar; el resto lo pide y lo asienta la API.
    expect(await refundContribution(db, mock, charge.id, '127.0.0.1')).toEqual({ refunded: true, outcome: 'REFUNDED' });
    const notice = { externalEventId: uniqueId('evt'), kind: 'REFUND_COMPLETED' as const, order: charge.paycometOrder ?? '', amountCents: 1_000, currency: 'EUR', authCode: null, occurredAt: new Date(), payload: {} };
    await inTransaction(db, (tx) => applyConfirmedRefundInTx(tx, notice, new Date()));
    expect(await db.partialRefund.findUniqueOrThrow({ where: { contributionId: charge.id }, select: { status: true } })).toEqual({ status: 'PENDING' });
    expect(await db.contribution.findUniqueOrThrow({ where: { id: charge.id }, select: { status: true, refundedCents: true } })).toEqual({ status: 'REFUNDED', refundedCents: 1_000 });
    // La gestión sale después y el cobro queda devuelto entero, una sola vez.
    expect(await executePartialRefund(db, mock, charge.id, '127.0.0.1')).toEqual({ refunded: true, outcome: 'REFUNDED' });
    expect(await db.contribution.findUniqueOrThrow({ where: { id: charge.id }, select: { refundedCents: true } })).toEqual({ refundedCents: 1_025 });
  });

  it('con solo la gestión devuelta, la donación sigue con su certificado y en el Modelo 182', async () => {
    const { pledge, family, charge } = await activePledge();
    await cancelPledge(cancelDeps(), family.id, pledge.id);
    await executePartialRefund(db, mock, charge.id, '127.0.0.1');
    const row = await db.contribution.findUniqueOrThrow({ where: { id: charge.id }, include: { partialRefund: { select: { reason: true, amountCents: true } } } });
    expect(row.refundedCents).toBe(FEE_CENTS);
    expect(await db.contribution.count({ where: { id: charge.id, type: 'DONATION', status: 'COMPLETED', ...KEPT_DONATION_WHERE } })).toBe(1);
    expect(buildDonationDocument({ legalName: 'Entidad', cif: 'G08000001', ley49: false, ley49VerifiedAt: null }, row, { title: 'Hucha', status: 'FUNDRAISING', consolidatedAt: null, resizePoll: null }).amountCents).toBe(1_000);
  });

  it('un cobro anterior al Sprint 5.20a (su gestión entera en la cuenta de ingreso, sin cuota de IVA) se deshace tal como se escribió: la gestión y después el resto', async () => {
    // Se escribe a mano el cobro con el asiento de antes: 10 € a la hucha y 0,25 € de gestión, sin apunte de IVA.
    const org = await createOrganization(db, { paycometSplitId: uniqueId('split'), kybStatus: 'VERIFIED' });
    createdOrganizations.push(org.id);
    const campaign = await createInitiative(db, org.id, { status: 'FUNDRAISING', format: 'BUDGET', goalCents: 1_000_000, raisedCents: 1_000, totalContributions: 1, closesAt: new Date(Date.now() + 120 * DAY_MS) });
    const family = await createUser(db);
    const pledge = await db.walletSubscription.create({ data: { userId: family.id, organizationId: org.id, monthlyAmountCents: 1_000, feePerMonthCents: FEE_CENTS, totalMonths: 9, executedMonths: 1, status: 'ACTIVE', activatedAt: new Date(), nextChargeAt: new Date(Date.now() + 30 * DAY_MS) } });
    const order = uniqueId('KH');
    const charge = await db.contribution.create({
      data: { organizationId: org.id, initiativeId: campaign.id, userId: family.id, fiscalYear: 2026, type: 'DONATION', amountCents: 1_000, totalChargedCents: 1_000 + FEE_CENTS, paymentMethod: 'CARD', paycometOrder: order, paycometAuthCode: 'A12345', status: 'COMPLETED', walletSubscriptionId: pledge.id, pledgeCycle: 1 }
    });
    await postJournal(db, {
      idempotencyKey: `test:payin-antiguo:${order}`,
      kind: 'PAYIN_DONATION',
      description: `Cobro ${order} (asiento anterior al Sprint 5.20a)`,
      organizationId: org.id,
      initiativeId: campaign.id,
      contributionId: charge.id,
      lines: [
        { account: 'PSP_CLEARING', direction: 'DEBIT', amountCents: 1_000 + FEE_CENTS, organizationId: org.id },
        { account: 'INITIATIVE_ESCROW', direction: 'CREDIT', amountCents: 1_000, organizationId: org.id, initiativeId: campaign.id },
        { account: 'KORUM_REVENUE_TOPUP_FEE', direction: 'CREDIT', amountCents: FEE_CENTS, organizationId: org.id }
      ]
    });

    // La gestión vuelve entera de la cuenta de ingreso: no se carga un IVA que nunca se abonó.
    expect(await inTransaction(db, (tx) => approvePledgeFeeRefundInTx(tx, charge.id, new Date(), { causedByKorum: false }))).toEqual({ amountCents: FEE_CENTS });
    const feeRefund = await db.ledgerJournal.findUniqueOrThrow({ where: { idempotencyKey: `payment:partial-refund-approval:${charge.id}` }, include: { entries: true } });
    expect(feeRefund.entries.map(({ account, direction, amountCents }) => ({ account, direction, amountCents })).sort((a, b) => a.account.localeCompare(b.account))).toEqual([
      { account: 'KORUM_REVENUE_TOPUP_FEE', direction: 'DEBIT', amountCents: FEE_CENTS },
      { account: 'REFUNDS_PAYABLE', direction: 'CREDIT', amountCents: FEE_CENTS }
    ]);
    // La campaña no se consigue: se aprueba devolver el resto (la donación), sin tocar otra vez la gestión ni ninguna cuota.
    await db.initiative.update({ where: { id: campaign.id }, data: { status: 'REFUNDING' } });
    await inTransaction(db, (tx) => approveRefundInTx(tx, charge.id, { cause: 'CAMPAIGN_FAILED' }));
    const rest = await db.ledgerJournal.findUniqueOrThrow({ where: { idempotencyKey: `payment:refund-approval:${charge.id}` }, include: { entries: true } });
    expect(rest.entries.map(({ account, direction, amountCents }) => ({ account, direction, amountCents })).sort((a, b) => a.account.localeCompare(b.account))).toEqual([
      { account: 'INITIATIVE_ESCROW', direction: 'DEBIT', amountCents: 1_000 },
      { account: 'REFUNDS_PAYABLE', direction: 'CREDIT', amountCents: 1_000 }
    ]);
    expect(await netOf('KORUM_REVENUE_TOPUP_FEE', charge.id)).toBe(0);
    expect(await netOf('TAX_PAYABLE_VAT', charge.id)).toBe(0);
    expect(await netOf('INITIATIVE_ESCROW', charge.id)).toBe(0);
    expect(await netOf('REFUNDS_PAYABLE', charge.id)).toBe(1_000 + FEE_CENTS);
    await db.walletSubscription.update({ where: { id: pledge.id }, data: { status: 'CANCELLED' } });
  });

  it('una liquidación no reparte la gestión de un cobro de Mi Hucha mientras sigue en sus 14 días', async () => {
    const { pledge, charge, campaign } = await activePledge();
    const offered = async () => (await payoutCandidates(db, campaign.id, 0)).find((candidate) => candidate.contributionId === charge.id)?.totalChargedCents;
    expect(await offered()).toBe(1_000);
    await db.walletSubscription.update({ where: { id: pledge.id }, data: { activatedAt: new Date(Date.now() - 20 * DAY_MS) } });
    expect(await offered()).toBe(1_000 + FEE_CENTS);
  });

  it('pasados los 14 días se cancela igual, pero la gestión no se devuelve', async () => {
    const { pledge, family, charge } = await activePledge();
    await db.walletSubscription.update({ where: { id: pledge.id }, data: { activatedAt: new Date(Date.now() - 15 * DAY_MS) } });
    expect(await cancelPledge(cancelDeps(), family.id, pledge.id)).toMatchObject({ status: 'DONE', feeRefundCents: 0, refundContributionIds: [] });
    expect(await db.partialRefund.findUnique({ where: { contributionId: charge.id } })).toBeNull();
    // La gestión se queda en KORUM, con el IVA dentro: 0,25 € = 0,21 € de ingreso + 0,04 € de cuota (Sprint 5.20a).
    expect(await netOf('KORUM_REVENUE_TOPUP_FEE', charge.id)).toBe(21);
    expect(await netOf('TAX_PAYABLE_VAT', charge.id)).toBe(4);
    expect((await netOf('KORUM_REVENUE_TOPUP_FEE', charge.id)) + (await netOf('TAX_PAYABLE_VAT', charge.id))).toBe(FEE_CENTS);
  });
});

describe('Colegio con ánimo de lucro (Sprint 5.22b, decisiones 42 y 51)', () => {
  it('no recibe aportaciones mensuales nuevas, aunque tenga una campaña publicada de antes', async () => {
    const org = await createOrganization(db, { legalForm: 'SCHOOL_OWNER', ley49: false, paycometSplitId: uniqueId('split'), kybStatus: 'VERIFIED' });
    createdOrganizations.push(org.id);
    await createInitiative(db, org.id, { status: 'FUNDRAISING', format: 'BUDGET', goalCents: 1_000_000, closesAt: new Date(Date.now() + 120 * DAY_MS) });
    const family = await createUser(db);
    const result = await startPledge({ db, provider: mock, keyring: TEST_KEYRING, hmacSecret: TEST_HMAC_SECRET }, { orgSlug: org.slug, initiativeId: null, amountCents: 1_000, months: 9, fiscal: null, locale: 'es', terms }, { session: { userId: family.id, email: family.email }, ip: freshIp() });
    expect(result).toEqual({ status: 'NOT_FOUND' });
    expect(await db.walletSubscription.count({ where: { organizationId: org.id } })).toBe(0);
  });
});

describe('Desistimiento pedido por email (decisión 107)', () => {
  it('el Super-Admin la encuentra por el email y la cancela con el día del email: dentro de los 14 días devuelve la gestión; fuera, no; nunca un día futuro', async () => {
    const inside = await activePledge();
    const { actor } = await verifiedSuperadmin(db, new Date(), 'pledge.withdrawal');
    const found = await lookupPledgesForWithdrawal(db, actor, { email: inside.family.email.toUpperCase() });
    expect(found).toMatchObject({ status: 'FOUND', pledges: [{ id: inside.pledge.id, monthlyAmountCents: 1_000, feePerMonthCents: FEE_CENTS }] });
    expect(JSON.stringify(found)).not.toContain(inside.family.email);

    const madridToday = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const tomorrow = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(Date.now() + DAY_MS));
    expect(await cancelPledgeForWithdrawal(cancelDeps(), actor, { pledgeId: inside.pledge.id, email: inside.family.email, day: tomorrow })).toEqual({ status: 'FUTURE_DAY' });
    // Un día que no existe no se acepta; y con el email de otra persona no se toca su aportación (auditoría de seguridad del 5.15).
    expect(await cancelPledgeForWithdrawal(cancelDeps(), actor, { pledgeId: inside.pledge.id, email: inside.family.email, day: '2026-02-30' })).toEqual({ status: 'INVALID' });
    const stranger = await createUser(db);
    expect(await cancelPledgeForWithdrawal(cancelDeps(), actor, { pledgeId: inside.pledge.id, email: stranger.email, day: madridToday })).toEqual({ status: 'NOT_FOUND' });
    expect(await db.walletSubscription.findUniqueOrThrow({ where: { id: inside.pledge.id }, select: { status: true } })).toEqual({ status: 'ACTIVE' });
    expect(await cancelPledgeForWithdrawal(cancelDeps(), actor, { pledgeId: inside.pledge.id, email: inside.family.email, day: madridToday })).toMatchObject({ status: 'CANCELLED', feeRefundCents: FEE_CENTS, withinWindow: true, chargesAfterRequest: 0 });
    expect(await db.walletSubscription.findUniqueOrThrow({ where: { id: inside.pledge.id } })).toMatchObject({ status: 'CANCELLED', statusReason: 'WITHDRAWAL_REQUEST' });
    expect(await db.outboxMessage.findUniqueOrThrow({ where: { idempotencyKey: `pledge.cancelled:${inside.pledge.id}` }, select: { payloadJson: true } })).toMatchObject({ payloadJson: { reason: 'WITHDRAWAL_REQUEST', feeRefundCents: FEE_CENTS } });
    expect(await db.auditLog.count({ where: { action: 'pledge.withdrawal_cancelled', targetId: String(inside.pledge.id), actorUserId: actor.userId } })).toBe(1);
    expect(await db.auditLog.count({ where: { action: 'pledge.withdrawal_lookup', actorUserId: actor.userId } })).toBe(1);
    // Ya cancelada, no se vuelve a cancelar.
    expect(await cancelPledgeForWithdrawal(cancelDeps(), actor, { pledgeId: inside.pledge.id, email: inside.family.email, day: madridToday })).toEqual({ status: 'NOT_FOUND' });

    // Un email que llegó 20 días después del primer pago: se cancela, sin devolver la gestión.
    const outside = await activePledge();
    await db.walletSubscription.update({ where: { id: outside.pledge.id }, data: { activatedAt: new Date(Date.now() - 20 * DAY_MS) } });
    expect(await cancelPledgeForWithdrawal(cancelDeps(), actor, { pledgeId: outside.pledge.id, email: outside.family.email, day: madridToday })).toMatchObject({ status: 'CANCELLED', feeRefundCents: 0, withinWindow: false });
  });
});

describe('Mi Hucha apagada con aportaciones vivas (decisión 106)', () => {
  it('un alta que espera su primer pago se cancela con su aviso propio; si el pago entra después, la gestión se devuelve', async () => {
    const org = await createOrganization(db, { paycometSplitId: uniqueId('split'), kybStatus: 'VERIFIED' });
    createdOrganizations.push(org.id);
    const campaign = await createInitiative(db, org.id, { status: 'FUNDRAISING', format: 'BUDGET', goalCents: 1_000_000, closesAt: new Date(Date.now() + 120 * DAY_MS) });
    const family = await createUser(db);
    const order = orderOf(await startPledge({ db, provider: mock, keyring: TEST_KEYRING, hmacSecret: TEST_HMAC_SECRET }, { orgSlug: org.slug, initiativeId: null, amountCents: 1_000, months: 9, fiscal: null, locale: 'es', terms }, { session: { userId: family.id, email: family.email }, ip: freshIp() }));
    const pending = await db.walletSubscription.findFirstOrThrow({ where: { userId: family.id, organizationId: org.id } });
    await setHuchaMode('DISABLED');
    try {
      await stopPledgesWhileDisabled(cancelDeps(), { now: new Date(), limit: 500 });
      expect(await db.walletSubscription.findUniqueOrThrow({ where: { id: pending.id } })).toMatchObject({ status: 'CANCELLED', statusReason: 'SERVICE_DISABLED', activatedAt: null });
      expect(await db.outboxMessage.findUniqueOrThrow({ where: { idempotencyKey: `pledge.cancelled:${pending.id}` }, select: { payloadJson: true } })).toMatchObject({ payloadJson: { reason: 'SERVICE_DISABLED', feeRefundCents: 0, outcome: 'NOT_STARTED' } });
      // El primer pago se confirma ya apagada: cuenta como donación y su gestión queda aprobada para devolver.
      expect(await settleSimulatedPayment(db, mock, { orgSlug: org.slug, initiativeId: campaign.id, order, signature: signPaymentSimulator(TEST_HMAC_SECRET, order), approve: true }, { hmacSecret: TEST_HMAC_SECRET, qrSecret: QR_SECRET, keyring: TEST_KEYRING })).toBe('SETTLED');
      const charge = await db.contribution.findUniqueOrThrow({ where: { paycometOrder: order } });
      expect(charge.status).toBe('COMPLETED');
      expect(await db.partialRefund.findUniqueOrThrow({ where: { contributionId: charge.id } })).toMatchObject({ reason: 'PLEDGE_FEE_WITHDRAWAL', amountCents: FEE_CENTS, status: 'PENDING' });
      expect((await db.walletSubscription.findUniqueOrThrow({ where: { id: pending.id } })).activatedAt).not.toBeNull();
      expect(await netOf('KORUM_REVENUE_TOPUP_FEE', charge.id)).toBe(0);
    } finally {
      await setHuchaMode('PLEDGE');
    }
  });

  it('apagarla pide confirmar; confirmada, cada aportación viva se cancela con su email y, en sus 14 días, la gestión vuelve', async () => {
    const live = await activePledge();
    const { actor } = await verifiedSuperadmin(db, new Date(), 'settings.update');
    const version = (await db.platformSetting.findUniqueOrThrow({ where: { key: 'hucha.mode' }, select: { version: true } })).version;
    const error = await saveSettingsSection(db, actor, { section: 'hucha', values: { 'hucha.mode': 'DISABLED' }, versions: { 'hucha.mode': version }, confirmations: [] }, { paycometMode: 'mock', fallbacks: {} }).then(
      () => null,
      (caught: unknown) => caught
    );
    expect(error).toBeInstanceOf(SettingsRejectedError);
    expect((error as SettingsRejectedError).reason).toBe('HUCHA_SHUTDOWN_CONFIRMATION_REQUIRED');

    await saveSettingsSection(db, actor, { section: 'hucha', values: { 'hucha.mode': 'DISABLED' }, versions: { 'hucha.mode': version }, confirmations: ['huchaShutdown'] }, { paycometMode: 'mock', fallbacks: {} });
    invalidateSettingsCache('hucha.mode');
    try {
      const stopped = await stopPledgesAndRefund(cancelDeps(), async () => '127.0.0.1', { now: new Date(), limit: 500, actorUserId: actor.userId });
      expect(stopped.cancelled).toBeGreaterThanOrEqual(1);
      expect(stopped.refundContributionIds).toContain(live.charge.id);
      expect(await db.walletSubscription.findUniqueOrThrow({ where: { id: live.pledge.id } })).toMatchObject({ status: 'CANCELLED', statusReason: 'SERVICE_DISABLED' });
      expect(await db.partialRefund.findUniqueOrThrow({ where: { contributionId: live.charge.id } })).toMatchObject({ status: 'REFUNDED', amountCents: FEE_CENTS, causedByKorum: true });
      expect(await db.outboxMessage.findUniqueOrThrow({ where: { idempotencyKey: `pledge.cancelled:${live.pledge.id}` }, select: { payloadJson: true } })).toMatchObject({ payloadJson: { reason: 'SERVICE_DISABLED', feeRefundCents: FEE_CENTS } });
      // Con Mi Hucha apagada, la tarea diaria no cobra y no deja ninguna viva.
      const jobDeps: JobDeps = { ...testJobDeps(), paymentProvider: async () => mock, invoicingProvider: () => { throw new Error('sin facturación'); }, refundOriginalIp: async () => '127.0.0.1' };
      await monthlyTopupHandler({ db, now: new Date(), batchSize: 100, deps: jobDeps });
      expect(await db.walletSubscription.count({ where: { organizationId: { in: createdOrganizations }, status: { in: ['ACTIVE', 'PAUSED', 'PENDING'] } } })).toBe(0);
    } finally {
      await setHuchaMode('PLEDGE');
    }
  });
});

describe('Condiciones propias de la aportación mensual (§10)', () => {
  it('una versión nueva se aplica a los 30 días, exige «qué cambia» y avisa por email a quien tiene una aportación viva', async () => {
    const live = await activePledge();
    const ROLLBACK = new Error('deshacer: no se deja una versión nueva en el archivo compartido');
    const now = new Date();
    const current = await db.legalDocumentVersion.findFirstOrThrow({ where: { document: 'condiciones-aportacion-mensual', locale: 'es' }, orderBy: { publishedAt: 'desc' }, select: { version: true, markdown: true } });
    const next = '2099-01-01';
    await expect(inTransaction(db, (tx) => archiveLegalVersion(tx, { document: 'condiciones-aportacion-mensual', locale: 'es', version: next, markdown: `${current.markdown}\n\nCambio.`, now }))).rejects.toBeInstanceOf(LegalVersionConflictError);
    await expect(
      inTransaction(db, async (tx) => {
        const archived = await archiveLegalVersion(tx, { document: 'condiciones-aportacion-mensual', locale: 'es', version: next, markdown: `${current.markdown}\n\nCambio.`, now, changeSummary: 'Baja la gestión.' });
        expect(archived.effectiveAt.getTime()).toBe(now.getTime() + 30 * DAY_MS);
        expect(archived.notices).toBeGreaterThanOrEqual(1);
        const notice = await tx.outboxMessage.findUnique({ where: { idempotencyKey: `pledge.termsChange:es:${next}:${live.pledge.id}` }, select: { templateKey: true, payloadJson: true } });
        expect(notice).toMatchObject({ templateKey: 'pledge.termsChange', payloadJson: { version: next, changeSummary: 'Baja la gestión.' } });
        throw ROLLBACK;
      })
    ).rejects.toBe(ROLLBACK);
    expect(current.version).not.toBe(next);
  });
});

describe('salud de precios tras devolver la gestión (revisión del CI del 2026-11-28)', () => {
  it('un cobro con la gestión devuelta no cuenta en el margen de Mi Hucha: su pasarela no es un precio mal puesto', async () => {
    // Las pruebas de arriba devuelven la gestión de varios cobros (su ingreso vuelve a 0 y la pasarela se queda). Sin excluirlos, el margen real de Mi Hucha
    // quedaba en negativo y la salud de precios de la consola, que corre después en el CI, avisaba de un margen negativo que no es de la tarifa.
    const withdrawn = await db.partialRefund.count({ where: { reason: 'PLEDGE_FEE_WITHDRAWAL' } });
    expect(withdrawn).toBeGreaterThan(0);
    expect((await loadRealSourceMargins(db)).huchaTopupFeeCents ?? 0).toBeGreaterThanOrEqual(0);
  });
});
