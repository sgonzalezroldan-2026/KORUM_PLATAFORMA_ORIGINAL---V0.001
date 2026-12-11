import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { massRefundHandler } from '@/core/jobs/handlers/mass-refund';
import { checkEntityRiskRates, checkRefundsPayable, flagStuckNotices } from '@/core/jobs/handlers/refund-checks';
import type { JobDeps } from '@/core/jobs/job-types';
import { raiseAlert } from '@/core/jobs/ops-alerts';
import type { KorumPrismaClient } from '@/lib/prisma';
import { heldRefundAlertKey } from '@/core/finance/partial-refund-review-rules';
import { stuckNoticeOf } from '@/repositories/console.repository';
import { loadRefundCosts } from '@/services/admin/refund-cost-facts';
import { saveRefundFee, saveRiskThresholds } from '@/services/admin/paycomet-costs.service';
import { GlobalRulesRejectedError } from '@/services/admin/global-rules.service';
import { MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { handlePaymentWebhook } from '@/services/payments/paycomet-webhook.service';
import { refundContribution } from '@/services/payments/payment-reversals';
import { createInitiative, createOrganization, createTestClient, createUser, testJobDeps, uniqueId, verifiedSuperadmin } from './test-database';

/**
 * Sprint 5.20a3 contra PostgreSQL real (N26, N39, N47; decisiones 72 y 175 a 178):
 *
 * - QA-PAY25 · el coste por devolución de PAYCOMET se asienta una vez con cada devolución confirmada, nunca con un contracargo, y el motor de reglas lo guarda
 *   con su auditoría.
 * - QA-PAY26 · el aviso de riesgo de cada entidad: contracargos y devoluciones provocadas sobre sus cobros de 90 días; nunca las de una campaña fallida.
 * - QA-PAY24 · lo pendiente de devolver cuadra por entidad, y un aviso de PAYCOMET atascado abre su alerta.
 * - QA-FIN11 · el coste de devolver sale del libro mayor.
 * - N47 · las devoluciones que esperan su reintento no dejan atrás a las demás.
 *
 * La base es compartida: las cifras globales se comparan antes y después, y los umbrales y el coste vuelven a su valor al terminar.
 */

const secrets = { accountCode: 'KORUMOCK', terminal: '1', password: 'contraseña-de-integración-devoluciones' };
const DAY = 86_400_000;
const DEFAULT_THRESHOLDS = { chargebackAlertBps: 100, chargebackAlertMin: 2, refundAlertBps: 1_000, refundAlertMin: 5 };
let db: KorumPrismaClient;
let mock: MockPaycometProvider;
let jobDeps: JobDeps;

beforeAll(async () => {
  db = createTestClient();
  mock = new MockPaycometProvider({ secrets });
  jobDeps = { ...testJobDeps(), paymentProvider: async () => mock, invoicingProvider: () => { throw new Error('sin facturación'); }, refundOriginalIp: async () => '10.0.0.1' };
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: { refundFeeCents: 0, chargebackFeeCents: 0, ...DEFAULT_THRESHOLDS } });
});

afterAll(async () => {
  await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { refundFeeCents: 0, chargebackFeeCents: 0, ...DEFAULT_THRESHOLDS } });
  await db.$disconnect();
});

async function setup() {
  const organization = await createOrganization(db, { paycometSplitId: uniqueId('split'), kybStatus: 'VERIFIED' });
  const initiative = await createInitiative(db, organization.id, { status: 'FUNDRAISING', goalCents: 100_000 });
  return { organization, initiative };
}

const deliver = (kind: 'PAYMENT' | 'REFUND' | 'CHARGEBACK', order: string, amountCents: number) => {
  const { rawBody, contentType } = mock.buildNotification({ kind, order, amountCents });
  return handlePaymentWebhook(db, mock, rawBody, contentType);
};

async function paidDonation(organizationId: string, initiativeId: number, amountCents = 2_500) {
  const contribution = await db.contribution.create({
    data: { organizationId, initiativeId, fiscalYear: 2026, type: 'DONATION', amountCents, totalChargedCents: amountCents, paymentMethod: 'BIZUM', paycometOrder: uniqueId('ORD'), status: 'PENDING' }
  });
  expect(await deliver('PAYMENT', contribution.paycometOrder!, amountCents)).toEqual({ status: 200, outcome: 'PROCESSED' });
  return contribution;
}

const refundFeeJournals = (contributionId: number) => db.ledgerJournal.count({ where: { kind: 'REFUND_FEE', contributionId } });

describe('QA-PAY25 · coste por devolución de PAYCOMET (decisión 175)', () => {
  it('el motor de reglas lo guarda con el Super-Admin verificado, sin pisar a otra persona y con su auditoría; es una tarifa: se avisa a quien no tiene uno propio (decisión 208)', async () => {
    const { actor } = await verifiedSuperadmin(db, new Date(), 'rules.refund_fee_update');
    // Dos entidades con su firmante: una sigue el coste general y la otra tiene el suyo (Sprint 5.20c2b, N56).
    const general = await createOrganization(db, { paycometSplitId: uniqueId('split'), kybStatus: 'VERIFIED' });
    const own = await createOrganization(db, { paycometSplitId: uniqueId('split'), kybStatus: 'VERIFIED', refundFeeCents: 40 });
    for (const organization of [general, own]) {
      const signer = await createUser(db, { twoFactorEnabled: true });
      await db.organizationMember.create({ data: { organizationId: organization.id, userId: signer.id, role: 'DIRECTOR' } });
    }
    const notices = (organizationId: string) => db.outboxMessage.findMany({ where: { organizationId, templateKey: 'tariff.changed' }, select: { payloadJson: true } });
    const startedAt = new Date();
    try {
      expect(await saveRefundFee(db, actor, { feeCents: 35, expectedCents: 0 })).toBe(true);
      expect((await db.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' } })).refundFeeCents).toBe(35);
      const audit = await db.auditLog.findFirstOrThrow({ where: { action: 'rules.refund_fee_updated', actorUserId: actor.userId }, orderBy: { id: 'desc' } });
      expect(audit.metadataJson).toEqual({ changes: { refundFeeCents: { from: 0, to: 35 } }, emailsQueued: '[redactado]' });
      // La que sigue el general recibe el aviso con el cambio y mueve su «vigentes desde»; la que tiene el suyo, no.
      expect(await notices(general.id)).toEqual([{ payloadJson: expect.objectContaining({ scope: 'GLOBAL', changes: [{ key: 'refundFeeCents', from: 0, to: 35 }] }) }]);
      expect(await notices(own.id)).toEqual([]);
      expect((await db.organization.findUniqueOrThrow({ where: { id: general.id } })).tariffsChangedAt?.getTime()).toBeGreaterThanOrEqual(startedAt.getTime());
      expect((await db.organization.findUniqueOrThrow({ where: { id: own.id } })).tariffsChangedAt).toBeNull();
      // Lo mismo otra vez no cambia nada ni deja otra auditoría; con lo que se veía antes, otra persona ya lo cambió.
      expect(await saveRefundFee(db, actor, { feeCents: 35, expectedCents: 35 })).toBe(false);
      await expect(saveRefundFee(db, actor, { feeCents: 50, expectedCents: 0 })).rejects.toMatchObject({ reason: 'STALE' });
      await expect(saveRefundFee(db, actor, { feeCents: 100_001, expectedCents: 35 })).rejects.toBeInstanceOf(GlobalRulesRejectedError);
      await expect(saveRefundFee(db, actor, { feeCents: 12.5, expectedCents: 35 })).rejects.toMatchObject({ reason: 'INVALID' });
      expect(await db.auditLog.count({ where: { action: 'rules.refund_fee_updated', actorUserId: actor.userId } })).toBe(1);
    } finally {
      await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { refundFeeCents: 0 } });
      // Los avisos de este cambio global se quedan sin enviar en la base compartida: fuera, para no contar en otras pruebas.
      await db.outboxMessage.deleteMany({ where: { templateKey: 'tariff.changed', status: 'PENDING', createdAt: { gte: startedAt } } });
    }
  });

  it('una devolución entera lo asienta una sola vez y guarda por qué se devolvió; un contracargo no; a 0 € no se asienta nada', async () => {
    await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { refundFeeCents: 35 } });
    try {
      const { organization, initiative } = await setup();
      const refunded = await paidDonation(organization.id, initiative.id);
      const disputed = await paidDonation(organization.id, initiative.id);
      expect((await deliver('CHARGEBACK', disputed.paycometOrder!, 2_500)).status).toBe(200);
      await db.initiative.update({ where: { id: initiative.id }, data: { status: 'REFUNDING' } });
      expect(await refundContribution(db, mock, refunded.id, '10.0.0.1')).toMatchObject({ refunded: true });
      expect(await refundContribution(db, mock, refunded.id, '10.0.0.1')).toEqual({ refunded: false, outcome: 'ALREADY_REFUNDED' });

      expect(await refundFeeJournals(refunded.id)).toBe(1);
      const fee = await db.ledgerJournal.findUniqueOrThrow({ where: { idempotencyKey: `payment:refund-fee:${refunded.id}` }, include: { entries: true } });
      expect(fee.entries.map(({ account, direction, amountCents, organizationId }) => ({ account, direction, amountCents, organizationId })).sort((a, b) => a.account.localeCompare(b.account))).toEqual([
        { account: 'PSP_CLEARING', direction: 'CREDIT', amountCents: 35, organizationId: organization.id },
        { account: 'REFUND_FEES_EXPENSE', direction: 'DEBIT', amountCents: 35, organizationId: organization.id }
      ]);
      expect(await db.contribution.findUniqueOrThrow({ where: { id: refunded.id } })).toMatchObject({ status: 'REFUNDED', refundCause: 'CAMPAIGN_FAILED' });
      // El contracargo tiene su propia tasa (decisión 72), nunca la de devolver.
      expect(await refundFeeJournals(disputed.id)).toBe(0);
      expect((await db.contribution.findUniqueOrThrow({ where: { id: disputed.id } })).refundCause).toBeNull();

      await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { refundFeeCents: 0 } });
      const free = await setup();
      const another = await paidDonation(free.organization.id, free.initiative.id);
      await db.initiative.update({ where: { id: free.initiative.id }, data: { status: 'REFUNDING' } });
      expect(await refundContribution(db, mock, another.id, '10.0.0.1')).toMatchObject({ refunded: true });
      expect(await refundFeeJournals(another.id)).toBe(0);
    } finally {
      await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { refundFeeCents: 0 } });
    }
  });
});

describe('QA-FIN11 · el coste de devolver sale del libro mayor (decisión 72)', () => {
  it('una campaña fallida suma su pasarela y lo que cobra PAYCOMET por devolver; un contracargo, su tasa', async () => {
    await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { refundFeeCents: 40, chargebackFeeCents: 1_500 } });
    try {
      const before = await loadRefundCosts(db);
      const { organization, initiative } = await setup();
      const donations = [await paidDonation(organization.id, initiative.id, 2_500), await paidDonation(organization.id, initiative.id, 5_000)];
      const other = await setup();
      const disputed = await paidDonation(other.organization.id, other.initiative.id, 3_000);
      expect((await deliver('CHARGEBACK', disputed.paycometOrder!, 3_000)).status).toBe(200);
      await db.initiative.update({ where: { id: initiative.id }, data: { status: 'REFUNDING' } });
      for (const donation of donations) expect(await refundContribution(db, mock, donation.id, '10.0.0.1')).toMatchObject({ refunded: true });

      // La comisión de PAYCOMET de cada cobro devuelto, leída de su propio asiento.
      const gateway = await db.escrowLedgerEntry.aggregate({ where: { account: 'GATEWAY_FEES_EXPENSE', direction: 'DEBIT', journal: { contributionId: { in: donations.map((row) => row.id) } } }, _sum: { amountCents: true } });
      const gatewayCents = gateway._sum.amountCents ?? 0;
      expect(gatewayCents).toBeGreaterThan(0);
      const after = await loadRefundCosts(db);
      expect(after.refundedGatewayCents - before.refundedGatewayCents).toBe(gatewayCents);
      expect(after.refundFeesCents - before.refundFeesCents).toBe(80);
      expect(after.chargebackFeesCents - before.chargebackFeesCents).toBe(1_500);
      expect(after.failedCampaigns - before.failedCampaigns).toBe(1);
      expect(after.failedCampaignsCostCents - before.failedCampaignsCostCents).toBe(gatewayCents + 80);
      expect(after.totalCostCents).toBe(Math.max(0, after.refundedGatewayCents + after.refundLossesCents + after.refundFeesCents - after.recoveredFromEntitiesCents) + after.chargebackLossesCents + after.chargebackFeesCents);
    } finally {
      await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { refundFeeCents: 0, chargebackFeeCents: 0 } });
    }
  });
});

describe('N120 · la campaña que KORUM devuelve por una suspensión no es una campaña fallida', () => {
  it('desde su auditoría, antes de la primera devolución, como en el BI', async () => {
    const before = await loadRefundCosts(db);
    const { organization, initiative } = await setup();
    await db.initiative.update({ where: { id: initiative.id }, data: { status: 'REFUNDING' } });
    expect((await loadRefundCosts(db)).failedCampaigns - before.failedCampaigns).toBe(1);
    // La decisión del Super-Admin deja su auditoría al pasar a «en devolución»; aún no hay ningún cobro devuelto con la causa KORUM_SUSPENSION.
    await db.auditLog.create({ data: { actorType: 'USER', actorUserId: null, organizationId: organization.id, action: 'initiative.status_changed', targetType: 'Initiative', targetId: String(initiative.id), metadataJson: { from: 'FUNDRAISING', to: 'REFUNDING', reason: 'SUSPENSION_REFUND' } } });
    expect((await loadRefundCosts(db)).failedCampaigns - before.failedCampaigns).toBe(0);
  });
});

describe('QA-PAY24 · conciliación de las devoluciones pendientes (N39)', () => {
  it('una devolución aprobada sin asiento no cuadra con el libro: alerta crítica por entidad que se cierra sola al cuadrar', async () => {
    const { organization, initiative } = await setup();
    const key = `RECONCILIATION_MISMATCH:REFUNDS:${organization.id}`;
    // Un cobro marcado para devolver sin su asiento de aprobación: el libro no tiene nada pendiente de devolver para esta entidad.
    const ghost = await db.contribution.create({
      data: { organizationId: organization.id, initiativeId: initiative.id, fiscalYear: 2026, type: 'DONATION', amountCents: 1_000, totalChargedCents: 1_000, paymentMethod: 'BIZUM', status: 'REFUND_PENDING', refundCause: 'CAMPAIGN_FAILED' }
    });
    await checkRefundsPayable(db, new Date());
    const alert = await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: key } });
    expect(alert).toMatchObject({ type: 'RECONCILIATION_MISMATCH', severity: 'CRITICAL', status: 'OPEN', organizationId: organization.id });
    expect(alert.detailJson).toEqual({ kind: 'REFUNDS_PAYABLE_MISMATCH', ledgerCents: 0, pendingCents: 1_000 });

    await db.contribution.update({ where: { id: ghost.id }, data: { status: 'FAILED', refundCause: null } });
    await checkRefundsPayable(db, new Date());
    expect((await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: key } })).status).toBe('RESOLVED');
  });

  it('un aviso de devolución de PAYCOMET sin asentar más de un día abre su alerta; asentado, se cierra', async () => {
    const { organization, initiative } = await setup();
    const donation = await paidDonation(organization.id, initiative.id);
    const now = new Date();
    const event = await db.webhookEvent.create({
      data: { provider: 'paycomet', externalEventId: uniqueId('evento'), signatureValid: true, status: 'FAILED', receivedAt: new Date(now.getTime() - 2 * DAY), payloadJson: { Response: 'OK', TransactionType: '2', Order: donation.paycometOrder } }
    });
    // Uno reciente todavía no se considera atascado.
    const recent = await db.webhookEvent.create({
      data: { provider: 'paycomet', externalEventId: uniqueId('evento'), signatureValid: true, status: 'FAILED', receivedAt: new Date(now.getTime() - 3_600_000), payloadJson: { Response: 'OK', TransactionType: '106', Order: donation.paycometOrder } }
    });
    try {
      await flagStuckNotices(db, now);
      const alert = await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `PAYMENT_NOTICE_STUCK:${event.id}` } });
      expect(alert).toMatchObject({ type: 'PAYMENT_NOTICE_STUCK', severity: 'CRITICAL', status: 'OPEN', organizationId: organization.id });
      expect(alert.detailJson).toEqual({ order: donation.paycometOrder, notice: 'REFUND', receivedAt: event.receivedAt.toISOString() });
      // La consola lee del detalle el pedido y desde cuándo está atascado.
      expect(stuckNoticeOf(alert.type, alert.detailJson)).toEqual({ notice: 'REFUND', order: donation.paycometOrder, receivedAt: event.receivedAt.toISOString(), amountCents: null });
      expect(await db.opsAlert.findUnique({ where: { dedupeKey: `PAYMENT_NOTICE_STUCK:${recent.id}` } })).toBeNull();

      await db.webhookEvent.update({ where: { id: event.id }, data: { status: 'PROCESSED', processedAt: now } });
      await flagStuckNotices(db, now);
      expect((await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `PAYMENT_NOTICE_STUCK:${event.id}` } })).status).toBe('RESOLVED');
    } finally {
      await db.webhookEvent.updateMany({ where: { id: { in: [event.id, recent.id] } }, data: { status: 'PROCESSED', processedAt: now } });
    }
  });
});

describe('QA-PAY24 · un aviso ya explicado no está atascado (N39)', () => {
  it('el cobro ya devuelto, ya en contracargo o con su devolución parcial retenida en revisión: sin alerta de aviso atascado', async () => {
    const now = new Date();
    const failed = await setup();
    const refunded = await paidDonation(failed.organization.id, failed.initiative.id);
    await db.initiative.update({ where: { id: failed.initiative.id }, data: { status: 'REFUNDING' } });
    expect(await refundContribution(db, mock, refunded.id, '10.0.0.1')).toMatchObject({ refunded: true });
    const other = await setup();
    const disputed = await paidDonation(other.organization.id, other.initiative.id);
    expect((await deliver('CHARGEBACK', disputed.paycometOrder!, 2_500)).status).toBe(200);
    const held = await paidDonation(other.organization.id, other.initiative.id);
    await raiseAlert(db, { type: 'RECONCILIATION_MISMATCH', severity: 'CRITICAL', dedupeKey: heldRefundAlertKey(held.id), organizationId: other.organization.id, targetType: 'Contribution', targetId: String(held.id), detail: {} }, now);

    const old = new Date(now.getTime() - 2 * DAY);
    const notice = (order: string, type: '2' | '106') =>
      db.webhookEvent.create({ data: { provider: 'paycomet', externalEventId: uniqueId('evento'), signatureValid: true, status: 'FAILED', receivedAt: old, payloadJson: { Response: 'OK', TransactionType: type, Order: order, Amount: '2500' } } });
    const events = [await notice(refunded.paycometOrder!, '2'), await notice(disputed.paycometOrder!, '106'), await notice(held.paycometOrder!, '106')];
    // El mismo cobro ya devuelto, pero con un aviso por otro importe: el banco movió algo que el libro no refleja.
    const otherAmount = await db.webhookEvent.create({
      data: { provider: 'paycomet', externalEventId: uniqueId('evento'), signatureValid: true, status: 'FAILED', receivedAt: old, payloadJson: { Response: 'OK', TransactionType: '2', Order: refunded.paycometOrder, Amount: '1000' } }
    });
    try {
      await flagStuckNotices(db, now);
      for (const event of events) expect(await db.opsAlert.findUnique({ where: { dedupeKey: `PAYMENT_NOTICE_STUCK:${event.id}` } })).toBeNull();
      expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `PAYMENT_NOTICE_STUCK:${otherAmount.id}` } })).toMatchObject({ status: 'OPEN', severity: 'CRITICAL' });
    } finally {
      await db.webhookEvent.updateMany({ where: { id: { in: [...events.map((event) => event.id), otherAmount.id] } }, data: { status: 'PROCESSED', processedAt: now } });
      await flagStuckNotices(db, now);
      await db.opsAlert.updateMany({ where: { dedupeKey: heldRefundAlertKey(held.id) }, data: { status: 'RESOLVED', resolvedAt: now } });
    }
  });
});

describe('QA-PAY26 · aviso de riesgo por entidad (decisiones 176 a 178)', () => {
  /** Cobros de una entidad ya asentados por otras vías: solo cuenta lo que dicen las filas (tipo, estado, motivo y fecha). */
  const inert: number[] = [];
  async function charges(organizationId: string, initiativeId: number, rows: Array<{ status: 'COMPLETED' | 'REFUNDED'; refundCause?: 'EVENT_CANCELLED' | 'CAMPAIGN_FAILED'; createdAt?: Date }>) {
    for (const row of rows) {
      const created = await db.contribution.create({ data: { organizationId, initiativeId, fiscalYear: 2026, type: 'TICKET', amountCents: 500, totalChargedCents: 500, paymentMethod: 'CARD', paycometOrder: uniqueId('ORD'), ...row } });
      if (row.status === 'COMPLETED') inert.push(created.id);
    }
  }

  it('contracargos y devoluciones provocadas abren su aviso; las de una campaña fallida y los cobros de hace más de 90 días no cuentan; al bajar del umbral se cierra', async () => {
    const now = new Date();
    const disputed = await setup();
    for (const donation of [await paidDonation(disputed.organization.id, disputed.initiative.id), await paidDonation(disputed.organization.id, disputed.initiative.id)]) {
      expect((await deliver('CHARGEBACK', donation.paycometOrder!, 2_500)).status).toBe(200);
    }
    const cancelled = await setup();
    await charges(cancelled.organization.id, cancelled.initiative.id, [...Array.from({ length: 5 }, () => ({ status: 'REFUNDED' as const, refundCause: 'EVENT_CANCELLED' as const })), ...Array.from({ length: 5 }, () => ({ status: 'COMPLETED' as const }))]);
    const failed = await setup();
    await charges(failed.organization.id, failed.initiative.id, Array.from({ length: 10 }, () => ({ status: 'REFUNDED' as const, refundCause: 'CAMPAIGN_FAILED' as const })));
    const old = await setup();
    await charges(old.organization.id, old.initiative.id, Array.from({ length: 6 }, () => ({ status: 'REFUNDED' as const, refundCause: 'EVENT_CANCELLED' as const, createdAt: new Date(now.getTime() - 91 * DAY) })));

    try {
      await checkEntityRiskRates(db, now);
      const chargebacks = await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `ENTITY_RISK_RATE:CHARGEBACKS:${disputed.organization.id}` } });
      expect(chargebacks).toMatchObject({ type: 'ENTITY_RISK_RATE', severity: 'WARNING', status: 'OPEN' });
      expect(chargebacks.detailJson).toMatchObject({ kind: 'CHARGEBACKS', count: 2, charges: 2, rateBps: 10_000, windowDays: 90 });
      const refunds = await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `ENTITY_RISK_RATE:REFUNDS:${cancelled.organization.id}` } });
      expect(refunds.detailJson).toMatchObject({ kind: 'REFUNDS', count: 5, charges: 10, rateBps: 5_000, thresholdBps: 1_000, minimum: 5 });
      for (const organizationId of [failed.organization.id, old.organization.id]) expect(await db.opsAlert.count({ where: { type: 'ENTITY_RISK_RATE', organizationId } })).toBe(0);
      // Sin email a la entidad: solo la consola (decisión 178).
      expect(await db.outboxMessage.count({ where: { organizationId: { in: [disputed.organization.id, cancelled.organization.id] }, templateKey: { contains: 'risk' } } })).toBe(0);

      // El Super-Admin sube el mínimo de devoluciones a 6: la entidad queda por debajo y su aviso se cierra en la siguiente pasada.
      const { actor } = await verifiedSuperadmin(db, now, 'rules.risk_alerts_update');
      expect(await saveRiskThresholds(db, actor, { thresholds: { ...DEFAULT_THRESHOLDS, refundAlertMin: 6 }, expected: DEFAULT_THRESHOLDS })).toBe(true);
      const audit = await db.auditLog.findFirstOrThrow({ where: { action: 'rules.risk_alerts_updated', actorUserId: actor.userId } });
      expect(audit.metadataJson).toEqual({ changes: { refundAlertMin: { from: 5, to: 6 } } });
      await expect(saveRiskThresholds(db, actor, { thresholds: DEFAULT_THRESHOLDS, expected: DEFAULT_THRESHOLDS })).rejects.toMatchObject({ reason: 'STALE' });
      await expect(saveRiskThresholds(db, actor, { thresholds: { ...DEFAULT_THRESHOLDS, refundAlertBps: 0 }, expected: { ...DEFAULT_THRESHOLDS, refundAlertMin: 6 } })).rejects.toMatchObject({ reason: 'INVALID', fields: ['refundAlertBps'] });
      await checkEntityRiskRates(db, now);
      expect((await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `ENTITY_RISK_RATE:REFUNDS:${cancelled.organization.id}` } })).status).toBe('RESOLVED');
      expect((await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `ENTITY_RISK_RATE:CHARGEBACKS:${disputed.organization.id}` } })).status).toBe('OPEN');
    } finally {
      await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: DEFAULT_THRESHOLDS });
      // Las filas sin asiento no deben llegar a ninguna devolución de otra prueba.
      await db.contribution.updateMany({ where: { id: { in: inert } }, data: { status: 'FAILED' } });
      await db.opsAlert.updateMany({ where: { type: 'ENTITY_RISK_RATE', status: 'OPEN', organizationId: { in: [disputed.organization.id, cancelled.organization.id] } }, data: { status: 'RESOLVED', resolvedAt: new Date() } });
    }
  });
});

describe('N47 · las devoluciones que esperan su reintento no dejan atrás a las demás', () => {
  it('con más rechazos esperando que el tamaño de la lectura, la devolución de otra campaña sale igual', { timeout: 240_000 }, async () => {
    const now = new Date();
    const waiting = await setup();
    // Cinco cobros rechazados hace un momento: esperan su reintento. Con lotes de 1, la lectura es de 4: antes la llenaban ellos y no salía nada más.
    const rejected: Awaited<ReturnType<typeof paidDonation>>[] = [];
    for (let index = 0; index < 5; index += 1) rejected.push(await paidDonation(waiting.organization.id, waiting.initiative.id, 500));
    await db.initiative.update({ where: { id: waiting.initiative.id }, data: { status: 'REFUNDING' } });
    for (const row of rejected) {
      await raiseAlert(db, { type: 'REFUND_REJECTED', severity: 'CRITICAL', dedupeKey: `REFUND_REJECTED:${row.id}`, organizationId: waiting.organization.id, targetType: 'Contribution', targetId: String(row.id), detail: { code: 'MOCK_REJECT' } }, now);
    }
    const due = await setup();
    const donation = await paidDonation(due.organization.id, due.initiative.id);
    await db.initiative.update({ where: { id: due.initiative.id }, data: { status: 'REFUNDING' } });

    try {
      let rounds = 0;
      while ((await db.contribution.findUniqueOrThrow({ where: { id: donation.id } })).status !== 'REFUNDED') {
        rounds += 1;
        if (rounds > 60) throw new Error('La devolución de la otra campaña no salió');
        // La base se comparte: una aportación rota que otro archivo dejó en una campaña en devolución hace fallar esa vuelta (la tarea relanza su fallo al final,
        // como debe) y después espera su reintento. Lo que se comprueba aquí es que la devolución de esta campaña sale igual.
        await massRefundHandler({ db, now, batchSize: 1, deps: jobDeps }).catch(() => undefined);
      }
      // Las que esperan siguen esperando: ni se aprobaron ni se pidieron a PAYCOMET.
      for (const row of rejected) expect((await db.contribution.findUniqueOrThrow({ where: { id: row.id } })).status).toBe('COMPLETED');
      expect(mock.calls.filter((call) => call.operation === 'refund' && rejected.some((row) => row.paycometOrder === call.order))).toHaveLength(0);
    } finally {
      // Cobros de verdad, con su asiento: la tarea los devolverá cuando les toque, como a cualquier otro.
      await db.opsAlert.updateMany({ where: { dedupeKey: { in: rejected.map((row) => `REFUND_REJECTED:${row.id}`) } }, data: { status: 'RESOLVED', resolvedAt: new Date() } });
    }
  });
});
