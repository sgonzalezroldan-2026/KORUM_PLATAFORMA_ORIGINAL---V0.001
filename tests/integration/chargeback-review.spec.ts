import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getAccountBalance, getBalancesByAccount, getTrialBalance } from '@/core/finance/ledger.service';
import { calculateRealRevenueFromLedger } from '@/core/finance/bi-analytics.service';
import { SuperadminRequiredError } from '@/core/security/superadmin-guard';
import type { KorumPrismaClient } from '@/lib/prisma';
import { getConsoleChargebacks } from '@/repositories/console.repository';
import { TenantAccessError } from '@/repositories/tenant-guard';
import { ChargebackDecisionError, loadChargebackCases, RESOLVED_MAX_PAGE, RESOLVED_PAGE_SIZE, resolveChargebackCase } from '@/services/admin/chargeback-cases.service';
import { adjustEntityDebt } from '@/services/admin/entity-debts-admin.service';
import { loadDebtsConsole } from '@/services/admin/entity-debts-console';
import { saveChargebackFee } from '@/services/admin/chargeback-fee.service';
import { GlobalRulesRejectedError } from '@/services/admin/global-rules.service';
import { loadDossier } from '@/services/dossier/dossier.service';
import { MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { handlePaymentWebhook } from '@/services/payments/paycomet-webhook.service';
import { refundContribution } from '@/services/payments/payment-reversals';
import { checkChargebackCases } from '@/core/jobs/handlers/chargeback-checks';
import { evidenceDueDate, reviewRequestDeadline } from '@/core/finance/chargeback-case-review-rules';
import { createInitiative, createOrganization, createTestClient, signerOf, table, uniqueId, verifiedSuperadmin } from './test-database';
import { cifSequence, ensureCompanyAddress, INVOICING, restoreSettings, setIssuer, snapshotSettings, stubInvoicingEnv } from './invoice-support';

/**
 * QA-PAY17 · Sprint 5.19b (decisión 53; tasas, decisión 72). Un contracargo de algo ya liquidado (o ya devuelto) deja de asumirse al momento: queda en
 * `CHARGEBACKS_IN_REVIEW`, abre un caso con su alerta y su petición de información a la entidad, y el Super-Admin lo cierra con el segundo factor reciente
 * (ganado, lo asume KORUM o se reclama a la entidad lo que llegó a la campaña), con su asiento, su auditoría y el resultado a la entidad. Contra PostgreSQL real.
 */

const secrets = { accountCode: 'KORUMOCK', terminal: '1', password: 'contraseña-de-integración' };
const IP = '10.0.0.1';
const EXPLANATION = 'El evento no se celebró en la fecha anunciada y no se avisó a las familias.';
let db: KorumPrismaClient;
let mock: MockPaycometProvider;

beforeAll(async () => {
  db = createTestClient();
  mock = new MockPaycometProvider({ secrets });
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: { chargebackFeeCents: 0 } });
});

afterAll(async () => {
  await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { chargebackFeeCents: 0 } });
  await db.$disconnect();
});

const deliver = (kind: 'PAYMENT' | 'CHARGEBACK', order: string, amountCents: number) => {
  const { rawBody, contentType } = mock.buildNotification({ kind, order, amountCents });
  // Con el secreto del QR: el cobro de una entrada emite su pase.
  return handlePaymentWebhook(db, mock, rawBody, contentType, new Date(), { qrSecret: 'integration-qr-hmac-secret-0123456789ab' });
};

async function paidDonation(organizationId: string, initiativeId: number, amountCents = 2_500, guaranteeCents = 180) {
  const contribution = await db.contribution.create({
    data: {
      organizationId, initiativeId, fiscalYear: 2026, type: 'DONATION', amountCents, guaranteeContributionCents: guaranteeCents, totalChargedCents: amountCents + guaranteeCents,
      paymentMethod: 'BIZUM', paycometOrder: uniqueId('ORD'), status: 'PENDING', guestEmail: `${uniqueId('donante')}@pruebas.example`
    }
  });
  expect(await deliver('PAYMENT', contribution.paycometOrder!, contribution.totalChargedCents)).toEqual({ status: 200, outcome: 'PROCESSED' });
  return contribution;
}

/** Una campaña lograda y ya liquidada a la entidad (basta una liquidación hecha: el dinero ya no está en la hucha), con su persona firmante. */
async function settledCampaign() {
  const organization = await createOrganization(db, { paycometSplitId: uniqueId('split'), kybStatus: 'VERIFIED' });
  const director = await signerOf(db, organization.id);
  const initiative = await createInitiative(db, organization.id, { status: 'FUNDRAISING', goalCents: 100_000 });
  const contribution = await paidDonation(organization.id, initiative.id);
  const payout = await db.escrowPayout.create({ data: { purposeConfirmedAt: new Date(), organizationId: organization.id, initiativeId: initiative.id, destinationType: 'ORGANIZATION', beneficiaryName: 'AMPA', netPaidCents: 2_500, korumFeeSettledCents: 0, status: 'EXECUTED' } });
  return { organization, director, initiative, contribution, payout };
}

const balance = async (account: 'CHARGEBACKS_IN_REVIEW' | 'CHARGEBACK_LOSSES' | 'ORG_CLAIMS_RECEIVABLE' | 'CHARGEBACK_FEES_EXPENSE', organizationId: string) => (await getAccountBalance(db, account, { organizationId })).balanceCents;
const caseOf = (contributionId: number) => db.chargebackCase.findUniqueOrThrow({ where: { contributionId } });
const outbox = (organizationId: string, templateKey: string) => db.outboxMessage.findMany({ where: { organizationId, templateKey }, select: { payloadJson: true, toAddress: true } });

describe('QA-PAY17 · al llegar el contracargo de algo ya liquidado', () => {
  it('no se asume al momento: queda en revisión, abre el caso con su alerta y su auditoría, y se pide información a quien firma sin datos de quien pagó', async () => {
    const { organization, initiative, contribution, payout } = await settledCampaign();
    expect(await deliver('CHARGEBACK', contribution.paycometOrder!, 2_680)).toMatchObject({ status: 200 });

    expect(await balance('CHARGEBACK_LOSSES', organization.id)).toBe(0);
    expect(await balance('CHARGEBACKS_IN_REVIEW', organization.id)).toBe(2_680);
    const opened = await caseOf(contribution.id);
    // De los 26,80 € retirados, 25,00 € llegaron a la campaña; 1,80 € eran la aportación voluntaria a KORUM.
    expect(opened).toMatchObject({ kind: 'SETTLED', status: 'OPEN', amountCents: 2_680, claimableCents: 2_500, feeCents: 0, organizationId: organization.id, initiativeId: initiative.id });
    expect(opened.entityAskedAt).not.toBeNull();
    // A la entidad no se le descuenta nada: su liquidación sigue igual.
    expect(await db.escrowPayout.findUniqueOrThrow({ where: { id: payout.id } })).toMatchObject({ netPaidCents: 2_500, status: 'EXECUTED' });
    expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `CHARGEBACK_IN_REVIEW:case:${opened.id}` } })).toMatchObject({ type: 'CHARGEBACK_IN_REVIEW', status: 'OPEN', organizationId: organization.id });
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: 'chargeback.case_opened', targetId: String(opened.id) } });
    expect(audit).toMatchObject({ actorType: 'WEBHOOK', organizationId: organization.id, targetType: 'ChargebackCase' });
    const messages = await outbox(organization.id, 'chargeback.caseOpened');
    expect(messages).toHaveLength(1);
    expect(messages[0]!.payloadJson).toEqual({ caseId: opened.id, initiativeId: initiative.id, contributionId: contribution.id, amountCents: 2_500, chargedAt: opened.chargedAt.toISOString(), sent: true, evidenceDue: evidenceDueDate(opened.openedAt) });
    expect(JSON.stringify([audit.metadataJson, messages[0]!.payloadJson])).not.toContain('@');
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it('un contracargo repetido no abre otro caso; uno de una campaña sin liquidar sigue como siempre, sin caso', async () => {
    const { organization, contribution } = await settledCampaign();
    await deliver('CHARGEBACK', contribution.paycometOrder!, 2_680);
    await deliver('CHARGEBACK', contribution.paycometOrder!, 2_680);
    expect(await db.chargebackCase.count({ where: { contributionId: contribution.id } })).toBe(1);
    expect(await balance('CHARGEBACKS_IN_REVIEW', organization.id)).toBe(2_680);

    const open = await createInitiative(db, organization.id, { status: 'FUNDRAISING', goalCents: 100_000 });
    const live = await paidDonation(organization.id, open.id);
    await deliver('CHARGEBACK', live.paycometOrder!, 2_680);
    expect(await db.chargebackCase.count({ where: { contributionId: live.id } })).toBe(0);
    expect((await db.initiative.findUniqueOrThrow({ where: { id: open.id } })).raisedCents).toBe(0);
    expect(await balance('CHARGEBACKS_IN_REVIEW', organization.id)).toBe(2_680);
  });

  it('un cobro ya devuelto: el caso se abre sin nada que reclamar y sin pedir nada a la entidad', async () => {
    const organization = await createOrganization(db, { paycometSplitId: uniqueId('split'), kybStatus: 'VERIFIED' });
    await signerOf(db, organization.id);
    const initiative = await createInitiative(db, organization.id, { status: 'FUNDRAISING', goalCents: 100_000 });
    const contribution = await paidDonation(organization.id, initiative.id);
    await db.initiative.update({ where: { id: initiative.id }, data: { status: 'REFUNDING' } });
    await refundContribution(db, mock, contribution.id, IP);
    await deliver('CHARGEBACK', contribution.paycometOrder!, 2_680);
    const opened = await caseOf(contribution.id);
    expect(opened).toMatchObject({ kind: 'ALREADY_REFUNDED', amountCents: 2_680, claimableCents: 0, entityAskedAt: null });
    expect(await outbox(organization.id, 'chargeback.caseOpened')).toHaveLength(0);
    // Tampoco sale en su registro de actividad: la auditoría es solo de la consola.
    expect(await db.auditLog.count({ where: { action: 'chargeback.case_opened', targetId: String(opened.id) } })).toBe(0);
    expect(await db.auditLog.count({ where: { action: 'chargeback.case_opened_internal', targetId: String(opened.id) } })).toBe(1);
  });

  it('la fecha del cobro es la de su confirmación, y sin nadie que firme no consta que se pidiera información ni que se avisara del resultado', async () => {
    const organization = await createOrganization(db, { paycometSplitId: uniqueId('split'), kybStatus: 'VERIFIED' });
    const initiative = await createInitiative(db, organization.id, { status: 'FUNDRAISING', goalCents: 100_000 });
    const contribution = await paidDonation(organization.id, initiative.id);
    await db.escrowPayout.create({ data: { purposeConfirmedAt: new Date(), organizationId: organization.id, initiativeId: initiative.id, destinationType: 'ORGANIZATION', beneficiaryName: 'AMPA', netPaidCents: 2_500, korumFeeSettledCents: 0, status: 'EXECUTED' } });
    await deliver('CHARGEBACK', contribution.paycometOrder!, 2_680);
    const payin = await db.ledgerJournal.findFirstOrThrow({ where: { contributionId: contribution.id, kind: 'PAYIN_DONATION' } });
    const opened = await caseOf(contribution.id);
    expect(opened).toMatchObject({ claimableCents: 2_500, entityAskedAt: null, chargedAt: payin.occurredAt });
    expect((await loadChargebackCases(db)).open.find((item) => item.id === opened.id)).toMatchObject({ entityAsked: false, chargedAt: payin.occurredAt.toISOString() });
    const { actor } = await verifiedSuperadmin(db);
    expect(await resolveChargebackCase(db, actor, opened.id, { outcome: 'ASSUMED_BY_KORUM', korumReason: 'DEFENSE_NOT_SUBMITTED', explanation: EXPLANATION })).toMatchObject({ entityNotified: false });
    expect((await caseOf(contribution.id)).resultNotifiedAt).toBeNull();
    expect((await loadChargebackCases(db)).resolved.find((item) => item.id === opened.id)).toMatchObject({ resultNotified: false });
    expect(await db.auditLog.findFirstOrThrow({ where: { action: 'chargeback.case_resolved', targetId: String(opened.id) } })).toMatchObject({ metadataJson: expect.objectContaining({ entityNotified: false }) });
  });

  it('una entrada de un evento ya liquidado: se puede reclamar el precio de la entrada, nunca los Gastos de gestión digital', async () => {
    const organization = await createOrganization(db, { paycometSplitId: uniqueId('split'), kybStatus: 'VERIFIED' });
    await signerOf(db, organization.id);
    const event = await createInitiative(db, organization.id, { status: 'FUNDRAISING', format: 'TICKETING', ticketSubtype: 'EVENT', goalCents: 50_000, ticketMax: 100, ticketPriceCents: 500 });
    const ticket = await db.contribution.create({
      data: { organizationId: organization.id, initiativeId: event.id, fiscalYear: 2026, type: 'TICKET', ticketQuantity: 1, amountCents: 500, totalChargedCents: 555, paymentMethod: 'CARD', paycometOrder: uniqueId('ORD'), status: 'PENDING', guestEmail: `${uniqueId('comprador')}@pruebas.example` }
    });
    expect(await deliver('PAYMENT', ticket.paycometOrder!, 555)).toEqual({ status: 200, outcome: 'PROCESSED' });
    await db.escrowPayout.create({ data: { purposeConfirmedAt: new Date(), organizationId: organization.id, initiativeId: event.id, destinationType: 'ORGANIZATION', beneficiaryName: 'AMPA', netPaidCents: 500, korumFeeSettledCents: 0, status: 'EXECUTED' } });
    await deliver('CHARGEBACK', ticket.paycometOrder!, 555);
    expect(await caseOf(ticket.id)).toMatchObject({ kind: 'SETTLED', chargedCents: 555, amountCents: 555, claimableCents: 500 });
  });

  it('la tasa de PAYCOMET del motor de reglas se asienta con cada contracargo como coste de KORUM y cuenta en el BI', async () => {
    await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { chargebackFeeCents: 1_500 } });
    try {
      const { organization, contribution } = await settledCampaign();
      await deliver('CHARGEBACK', contribution.paycometOrder!, 2_680);
      expect(await balance('CHARGEBACK_FEES_EXPENSE', organization.id)).toBe(1_500);
      expect(await caseOf(contribution.id)).toMatchObject({ feeCents: 1_500 });
      // También sin liquidar (sin caso), una sola vez aunque se repita el aviso.
      const open = await createInitiative(db, organization.id, { status: 'FUNDRAISING', goalCents: 100_000 });
      const live = await paidDonation(organization.id, open.id);
      await deliver('CHARGEBACK', live.paycometOrder!, 2_680);
      await deliver('CHARGEBACK', live.paycometOrder!, 2_680);
      expect(await balance('CHARGEBACK_FEES_EXPENSE', organization.id)).toBe(3_000);
      const revenue = calculateRealRevenueFromLedger(await getBalancesByAccount(db, { organizationId: organization.id }));
      // Lo que está en revisión aún no es pérdida: solo las tasas cuentan como coste de contracargos.
      expect(revenue.chargebackLossesCents).toBe(3_000);
    } finally {
      await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { chargebackFeeCents: 0 } });
    }
  });
});

describe('QA-PAY17 · cierre del caso por el Super-Admin', () => {
  it('reclamar a la entidad: lo que llegó a la campaña queda como su deuda y el resto es pérdida de KORUM; alerta cerrada, auditoría y resultado con su motivo', async () => {
    const { organization, initiative, contribution } = await settledCampaign();
    await deliver('CHARGEBACK', contribution.paycometOrder!, 2_680);
    const opened = await caseOf(contribution.id);
    const { actor, admin } = await verifiedSuperadmin(db);

    expect(await resolveChargebackCase(db, actor, opened.id, { outcome: 'CLAIMED_FROM_ENTITY', reason: 'EVENT_NOT_HELD', explanation: EXPLANATION })).toEqual({ outcome: 'CLAIMED_FROM_ENTITY', claimedCents: 2_500, entityNotified: true });
    expect(await balance('CHARGEBACKS_IN_REVIEW', organization.id)).toBe(0);
    expect(await balance('ORG_CLAIMS_RECEIVABLE', organization.id)).toBe(2_500);
    expect(await balance('CHARGEBACK_LOSSES', organization.id)).toBe(180);
    expect(await caseOf(contribution.id)).toMatchObject({ status: 'RESOLVED', outcome: 'CLAIMED_FROM_ENTITY', claimReason: 'EVENT_NOT_HELD', claimedCents: 2_500, explanation: EXPLANATION, resolvedById: admin.id });
    expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `CHARGEBACK_IN_REVIEW:case:${opened.id}` } })).toMatchObject({ status: 'RESOLVED' });
    expect(await db.auditLog.findFirstOrThrow({ where: { action: 'chargeback.case_resolved', targetId: String(opened.id) } })).toMatchObject({ actorType: 'USER', actorUserId: admin.id, organizationId: organization.id });
    const result = await outbox(organization.id, 'chargeback.caseResolved');
    const resolvedAt = (await caseOf(contribution.id)).resolvedAt!;
    // Sin tasa de PAYCOMET (0 €), la deuda es lo que llegó a la campaña, sin líneas de tasa; con el plazo para pedir la revisión (decisión 226).
    expect(result.map((message) => message.payloadJson)).toEqual([
      { caseId: opened.id, initiativeId: initiative.id, contributionId: contribution.id, outcome: 'CLAIMED_FROM_ENTITY', amountCents: 2_500, reason: 'EVENT_NOT_HELD', totalCents: 2_500, reviewDeadline: reviewRequestDeadline(resolvedAt), explanation: EXPLANATION }
    ]);
    expect((await caseOf(contribution.id)).resultNotifiedAt).not.toBeNull();
    // La apertura y el cierre salen en el expediente de la aportación (por su contributionId).
    expect(await db.auditLog.count({ where: { action: { in: ['chargeback.case_opened', 'chargeback.case_resolved'] }, metadataJson: { path: ['contributionId'], equals: contribution.id } } })).toBe(2);
    expect((await getTrialBalance(db)).balanced).toBe(true);

    // Y nace su deuda (Sprint 5.20c, decisión 190): lo reclamado, con su plazo y su aviso. Rebajarla es pérdida de KORUM, sin factura que rectificar (decisión 193).
    const debt = await db.entityDebt.findUniqueOrThrow({ where: { chargebackCaseId: opened.id } });
    expect(debt).toMatchObject({ organizationId: organization.id, initiativeId: initiative.id, origin: 'CHARGEBACK_CLAIM', originalCents: 2_500, outstandingCents: 2_500, settledAt: null });
    // Con la tasa a 0 € no hay factura de la tasa (decisión 225).
    expect(await db.invoice.count({ where: { entityDebtId: debt.id } })).toBe(0);
    expect((await outbox(organization.id, 'debt.created')).map((message) => message.payloadJson)).toContainEqual({ debtId: debt.id, initiativeId: initiative.id, origin: 'CHARGEBACK_CLAIM', amountCents: 2_500, dueAt: debt.dueAt.toISOString() });
    expect(await adjustEntityDebt(db, actor, debt.id, { action: 'REDUCE', reason: 'CASE_REVIEW', amountCents: 500, expectedOutstandingCents: 2_500, explanation: EXPLANATION })).toMatchObject({ outstandingCents: 2_000, rectificationNumber: null });
    expect(await balance('ORG_CLAIMS_RECEIVABLE', organization.id)).toBe(2_000);
    expect(await balance('CHARGEBACK_LOSSES', organization.id)).toBe(680);
    await checkChargebackCases(db, new Date());
    expect(await db.opsAlert.count({ where: { organizationId: organization.id, type: 'RECONCILIATION_MISMATCH', status: 'OPEN' } })).toBe(0);

    // Cerrado, ya no se cierra otra vez ni cambia (la base de datos tampoco lo deja).
    await expect(resolveChargebackCase(db, actor, opened.id, { outcome: 'WON', explanation: EXPLANATION })).rejects.toMatchObject({ reason: 'NOT_OPEN' });
    await expect(db.$executeRawUnsafe(`UPDATE ${table('ChargebackCase')} SET "explanation" = 'Otra explicación distinta de la que se dio.' WHERE "id" = ${opened.id}`)).rejects.toThrow(/ya no se puede cambiar/);
    await expect(db.$executeRawUnsafe(`DELETE FROM ${table('ChargebackCase')} WHERE "id" = ${opened.id}`)).rejects.toThrow(/no se borra/);
  });

  it('ganado ante el banco: el dinero vuelve a PAYCOMET y nadie pierde nada; lo asume KORUM: pérdida entera; los dos avisan a la entidad sin importe reclamado', async () => {
    const won = await settledCampaign();
    await deliver('CHARGEBACK', won.contribution.paycometOrder!, 2_680);
    const assumed = await settledCampaign();
    await deliver('CHARGEBACK', assumed.contribution.paycometOrder!, 2_680);
    const { actor } = await verifiedSuperadmin(db);

    await resolveChargebackCase(db, actor, (await caseOf(won.contribution.id)).id, { outcome: 'WON', explanation: 'PAYCOMET ha devuelto el importe tras la disputa.' });
    expect(await balance('CHARGEBACKS_IN_REVIEW', won.organization.id)).toBe(0);
    expect(await balance('CHARGEBACK_LOSSES', won.organization.id)).toBe(0);
    expect(await balance('ORG_CLAIMS_RECEIVABLE', won.organization.id)).toBe(0);

    await resolveChargebackCase(db, actor, (await caseOf(assumed.contribution.id)).id, { outcome: 'ASSUMED_BY_KORUM', korumReason: 'PLATFORM_ERROR', explanation: 'Un fallo de la plataforma cobró dos veces el mismo pedido.' });
    expect(await balance('CHARGEBACK_LOSSES', assumed.organization.id)).toBe(2_680);
    expect(await balance('ORG_CLAIMS_RECEIVABLE', assumed.organization.id)).toBe(0);
    for (const { organization } of [won, assumed]) {
      const [message] = await outbox(organization.id, 'chargeback.caseResolved');
      expect(message!.payloadJson).not.toHaveProperty('reason');
      expect(message!.payloadJson).not.toHaveProperty('totalCents');
    }
    expect((await outbox(assumed.organization.id, 'chargeback.caseResolved'))[0]!.payloadJson).toMatchObject({ korumReason: 'PLATFORM_ERROR' });
    expect(await caseOf(assumed.contribution.id)).toMatchObject({ korumReason: 'PLATFORM_ERROR', claimFeeCents: null });
    expect((await getTrialBalance(db)).balanced).toBe(true);
  });

  it('un cobro ya devuelto no se puede reclamar a la entidad y su cierre no le avisa', async () => {
    const organization = await createOrganization(db, { paycometSplitId: uniqueId('split'), kybStatus: 'VERIFIED' });
    await signerOf(db, organization.id);
    const initiative = await createInitiative(db, organization.id, { status: 'FUNDRAISING', goalCents: 100_000 });
    const contribution = await paidDonation(organization.id, initiative.id);
    await db.initiative.update({ where: { id: initiative.id }, data: { status: 'REFUNDING' } });
    await refundContribution(db, mock, contribution.id, IP);
    await deliver('CHARGEBACK', contribution.paycometOrder!, 2_680);
    const opened = await caseOf(contribution.id);
    const { actor } = await verifiedSuperadmin(db);
    await expect(resolveChargebackCase(db, actor, opened.id, { outcome: 'CLAIMED_FROM_ENTITY', reason: 'OTHER_BREACH', explanation: EXPLANATION })).rejects.toMatchObject({ reason: 'OUTCOME_NOT_ALLOWED' });
    expect(await resolveChargebackCase(db, actor, opened.id, { outcome: 'ASSUMED_BY_KORUM', korumReason: 'NOTHING_REACHED_ENTITY', explanation: 'Doble devolución: el banco devolvió lo ya devuelto.' })).toMatchObject({ entityNotified: false });
    expect(await outbox(organization.id, 'chargeback.caseResolved')).toHaveLength(0);
    expect(await caseOf(contribution.id)).toMatchObject({ outcome: 'ASSUMED_BY_KORUM', claimableCents: 0 });
  });

  it('ganar solo se registra si lo que está en revisión es el cobro entero (también para la base de datos); un caso nace siempre abierto', async () => {
    const { organization, initiative, contribution } = await settledCampaign();
    // Un caso con solo una parte del cobro en revisión (como el de un comercio con dinero aún en su bolsa).
    const partial = await db.chargebackCase.create({ data: { contributionId: contribution.id, organizationId: organization.id, initiativeId: initiative.id, kind: 'SETTLED', chargedCents: 2_680, amountCents: 1_000, claimableCents: 1_000, chargedAt: new Date(), openedAt: new Date() } });
    const { actor } = await verifiedSuperadmin(db);
    await expect(resolveChargebackCase(db, actor, partial.id, { outcome: 'WON', explanation: EXPLANATION })).rejects.toMatchObject({ reason: 'OUTCOME_NOT_ALLOWED' });
    expect((await loadChargebackCases(db)).open.find((item) => item.id === partial.id)?.allowedOutcomes).toEqual(['ASSUMED_BY_KORUM', 'CLAIMED_FROM_ENTITY']);
    await expect(
      db.$executeRawUnsafe(`UPDATE ${table('ChargebackCase')} SET "status" = 'RESOLVED', "outcome" = 'WON', "explanation" = '${EXPLANATION}', "resolvedAt" = now(), "resolvedById" = 'alguien' WHERE "id" = ${partial.id}`)
    ).rejects.toThrow(/ChargebackCase_won_check/);
    const other = await paidDonation(organization.id, initiative.id);
    await expect(
      db.$executeRawUnsafe(
        `INSERT INTO ${table('ChargebackCase')} ("contributionId", "organizationId", "initiativeId", "kind", "status", "chargedCents", "amountCents", "claimableCents", "chargedAt", "openedAt", "outcome", "explanation", "resolvedAt", "resolvedById") VALUES (${other.id}, '${organization.id}', ${initiative.id}, 'SETTLED', 'RESOLVED', 2680, 2680, 0, now(), now(), 'ASSUMED_BY_KORUM', '${EXPLANATION}', now(), 'alguien')`
      )
    ).rejects.toThrow(/nace abierto/);
    // El caso hecho a mano no tiene asiento: la conciliación lo ve; cerrado sin reclamar, vuelve a cuadrar y no queda abierto para otras pruebas.
    expect(await checkChargebackCases(db, new Date())).toBeGreaterThanOrEqual(1);
    expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `RECONCILIATION_MISMATCH:CHARGEBACKS:${organization.id}` } })).toMatchObject({ status: 'OPEN' });
    // Lo asume KORUM solo con un motivo que encaje (decisión 224, también para la base): sin motivo, o «nada llegó a la entidad» con algo que reclamarle, no.
    await expect(db.chargebackCase.update({ where: { id: partial.id }, data: { status: 'RESOLVED', outcome: 'ASSUMED_BY_KORUM', explanation: EXPLANATION, resolvedAt: new Date(), resolvedById: 'pruebas' } })).rejects.toThrow(/KORUM_LOSS_REASON/);
    await expect(
      db.chargebackCase.update({ where: { id: partial.id }, data: { status: 'RESOLVED', outcome: 'ASSUMED_BY_KORUM', korumReason: 'NOTHING_REACHED_ENTITY', explanation: EXPLANATION, resolvedAt: new Date(), resolvedById: 'pruebas' } })
    ).rejects.toThrow(/KORUM_LOSS_REASON/);
    await expect(
      db.chargebackCase.update({ where: { id: partial.id }, data: { status: 'RESOLVED', outcome: 'CLAIMED_FROM_ENTITY', claimReason: 'DISPUTE_LOST', claimedCents: 1_000, explanation: EXPLANATION, resolvedAt: new Date(), resolvedById: 'pruebas' } })
    ).rejects.toThrow(/tasa de PAYCOMET/);
    await db.chargebackCase.update({ where: { id: partial.id }, data: { status: 'RESOLVED', outcome: 'ASSUMED_BY_KORUM', korumReason: 'DEFENSE_NOT_SUBMITTED', explanation: EXPLANATION, resolvedAt: new Date(), resolvedById: 'pruebas' } });
    await checkChargebackCases(db, new Date());
    expect(await db.opsAlert.findUniqueOrThrow({ where: { dedupeKey: `RECONCILIATION_MISMATCH:CHARGEBACKS:${organization.id}` } })).toMatchObject({ status: 'RESOLVED' });
  });

  it('con la liquidación aprobada pero aún sin enviar, no se reclama a la entidad y el aviso dice que se está enviando; enviada, sí', async () => {
    const organization = await createOrganization(db, { paycometSplitId: uniqueId('split'), kybStatus: 'VERIFIED' });
    await signerOf(db, organization.id);
    const initiative = await createInitiative(db, organization.id, { status: 'FUNDRAISING', goalCents: 100_000 });
    const contribution = await paidDonation(organization.id, initiative.id);
    const payout = await db.escrowPayout.create({ data: { purposeConfirmedAt: new Date(), organizationId: organization.id, initiativeId: initiative.id, destinationType: 'ORGANIZATION', beneficiaryName: 'AMPA', netPaidCents: 2_500, korumFeeSettledCents: 0, status: 'FAILED' } });
    await deliver('CHARGEBACK', contribution.paycometOrder!, 2_680);
    const opened = await caseOf(contribution.id);
    expect(opened).toMatchObject({ kind: 'SETTLED', claimableCents: 2_500 });
    const [message] = await outbox(organization.id, 'chargeback.caseOpened');
    expect(message!.payloadJson).toMatchObject({ sent: false });
    const row = (await loadChargebackCases(db)).open.find((item) => item.id === opened.id);
    expect(row).toMatchObject({ claimWaitsPayout: true, allowedOutcomes: ['WON', 'ASSUMED_BY_KORUM'] });
    const { actor } = await verifiedSuperadmin(db);
    await expect(resolveChargebackCase(db, actor, opened.id, { outcome: 'CLAIMED_FROM_ENTITY', reason: 'EVENT_NOT_HELD', explanation: EXPLANATION })).rejects.toMatchObject({ reason: 'OUTCOME_NOT_ALLOWED' });
    // Enviada por fin, ya se puede reclamar.
    await db.$executeRawUnsafe(`UPDATE ${table('EscrowPayout')} SET "status" = 'EXECUTED' WHERE "id" = ${payout.id}`);
    expect((await loadChargebackCases(db)).open.find((item) => item.id === opened.id)).toMatchObject({ claimWaitsPayout: false });
    expect(await resolveChargebackCase(db, actor, opened.id, { outcome: 'CLAIMED_FROM_ENTITY', reason: 'EVENT_NOT_HELD', explanation: EXPLANATION })).toMatchObject({ claimedCents: 2_500 });
    // Y la conciliación cuadra: lo reclamado en el libro es lo reclamado en el caso.
    await checkChargebackCases(db, new Date());
    expect(await db.opsAlert.findUnique({ where: { dedupeKey: `RECONCILIATION_MISMATCH:CHARGEBACKS:${organization.id}` } })).toBeNull();
  });

  it('dos cierres a la vez cierran una sola vez, con un solo asiento', async () => {
    const { organization, contribution } = await settledCampaign();
    await deliver('CHARGEBACK', contribution.paycometOrder!, 2_680);
    const opened = await caseOf(contribution.id);
    const { actor } = await verifiedSuperadmin(db);
    const results = await Promise.allSettled([
      resolveChargebackCase(db, actor, opened.id, { outcome: 'ASSUMED_BY_KORUM', korumReason: 'DEFENSE_NOT_SUBMITTED', explanation: EXPLANATION }),
      resolveChargebackCase(db, actor, opened.id, { outcome: 'WON', explanation: EXPLANATION })
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(ChargebackDecisionError);
    expect(await db.ledgerJournal.count({ where: { contributionId: contribution.id, kind: 'CHARGEBACK_RESOLUTION' } })).toBe(1);
    expect(await balance('CHARGEBACKS_IN_REVIEW', organization.id)).toBe(0);
  });

  it('sin el segundo factor reciente no se cierra nada; una decisión mal formada se rechaza sin tocar nada', async () => {
    const { contribution } = await settledCampaign();
    await deliver('CHARGEBACK', contribution.paycometOrder!, 2_680);
    const opened = await caseOf(contribution.id);
    const longAgo = new Date(Date.now() - 3 * 3_600_000);
    const { actor: stale } = await verifiedSuperadmin(db, longAgo);
    await expect(resolveChargebackCase(db, stale, opened.id, { outcome: 'WON', explanation: EXPLANATION })).rejects.toBeInstanceOf(SuperadminRequiredError);
    const { actor } = await verifiedSuperadmin(db);
    await expect(resolveChargebackCase(db, actor, opened.id, { outcome: 'WON', explanation: 'corta' })).rejects.toMatchObject({ reason: 'INVALID', fields: ['explanation'] });
    await expect(resolveChargebackCase(db, actor, opened.id, { outcome: 'CLAIMED_FROM_ENTITY', explanation: EXPLANATION })).rejects.toMatchObject({ reason: 'INVALID' });
    await expect(resolveChargebackCase(db, actor, 2_000_000_000, { outcome: 'WON', explanation: EXPLANATION })).rejects.toMatchObject({ reason: 'NOT_FOUND' });
    // 18 letras y un emoji son 19 caracteres para la base de datos: se rechaza en la aplicación con su motivo, no con un error de la base.
    await expect(resolveChargebackCase(db, actor, opened.id, { outcome: 'WON', explanation: `${'a'.repeat(18)}👍` })).rejects.toMatchObject({ reason: 'INVALID', fields: ['explanation'] });
    expect(await caseOf(contribution.id)).toMatchObject({ status: 'OPEN' });
  });
});

describe('QA-PAY17 · consola, expediente y tasa', () => {
  it('la bandeja solo la abre el Super-Admin con el segundo factor y no enseña datos de quien pagó', async () => {
    const { organization, contribution } = await settledCampaign();
    await deliver('CHARGEBACK', contribution.paycometOrder!, 2_680);
    const director = await signerOf(db, organization.id);
    await expect(getConsoleChargebacks(db, director)).rejects.toBeInstanceOf(TenantAccessError);
    const { admin } = await verifiedSuperadmin(db);
    await expect(getConsoleChargebacks(db, { kind: 'user', userId: admin.id, isSuperadmin: true, memberships: [], secondFactor: false })).rejects.toBeInstanceOf(TenantAccessError);
    const view = await getConsoleChargebacks(db, { kind: 'user', userId: admin.id, isSuperadmin: true, memberships: [], secondFactor: true });
    const row = view.open.find((item) => item.contributionId === contribution.id);
    expect(row).toMatchObject({ reference: `CB-${row!.id}`, amountCents: 2_680, claimableCents: 2_500, allowedOutcomes: ['WON', 'ASSUMED_BY_KORUM', 'CLAIMED_FROM_ENTITY'], paycometOrder: contribution.paycometOrder });
    expect(JSON.stringify(row)).not.toContain('@');
    expect(view.inReviewCents).toBeGreaterThanOrEqual(2_680);
  });

  it('las consultas de la entidad que citan la referencia se cuentan en su caso', async () => {
    const { organization, contribution } = await settledCampaign();
    await deliver('CHARGEBACK', contribution.paycometOrder!, 2_680);
    const opened = await caseOf(contribution.id);
    await db.supportTicket.create({ data: { ticketCode: uniqueId('SUP'), organizationId: organization.id, originLabel: 'Panel', target: 'SUPERADMIN', topic: 'PAYMENT', subject: `Sobre el cb-${opened.id}`, message: 'Adjuntamos las fotos del evento.', fromOrganization: true } });
    // Otra referencia que empieza igual («CB-12» dentro de «CB-123») no cuenta.
    await db.supportTicket.create({ data: { ticketCode: uniqueId('SUP'), organizationId: organization.id, originLabel: 'Panel', target: 'SUPERADMIN', topic: 'PAYMENT', subject: 'Otra consulta', message: `Sobre el CB-${opened.id}7, que es otro caso.`, fromOrganization: true } });
    const view = await loadChargebackCases(db);
    expect(view.open.find((item) => item.id === opened.id)).toMatchObject({ entityMessages: 1 });
  });

  it('el expediente de una entrada lleva las lecturas de su QR en la puerta y el caso', async () => {
    const organization = await createOrganization(db, { paycometSplitId: uniqueId('split'), kybStatus: 'VERIFIED' });
    const initiative = await createInitiative(db, organization.id, { status: 'FUNDRAISING', format: 'TICKETING', ticketSubtype: 'EVENT', goalCents: 50_000, ticketMax: 100, ticketPriceCents: 500 });
    const ticket = await db.contribution.create({
      data: { organizationId: organization.id, initiativeId: initiative.id, fiscalYear: 2026, type: 'TICKET', ticketQuantity: 2, amountCents: 1_000, totalChargedCents: 1_110, paymentMethod: 'CARD', paycometOrder: uniqueId('ORD'), status: 'PENDING', guestEmail: `${uniqueId('comprador')}@pruebas.example` }
    });
    expect(await deliver('PAYMENT', ticket.paycometOrder!, 1_110)).toEqual({ status: 200, outcome: 'PROCESSED' });
    const pass = await db.ticketPass.findUniqueOrThrow({ where: { contributionId: ticket.id } });
    await db.ticketCheckIn.create({ data: { ticketPassId: pass.id, quantity: 2, accepted: true } });
    await db.escrowPayout.create({ data: { purposeConfirmedAt: new Date(), organizationId: organization.id, initiativeId: initiative.id, destinationType: 'ORGANIZATION', beneficiaryName: 'AMPA', netPaidCents: 1_000, korumFeeSettledCents: 0, status: 'EXECUTED' } });
    await deliver('CHARGEBACK', ticket.paycometOrder!, 1_110);
    const opened = await caseOf(ticket.id);
    const dossier = await loadDossier(db, 'console', { kind: 'contribution', id: ticket.id, organizationId: organization.id, initiativeId: initiative.id, initiativeTitle: initiative.title }, new Date());
    if (dossier.kind !== 'contribution') throw new Error('expediente inesperado');
    expect(dossier.contribution.checkIns).toEqual([expect.objectContaining({ quantity: 2, accepted: true, offline: false })]);
    expect(dossier.contribution.chargebackCase).toMatchObject({ reference: `CB-${opened.id}`, status: 'OPEN', amountCents: 1_110, claimableCents: 1_000 });
  });

  it('la tasa se guarda con el segundo factor, sin pisar lo que otra persona guardó, y queda en la auditoría', async () => {
    const { actor, admin } = await verifiedSuperadmin(db);
    const before = (await db.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' } })).chargebackFeeCents;
    try {
      expect(await saveChargebackFee(db, actor, { feeCents: 1_250, expectedCents: before })).toBe(true);
      await expect(saveChargebackFee(db, actor, { feeCents: 900, expectedCents: before })).rejects.toMatchObject({ reason: 'STALE' });
      await expect(saveChargebackFee(db, actor, { feeCents: -1, expectedCents: 1_250 })).rejects.toBeInstanceOf(GlobalRulesRejectedError);
      await expect(saveChargebackFee(db, actor, { feeCents: 100_001, expectedCents: 1_250 })).rejects.toBeInstanceOf(GlobalRulesRejectedError);
      const audit = await db.auditLog.findFirstOrThrow({ where: { action: 'rules.chargeback_fee_updated', actorUserId: admin.id } });
      // Es una tarifa (decisión 231): el cambio se avisa a quienes firman como cualquier otra.
      expect(audit.metadataJson).toMatchObject({ changes: { chargebackFeeCents: { from: before, to: 1_250 } } });
      expect(audit.metadataJson).toHaveProperty('emailsQueued');
      expect((await db.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' } })).tariffsChangedAt).not.toBeNull();
      const { actor: stale } = await verifiedSuperadmin(db, new Date(Date.now() - 3 * 3_600_000));
      await expect(saveChargebackFee(db, stale, { feeCents: 0, expectedCents: 1_250 })).rejects.toBeInstanceOf(SuperadminRequiredError);
    } finally {
      await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { chargebackFeeCents: 0 } });
    }
  });

  it('con más casos abiertos de los que caben, la bandeja dice cuántos hay y enseña el que se abre desde su alerta', async () => {
    // Con un tope de 2 para no llenar la base: tres casos de verdad, con su asiento.
    const opened = [];
    for (let index = 0; index < 3; index += 1) {
      const { contribution } = await settledCampaign();
      await deliver('CHARGEBACK', contribution.paycometOrder!, 2_680);
      opened.push(await caseOf(contribution.id));
    }
    const newest = opened[2]!;
    const plain = await loadChargebackCases(db, null, 2);
    expect(plain.open).toHaveLength(2);
    expect(plain.openTotal).toBeGreaterThanOrEqual(3);
    expect(plain.open.some((item) => item.id === newest.id)).toBe(false);
    expect((await loadChargebackCases(db, newest.id, 2)).open.some((item) => item.id === newest.id)).toBe(true);
    // Las cifras de arriba salen del libro mayor.
    expect(plain.inReviewCents).toBe((await getAccountBalance(db, 'CHARGEBACKS_IN_REVIEW')).balanceCents);
  });

  it('los cerrados, por páginas de 20 del más reciente al más antiguo, sin repetirse entre páginas (N106)', async () => {
    const total = await db.chargebackCase.count({ where: { status: 'RESOLVED' } });
    const first = await loadChargebackCases(db);
    expect(first.resolvedPage).toBe(0);
    expect(first.resolved.length).toBe(Math.min(total, RESOLVED_PAGE_SIZE));
    expect(first.resolvedHasMore).toBe(total > RESOLVED_PAGE_SIZE);
    const times = first.resolved.map((item) => item.resolvedAt ?? '');
    expect([...times].sort().reverse()).toEqual(times);
    // La última página con casos: una pedida más allá (un enlace viejo) enseña esa, nunca una lista vacía.
    const lastPage = Math.min(RESOLVED_MAX_PAGE, Math.max(0, Math.ceil(total / RESOLVED_PAGE_SIZE) - 1));
    const second = await loadChargebackCases(db, null, undefined, 1);
    expect(second.resolvedPage).toBe(Math.min(1, lastPage));
    if (lastPage >= 1) {
      expect(second.resolved.length).toBe(Math.min(total - RESOLVED_PAGE_SIZE, RESOLVED_PAGE_SIZE));
      expect(second.resolved.some((item) => first.resolved.some((other) => other.id === item.id))).toBe(false);
    }
    // Una página imposible se queda en los límites.
    expect((await loadChargebackCases(db, null, undefined, -3)).resolvedPage).toBe(0);
    const beyond = await loadChargebackCases(db, null, undefined, 10_000);
    expect(beyond.resolvedPage).toBe(lastPage);
    expect(beyond.resolved.length > 0).toBe(total > 0);
  });
});

describe('QA-PAY28d · el contracargo perdido lo asume la entidad, con la tasa de PAYCOMET (decisiones 224, 225 y 231)', () => {
  const nextCif = cifSequence(6_250_000);

  it('reclamado, debe lo que llegó a la campaña más la tasa con su IVA encima, con su factura; en el BI la tasa recuperada compensa la pagada', async () => {
    const snapshot = await snapshotSettings(db);
    stubInvoicingEnv();
    await ensureCompanyAddress(db);
    await setIssuer(db, true);
    await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { chargebackFeeCents: 1_500 } });
    try {
      const { organization, contribution } = await settledCampaign();
      await db.organization.update({ where: { id: organization.id }, data: { cif: nextCif(), fiscalAddress: 'Carrer del Mar, 11', postalCode: '08003', city: 'Barcelona' } });
      await deliver('CHARGEBACK', contribution.paycometOrder!, 2_680);
      const opened = await caseOf(contribution.id);
      expect(opened).toMatchObject({ feeCents: 1_500, claimableCents: 2_500 });
      // La consola enseña lo que se reclamaría en total antes de decidir.
      expect((await loadChargebackCases(db)).open.find((item) => item.id === opened.id)).toMatchObject({ feeCents: 1_500 });
      const { actor } = await verifiedSuperadmin(db);
      // «Lo asume KORUM» sin un motivo que encaje no se cierra: con algo que reclamar, «nada llegó a la entidad» no vale.
      await expect(resolveChargebackCase(db, actor, opened.id, { outcome: 'ASSUMED_BY_KORUM', explanation: EXPLANATION })).rejects.toMatchObject({ reason: 'INVALID' });
      await expect(resolveChargebackCase(db, actor, opened.id, { outcome: 'ASSUMED_BY_KORUM', korumReason: 'NOTHING_REACHED_ENTITY', explanation: EXPLANATION })).rejects.toMatchObject({ reason: 'OUTCOME_NOT_ALLOWED' });

      expect(await resolveChargebackCase(db, actor, opened.id, { outcome: 'CLAIMED_FROM_ENTITY', reason: 'DISPUTE_LOST', explanation: EXPLANATION }, new Date(), undefined, { invoicing: INVOICING })).toEqual({
        outcome: 'CLAIMED_FROM_ENTITY',
        claimedCents: 2_500,
        entityNotified: true
      });
      // 25,00 € del pago + 15,00 € de tasa + 3,15 € de IVA de la tasa.
      expect(await caseOf(contribution.id)).toMatchObject({ claimReason: 'DISPUTE_LOST', claimedCents: 2_500, claimFeeCents: 1_500, claimFeeVatCents: 315, korumReason: null });
      const debt = await db.entityDebt.findUniqueOrThrow({ where: { chargebackCaseId: opened.id } });
      expect(debt).toMatchObject({ origin: 'CHARGEBACK_CLAIM', originalCents: 4_315, outstandingCents: 4_315 });
      expect(await balance('ORG_CLAIMS_RECEIVABLE', organization.id)).toBe(4_315);
      expect(await balance('CHARGEBACK_LOSSES', organization.id)).toBe(180);
      const invoice = await db.invoice.findFirstOrThrow({ where: { entityDebtId: debt.id } });
      expect(invoice).toMatchObject({ organizationId: organization.id, baseAmountCents: 1_500, taxAmountCents: 315, totalAmountCents: 1_815 });
      const [message] = await outbox(organization.id, 'chargeback.caseResolved');
      expect(message!.payloadJson).toMatchObject({ outcome: 'CLAIMED_FROM_ENTITY', reason: 'DISPUTE_LOST', amountCents: 2_500, feeCents: 1_500, feeVatCents: 315, totalCents: 4_315 });
      // El BI: la tasa pagada a PAYCOMET (15,00 €) la recupera KORUM; queda solo la aportación voluntaria que no se reclama (1,80 €).
      const revenue = calculateRealRevenueFromLedger(await getBalancesByAccount(db, { organizationId: organization.id }));
      expect(revenue.chargebackLossesCents).toBe(180);
      await checkChargebackCases(db, new Date());
      expect(await db.opsAlert.count({ where: { organizationId: organization.id, type: 'RECONCILIATION_MISMATCH', status: 'OPEN' } })).toBe(0);
      expect((await getTrialBalance(db)).balanced).toBe(true);
      // La consola sabe si queda tasa por rectificar, para la pista de la rebaja (N103): sí al reclamarla; rebajada la tasa entera con su IVA, ya no.
      const rowOf = async () => (await loadDebtsConsole(db)).open.find((row) => row.id === debt.id);
      expect(await rowOf()).toMatchObject({ invoiced: true, claimFeeLeft: true });
      expect(await adjustEntityDebt(db, actor, debt.id, { action: 'REDUCE', reason: 'CASE_REVIEW', amountCents: 1_815, expectedOutstandingCents: 4_315, explanation: EXPLANATION }, new Date(), undefined, { invoicing: INVOICING })).toMatchObject({ outstandingCents: 2_500, rectificationNumber: expect.any(String) });
      expect(await rowOf()).toMatchObject({ outstandingCents: 2_500, claimFeeLeft: false });
    } finally {
      await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { chargebackFeeCents: 0 } });
      await restoreSettings(db, snapshot);
    }
  });
});
