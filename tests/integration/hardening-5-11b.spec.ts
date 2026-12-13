import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { KorumPrismaClient } from '@/lib/prisma';
import { formatBankDateTime, MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { handlePaymentWebhook } from '@/services/payments/paycomet-webhook.service';
import { PaymentProviderError } from '@/services/payments/payment-provider';
import { executePendingRefund, refundContribution } from '@/services/payments/payment-reversals';
import { postJournal } from '@/core/finance/ledger.service';
import { splitTransferLines } from '@/core/finance/payment-journals';
import { pspReconciliationHandler } from '@/core/jobs/handlers/psp-reconciliation';
import { checkSplits } from '@/core/jobs/handlers/refund-split-checks';
import { createInitiative, createOrganization, createTestClient, testJobDeps, uniqueId } from './test-database';

/**
 * Sprint 5.11b (P18, QA-PAY16) · endurecimiento del dinero contra PostgreSQL real.
 *
 * - **Conciliación:** las devoluciones de PAYCOMET frente a sus asientos (una hecha dos veces avisa) y los asientos de reparto frente a sus repartos.
 * - **Doble reembolso:** un aviso de devolución fallida que llega tarde (o con el reloj de PAYCOMET adelantado) solo libera la reserva del primer intento. En un
 *   reintento, la reserva se queda y la resuelve una persona: el aviso podría ser del intento anterior y soltar el que está en curso devolvería dos veces.
 */

const secrets = { accountCode: 'KORUMOCK', terminal: '1', password: 'contraseña-de-integración' };
const IP = '10.0.0.1';
const HOUR = 3_600_000;
let db: KorumPrismaClient;
let mock: MockPaycometProvider;

beforeAll(async () => {
  db = createTestClient();
  mock = new MockPaycometProvider({ secrets });
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
});

afterAll(async () => {
  await db.$disconnect();
});

async function cancelledDonation(amountCents = 2_500) {
  const organization = await createOrganization(db, { paycometSplitId: uniqueId('split'), kybStatus: 'VERIFIED' });
  const initiative = await createInitiative(db, organization.id, { status: 'FUNDRAISING', goalCents: 100_000 });
  const contribution = await db.contribution.create({
    data: { organizationId: organization.id, initiativeId: initiative.id, fiscalYear: 2026, type: 'DONATION', amountCents, totalChargedCents: amountCents, paymentMethod: 'BIZUM', paycometOrder: uniqueId('ORD'), status: 'PENDING', guestEmail: `${uniqueId('donante')}@pruebas.example` }
  });
  const paid = mock.buildNotification({ kind: 'PAYMENT', order: contribution.paycometOrder!, amountCents });
  expect(await handlePaymentWebhook(db, mock, paid.rawBody, paid.contentType)).toEqual({ status: 200, outcome: 'PROCESSED' });
  await db.initiative.update({ where: { id: initiative.id }, data: { status: 'CANCELLED' } });
  return contribution;
}

const refundFailedNotice = (order: string, amountCents: number, at: Date) => mock.buildNotification({ kind: 'REFUND', order, amountCents, response: 'KO', bankDateTime: formatBankDateTime(at) });

describe('QA-PAY16 · un aviso de devolución fallida atrasado no provoca un segundo reembolso', () => {
  it('rechazo, reintento sin respuesta y el aviso del primer intento con el reloj de PAYCOMET 2 h adelantado: la reserva se queda', async () => {
    const contribution = await cancelledDonation();
    const rejecting = new MockPaycometProvider({ secrets, failRefund: new PaymentProviderError('rechazo', '1001', false) });
    expect(await refundContribution(db, rejecting, contribution.id, IP)).toMatchObject({ refunded: false, outcome: 'REJECTED' });

    // El reintento se corta: no se sabe si PAYCOMET lo hizo, así que queda reservado.
    const cut = new MockPaycometProvider({ secrets, failRefund: new PaymentProviderError('corte', 'NETWORK', true) });
    expect(await executePendingRefund(db, cut, contribution.id, IP)).toMatchObject({ outcome: 'UNKNOWN' });

    // Llega el fallo del primer intento, fechado por un reloj que va 2 horas por delante del de KORUM.
    const late = refundFailedNotice(contribution.paycometOrder!, 2_500, new Date(Date.now() + 2 * HOUR));
    expect((await handlePaymentWebhook(db, mock, late.rawBody, late.contentType)).status).toBe(200);

    const third = new MockPaycometProvider({ secrets });
    expect(await executePendingRefund(db, third, contribution.id, IP)).toEqual({ refunded: false, outcome: 'IN_PROGRESS' });
    expect(third.calls).toHaveLength(0);
    expect((await db.contribution.findUniqueOrThrow({ where: { id: contribution.id } })).refundSendingAt).not.toBeNull();
  });

  it('el primer intento sin respuesta sí se libera con su aviso de fallo, y se puede volver a pedir', async () => {
    const contribution = await cancelledDonation();
    const cut = new MockPaycometProvider({ secrets, failRefund: new PaymentProviderError('corte', 'NETWORK', true) });
    expect(await refundContribution(db, cut, contribution.id, IP)).toMatchObject({ outcome: 'UNKNOWN' });
    const failed = refundFailedNotice(contribution.paycometOrder!, 2_500, new Date(Date.now() + 60_000));
    await handlePaymentWebhook(db, mock, failed.rawBody, failed.contentType);
    const retry = new MockPaycometProvider({ secrets });
    expect(await executePendingRefund(db, retry, contribution.id, IP)).toMatchObject({ refunded: true });
    expect(retry.calls).toHaveLength(1);
  });
});

describe('QA-PAY16 · la conciliación diaria compara también devoluciones y repartos', () => {
  const reconcile = (provider: MockPaycometProvider, now: Date) => pspReconciliationHandler({ db, now, batchSize: 1000, deps: { paymentProvider: async () => provider, invoicingProvider: () => { throw new Error('sin facturación'); }, refundOriginalIp: async () => IP, ...testJobDeps() } });
  const openAlert = (dedupeKey: string) => db.opsAlert.count({ where: { dedupeKey, status: 'OPEN' } });

  it('una devolución hecha dos veces en PAYCOMET avisa; una asentada que PAYCOMET no tiene, también; una normal, no', { timeout: 120_000 }, async () => {
    const recon = new MockPaycometProvider({ secrets });
    const [twice, missing, normal] = [await cancelledDonation(), await cancelledDonation(1_500), await cancelledDonation(800)];
    for (const contribution of [twice, missing, normal]) expect(await refundContribution(db, recon, contribution.id, IP)).toMatchObject({ refunded: true });
    // La primera sale dos veces; de la segunda, PAYCOMET no sabe nada.
    recon.registerRefund(twice.paycometOrder!, 2_500);
    recon.forgetRefunds(missing.paycometOrder!);
    // Cuatro horas después, ya fuera del margen.
    const result = await reconcile(recon, new Date(Date.now() + 4 * HOUR));
    expect(result.detail).toMatchObject({ refundDifferences: expect.any(Number) });
    expect(await openAlert(`RECONCILIATION_MISMATCH:REFUND_MISSING_LOCALLY:${twice.paycometOrder}:2500`)).toBe(1);
    expect(await openAlert(`RECONCILIATION_MISMATCH:REFUND_MISSING_AT_PSP:${missing.paycometOrder}:1500`)).toBe(1);
    const noisy = await db.opsAlert.findMany({ where: { dedupeKey: { startsWith: 'RECONCILIATION_MISMATCH:REFUND_', contains: normal.paycometOrder! }, status: 'OPEN', type: 'RECONCILIATION_MISMATCH' }, select: { dedupeKey: true } });
    expect(noisy.map((alert) => alert.dedupeKey)).toEqual([]);
  });

  it('un asiento de reparto sin su reparto hecho avisa; los repartos hechos con su asiento, no', async () => {
    const organization = await createOrganization(db);
    const orphanKey = `payment:split:${2_000_000_000 + Math.floor(Math.random() * 100_000_000)}`;
    await postJournal(db, { organizationId: organization.id, idempotencyKey: orphanKey, kind: 'SPLIT_PAYOUT_ORGANIZATION', description: 'Reparto sin su fila (prueba de conciliación)', occurredAt: new Date(), createdById: 'system', lines: splitTransferLines(organization.id, 100) });
    const before = await db.opsAlert.count({ where: { type: 'RECONCILIATION_MISMATCH', status: 'OPEN', dedupeKey: { startsWith: 'RECONCILIATION_MISMATCH:SPLIT_LEDGER_MISMATCH:' } } });
    await checkSplits(db, { from: new Date(Date.now() - HOUR), now: new Date(Date.now() + 60_000) });
    expect(await openAlert(`RECONCILIATION_MISMATCH:SPLIT_LEDGER_MISMATCH:CAMPAIGN:${orphanKey.slice('payment:split:'.length)}`)).toBe(1);
    expect(await db.opsAlert.count({ where: { type: 'RECONCILIATION_MISMATCH', status: 'OPEN', dedupeKey: { startsWith: 'RECONCILIATION_MISMATCH:SPLIT_LEDGER_MISMATCH:' } } })).toBe(before + 1);
  });
});
