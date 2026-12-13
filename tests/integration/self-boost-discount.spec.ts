import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getAccountBalance, getRaisedFromLedger } from '@/core/finance/ledger.service';
import { campaignExpiryHandler } from '@/core/jobs/handlers/campaign-expiry';
import type { JobDeps } from '@/core/jobs/job-types';
import { completeSignature } from '@/core/security/double-check.service';
import { SuperadminRequiredError } from '@/core/security/superadmin-guard';
import type { VerifiedSuperadminActor } from '@/core/security/verified-actor';
import type { KorumPrismaClient } from '@/lib/prisma';
import { getPublicImpact, isSelfBoostShown } from '@/repositories/public.repository';
import type { SessionActor } from '@/repositories/tenant-guard';
import { loadBiSnapshot } from '@/services/admin/bi-snapshot';
import { decideSuspendedFunds, suspendEntity } from '@/services/admin/entity-standing.service';
import { setGatewayCover } from '@/services/admin/gateway-cover.service';
import { loadInitiativePopup } from '@/services/admin/initiative-popup';
import { armSelfBoost, disarmSelfBoost } from '@/services/admin/self-boost.service';
import { settleSignedCampaignPayout } from '@/services/payments/campaign-payout-settlement';
import { MockPaycometProvider } from '@/services/payments/mock-paycomet';
import { handlePaymentWebhook } from '@/services/payments/paycomet-webhook.service';
import { requestCampaignPayout } from '@/services/payouts/campaign-payout.service';
import { raiseAlert } from '@/core/jobs/ops-alerts';
import { retryPendingInvoices } from '@/services/invoicing/invoice-retry';
import { payoutPendingKey } from '@/services/invoicing/payout-invoice';
import { cifSequence, ensureCompanyAddress, INVOICING, QR_SECRET, restoreSettings, setIssuer, snapshotSettings, stubInvoicingEnv, type SettingsSnapshot } from './invoice-support';
import { closeWithSelfBoostNow, createInitiative, createOrganization, createTestClient, createUser, TEST_HMAC_SECRET, testJobDeps, uniqueId, verifiedSuperadmin, openedPayload } from './test-database';

/**
 * Sprint 5.21 · QA-PAY15 y QA-FIN09 · el Auto-Impulso como **bonificación comercial sobre la comisión de KORUM**, contra PostgreSQL real (decisiones 81 y 236 a
 * 240). El Super-Admin lo arma en silencio; al cerrar la campaña en su fecha, cuando ya no entra ningún pago, si lo que falta cabe en el tope la completa: la
 * campaña pasa a conseguida sin que entre dinero en la hucha (lo recaudado sigue siendo solo dinero real), al liquidar KORUM cobra su comisión rebajada en lo
 * que faltaba y la factura lleva la comisión entera y la bonificación en negativo, con el IVA solo sobre lo que queda. Si lo que falta pasa del tope o la
 * campaña está suspendida, vence como siempre. Un contracargo la reabre y quita la bonificación (sigue armado); un cobro que llega después se devuelve entero; y
 * la base de datos vigila que nada de eso se salte.
 *
 * Las cifras son el caso 1 de la matriz del promotor: meta de 10.000 €, comisión de 350 € con el IVA dentro, sin pasarela que pague KORUM (P = 0) y 9.700 €
 * de las familias: faltan 300 €, la entidad recibe 9.650 € y la factura de la comisión queda en 50,00 € (41,32 € + 8,68 € de IVA).
 */

const DAY = 86_400_000;
const SECRET = TEST_HMAC_SECRET;
const secrets = { accountCode: 'KORUMOCK', terminal: '1', password: 'contraseña-de-integración-del-auto-impulso' };
const GOAL = 1_000_000;
const COMMISSION = 35_000;
/** Línea de la pasarela con el IVA de PAYCOMET encima y sin cubrir: KORUM no paga nada de PAYCOMET en ella (P = 0), así que el tope es la comisión entera. */
const TERMS = { status: 'FUNDRAISING' as const, format: 'BUDGET' as const, goalCents: GOAL, bracketFeeCents: COMMISSION, gatewayFeeCents: 0, gatewayVatOnTop: true, maintFeeCents: 0 };
const ADDRESS = { fiscalAddress: 'Carrer de la Pau, 12', postalCode: '08001', city: 'Barcelona' };
const SUSPENSION_FACTS = 'Cobros que sus titulares no reconocen en varias campañas.';
const nextCif = cifSequence(6_400_000);
let db: KorumPrismaClient;
let mock: MockPaycometProvider;
let snapshot: SettingsSnapshot;
let verified: VerifiedSuperadminActor;
let chargeSequence = 0;
const created: string[] = [];

beforeAll(async () => {
  stubInvoicingEnv();
  db = createTestClient();
  mock = new MockPaycometProvider({ secrets });
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
  snapshot = await snapshotSettings(db);
  await ensureCompanyAddress(db);
  await setIssuer(db, true);
  verified = (await verifiedSuperadmin(db)).actor;
});

afterAll(async () => {
  await db.outboxMessage.deleteMany({ where: { organizationId: { in: created }, status: 'PENDING' } });
  await db.opsAlert.updateMany({ where: { organizationId: { in: created }, status: 'OPEN' }, data: { status: 'RESOLVED', resolvedAt: new Date() } });
  // Ninguna campaña de aquí debe quedar «por entregar» ni recaudando con la fecha pasada para las tareas diarias de otras pruebas.
  await db.initiative.updateMany({ where: { organizationId: { in: created }, status: { in: ['GOAL_REACHED', 'FUNDRAISING', 'EXPIRED'] } }, data: { status: 'CANCELLED', selfBoostCents: 0, selfBoostAppliedAt: null } }).catch(() => undefined);
  await restoreSettings(db, snapshot);
  vi.unstubAllEnvs();
  await db.$disconnect();
});

const actorFor = (userId: string, organizationId: string): Extract<SessionActor, { kind: 'user' }> => ({ kind: 'user', userId, isSuperadmin: false, memberships: [{ organizationId, role: 'DIRECTOR' }], secondFactor: true });

/** Entidad con firma única (Dirección firma sola), su cuenta verificada, un CIF válido y su domicilio fiscal: la liquidación sale con su factura. */
async function team() {
  const organization = await createOrganization(db, { paycometSplitId: uniqueId('split'), kybStatus: 'VERIFIED', signatureMode: 'SINGLE', cif: nextCif(), ...ADDRESS });
  created.push(organization.id);
  const director = await createUser(db, { twoFactorEnabled: true });
  await db.organizationMember.create({ data: { organizationId: organization.id, userId: director.id, role: 'DIRECTOR' } });
  return { organization, director: actorFor(director.id, organization.id) };
}

const notify = (kind: 'PAYMENT' | 'CHARGEBACK', order: string, amountCents: number) => {
  const { rawBody, contentType } = mock.buildNotification({ kind, order, amountCents });
  return handlePaymentWebhook(db, mock, rawBody, contentType, new Date(), { qrSecret: QR_SECRET, invoicing: INVOICING, documentsSecret: SECRET });
};

/** Una donación a la espera de su aviso de PAYCOMET, empezada hace un día (antes del cierre de los pagos). */
async function pending(organizationId: string, initiativeId: number, amountCents: number) {
  chargeSequence += 1;
  return db.contribution.create({
    data: {
      organizationId, initiativeId, fiscalYear: 2026, type: 'DONATION', amountCents, totalChargedCents: amountCents, paymentMethod: 'BIZUM', paycometOrder: uniqueId('ORD'), status: 'PENDING',
      guestEmail: `${uniqueId('familia')}@pruebas.example`, createdAt: new Date(Date.now() - DAY + chargeSequence * 1_000)
    }
  });
}

async function paid(organizationId: string, initiativeId: number, amountCents: number) {
  const contribution = await pending(organizationId, initiativeId, amountCents);
  expect(await notify('PAYMENT', contribution.paycometOrder!, amountCents)).toMatchObject({ status: 200, outcome: 'PROCESSED' });
  return contribution;
}

/** Campaña con presupuesto recaudando (caso 1) con las donaciones dadas. */
async function campaign(organizationId: string, donations: number[], overrides: Parameters<typeof createInitiative>[2] = {}) {
  const initiative = await createInitiative(db, organizationId, { ...TERMS, firstPayinAt: new Date(Date.now() - DAY), ...overrides });
  const contributions = [];
  for (const amountCents of donations) contributions.push(await paid(organizationId, initiative.id, amountCents));
  return { initiative, contributions };
}

/** Le llega su fecha y corre la tarea de vencimiento con la hora real, como cada día. */
async function reachDeadline(initiativeId: number) {
  await db.initiative.update({ where: { id: initiativeId }, data: { closesAt: new Date(Date.now() - 60_000) } });
  const deps: JobDeps = { ...testJobDeps(), paymentProvider: async () => mock, invoicingProvider: () => { throw new Error('sin facturación'); }, refundOriginalIp: async () => '10.0.0.1' };
  await campaignExpiryHandler({ db, now: new Date(), batchSize: 50, deps });
  return db.initiative.findUniqueOrThrow({ where: { id: initiativeId } });
}

async function linkFor(userId: string) {
  const message = await db.outboxMessage.findFirstOrThrow({ where: { templateKey: 'doubleCheck.pending', userId }, orderBy: { id: 'desc' } });
  return openedPayload(message) as { token: string; otp: string };
}

const entries = (journal: { entries: Array<{ account: string; direction: string; amountCents: number }> }) => journal.entries.map((entry) => `${entry.account}:${entry.direction}:${entry.amountCents}`).sort();
const auditsOf = (initiativeId: number, action: string) => db.auditLog.findMany({ where: { action, targetType: 'Initiative', targetId: String(initiativeId) }, orderBy: { id: 'asc' } });
const reasonsOf = async (initiativeId: number) => (await auditsOf(initiativeId, 'initiative.status_changed')).map((row) => { const change = row.metadataJson as { to: string; reason: string }; return `${change.to}:${change.reason}`; });

describe('QA-PAY15 · armado en silencio y aplicado al cerrar en su fecha (decisiones 239 y 240)', () => {
  it('armarlo no avisa a nadie ni cambia la ficha; al cerrar, faltan 300 €: la campaña se consigue con la bonificación y lo recaudado sigue siendo el dinero real', async () => {
    const { organization } = await team();
    const { initiative } = await campaign(organization.id, [485_000, 485_000]);
    const outboxBefore = await db.outboxMessage.count({ where: { organizationId: organization.id } });

    expect(await armSelfBoost(db, verified, initiative.id)).toEqual({ initiativeId: initiative.id, armed: true, capCents: COMMISSION, gapCents: 30_000 });
    // En silencio: ningún email, ninguna frase en la ficha, nada que vea la entidad; solo la consola.
    expect(await db.outboxMessage.count({ where: { organizationId: organization.id } })).toBe(outboxBefore);
    expect(await isSelfBoostShown(db, initiative.id)).toBe(false);
    expect((await auditsOf(initiative.id, 'selfboost.armed'))[0]).toMatchObject({ actorUserId: verified.userId, organizationId: organization.id, metadataJson: { capCents: COMMISSION, gapCents: 30_000 } });
    expect((await loadInitiativePopup(db, initiative.id))!.boost).toMatchObject({ canArm: false, canDisarm: true, capCents: COMMISSION, gapCents: 30_000, appliedCents: 0 });

    const closed = await reachDeadline(initiative.id);
    expect(closed).toMatchObject({ status: 'GOAL_REACHED', raisedCents: 970_000, totalContributions: 2, selfBoostCents: 30_000 });
    expect(closed.selfBoostAppliedAt).toBeInstanceOf(Date);
    expect(closed.goalReachedAt).toBeInstanceOf(Date);
    expect(await reasonsOf(initiative.id)).toEqual(['GOAL_REACHED:DEADLINE_WITH_SELF_BOOST']);
    // Ni dinero en la hucha ni aportación de KORUM: la bonificación no es una aportación (decisión 81).
    expect((await getAccountBalance(db, 'INITIATIVE_ESCROW', { organizationId: organization.id, initiativeId: initiative.id })).balanceCents).toBe(970_000);
    expect(await getRaisedFromLedger(db, initiative.id)).toBe(970_000);
    expect(await db.contribution.count({ where: { initiativeId: initiative.id, type: 'SELF_BOOST' } })).toBe(0);
    expect(await db.ledgerJournal.count({ where: { initiativeId: initiative.id, kind: 'SELF_BOOST_INJECTION' } })).toBe(0);

    // La sorpresa: a quien firma, con la bonificación; a quienes donaron, «¡Lo hemos conseguido!» (la frase de la decisión 236 sale de la propia campaña).
    expect((await auditsOf(initiative.id, 'selfboost.applied'))[0]).toMatchObject({ actorType: 'SYSTEM', metadataJson: { amountCents: 30_000, capCents: COMMISSION, raisedCents: 970_000, goalCents: GOAL } });
    const goalReached = await db.outboxMessage.findMany({ where: { organizationId: organization.id, templateKey: 'initiative.goalReached' } });
    expect(goalReached).toHaveLength(1);
    expect(goalReached[0]!.payloadJson).toMatchObject({ initiativeId: initiative.id, closedEarly: false, selfBoostCents: 30_000 });
    expect(await db.supporterBroadcast.count({ where: { initiativeId: initiative.id, templateKey: 'initiative.goalReachedSupporter' } })).toBe(1);
    expect(await isSelfBoostShown(db, initiative.id)).toBe(true);
    // La barra de impacto de la portada suma lo mismo que la ficha: solo el dinero real.
    expect((await getPublicImpact(db, organization.slug)).raisedCents).toBe(970_000);

    // En el BI: la barra, con el dinero real (97 %); la comisión que cobra KORUM, sin IVA y sin lo bonificado (41,32 €), y sin 🚨: es una decisión de KORUM.
    const row = (await loadBiSnapshot(db, { organizationId: organization.id })).initiatives.find((candidate) => candidate.id === initiative.id)!;
    expect(row).toMatchObject({ status: 'GOAL_REACHED', selfBoostCents: 30_000, netRevenueCents: 4_132, isNegativeReturnAlert: false, progressPct: 97 });
    // Ya cerrada, no se desarma ni se arma otra vez.
    await expect(disarmSelfBoost(db, verified, initiative.id)).rejects.toMatchObject({ reason: 'NOT_FUNDRAISING' });
    await expect(armSelfBoost(db, verified, initiative.id)).rejects.toMatchObject({ reason: 'NOT_FUNDRAISING' });
  });

  it('si las familias llegan solas no se aplica nada; si lo que falta pasa del tope o la entidad está suspendida, vence como siempre y solo la consola lo sabe', async () => {
    const { organization } = await team();
    const reached = await campaign(organization.id, [600_000, 400_000]);
    await armSelfBoost(db, verified, reached.initiative.id);
    expect(await reachDeadline(reached.initiative.id)).toMatchObject({ status: 'GOAL_REACHED', selfBoostCents: 0, selfBoostAppliedAt: null });
    expect(await auditsOf(reached.initiative.id, 'selfboost.applied')).toHaveLength(0);

    // Faltan 400 € y el tope es 350 €: vence (con su aviso de siempre) y la entidad no se entera de que estaba armado.
    const overCap = await campaign(organization.id, [960_000]);
    await armSelfBoost(db, verified, overCap.initiative.id);
    expect(await reachDeadline(overCap.initiative.id)).toMatchObject({ status: 'EXPIRED', selfBoostCents: 0 });
    expect((await auditsOf(overCap.initiative.id, 'selfboost.not_applied'))[0]).toMatchObject({ actorType: 'SYSTEM', metadataJson: { why: 'OVER_CAP', gapCents: 40_000, capCents: COMMISSION } });
    expect(await db.outboxMessage.count({ where: { organizationId: organization.id, templateKey: 'initiative.expired', payloadJson: { path: ['initiativeId'], equals: overCap.initiative.id } } })).toBe(1);

    // Con la entidad suspendida KORUM no la completa (Sprint 5.10d): vence.
    const other = await team();
    const suspended = await campaign(other.organization.id, [970_000]);
    await armSelfBoost(db, verified, suspended.initiative.id);
    await suspendEntity(db, (await verifiedSuperadmin(db, new Date(), 'organization.suspend')).actor, { organizationId: other.organization.id, reason: 'FRAUD', facts: SUSPENSION_FACTS });
    expect(await reachDeadline(suspended.initiative.id)).toMatchObject({ status: 'EXPIRED', selfBoostCents: 0 });
    expect((await auditsOf(suspended.initiative.id, 'selfboost.not_applied'))[0]).toMatchObject({ metadataJson: { why: 'SUSPENDED', gapCents: 30_000, capCents: COMMISSION } });
  });

  it('completada con la bonificación y sin liquidar, el BI ya no proyecta aportaciones voluntarias para el hueco que nadie pagará (pasada final del 5.21)', async () => {
    const { organization } = await team();
    const { initiative } = await campaign(organization.id, [485_000]);
    // La segunda donación lleva 5 € de aportación voluntaria a KORUM: la entidad ya tiene con qué proyectar.
    chargeSequence += 1;
    const withSupport = await db.contribution.create({
      data: {
        organizationId: organization.id, initiativeId: initiative.id, fiscalYear: 2026, type: 'DONATION', amountCents: 485_000, guaranteeContributionCents: 500, totalChargedCents: 485_500,
        paymentMethod: 'BIZUM', paycometOrder: uniqueId('ORD'), status: 'PENDING', guestEmail: `${uniqueId('familia')}@pruebas.example`, createdAt: new Date(Date.now() - DAY + chargeSequence * 1_000)
      }
    });
    expect(await notify('PAYMENT', withSupport.paycometOrder!, 485_500)).toMatchObject({ status: 200, outcome: 'PROCESSED' });
    const rowOf = async () => (await loadBiSnapshot(db, { organizationId: organization.id })).initiatives.find((candidate) => candidate.id === initiative.id)!;
    // Recaudando, faltan 300 €: la proyección cuenta aportaciones voluntarias para ellos.
    expect((await rowOf()).sourcesCents.supportGuaranteeCents).toBeGreaterThan(500);
    await armSelfBoost(db, verified, initiative.id);
    expect(await closeWithSelfBoostNow(db, initiative.id)).toBe(true);
    const row = await rowOf();
    expect(row).toMatchObject({ status: 'GOAL_REACHED', missingTo100Cents: 0, selfBoostCents: 30_000 });
    expect(row.sourcesCents.supportGuaranteeCents).toBe(500);
  });
});

describe('QA-FIN09 · la liquidación con la bonificación: asiento y factura cuadrados al céntimo (decisiones 81 y 237)', () => {
  it('KORUM abona su comisión rebajada (50,00 €: 41,32 € + 8,68 €), la entidad recibe 9.650 € y la factura lleva la comisión entera y la bonificación en negativo', async () => {
    const context = await team();
    const { initiative } = await campaign(context.organization.id, [485_000, 485_000]);
    await armSelfBoost(db, verified, initiative.id);
    expect(await closeWithSelfBoostNow(db, initiative.id)).toBe(true);
    // Con la bonificación, «KORUM cubre la pasarela» ya no cambia: movería el tope con el que se aplicó.
    await expect(setGatewayCover(db, verified, { initiativeId: initiative.id, cover: true, expectedCovered: false, note: 'KORUM asume la pasarela de esta campaña solidaria.' })).rejects.toMatchObject({ reason: 'SELF_BOOST_APPLIED' });

    const { payoutId } = await requestCampaignPayout(db, { secret: SECRET }, context.director, context.organization.id, { initiativeId: initiative.id, invoiceFileId: null, purposeConfirmed: true });
    expect(await completeSignature(db, SECRET, context.director, await linkFor(context.director.userId))).toMatchObject({ status: 'SIGNED', complete: true });
    expect(await settleSignedCampaignPayout(db, async () => mock, payoutId, { secret: SECRET })).toEqual({ status: 'EXECUTED' });

    const payout = await db.escrowPayout.findUniqueOrThrow({ where: { id: payoutId } });
    expect(payout).toMatchObject({ status: 'EXECUTED', netPaidCents: 965_000, korumFeeSettledCents: 5_000 });
    const approval = await db.ledgerJournal.findFirstOrThrow({ where: { payoutId, kind: 'PAYOUT_APPROVAL' }, include: { entries: true } });
    // Sale de la hucha lo que había (9.700 €): 9.650 € a la entidad y 50,00 € de comisión con su cuota. Ningún gasto de Auto-Impulso: no es dinero de KORUM.
    expect(entries(approval)).toEqual(['INITIATIVE_ESCROW:DEBIT:970000', 'KORUM_REVENUE_BRACKET:CREDIT:4132', 'ORG_PAYABLE:CREDIT:965000', 'TAX_PAYABLE_VAT:CREDIT:868'].sort());
    expect((await getAccountBalance(db, 'INITIATIVE_ESCROW', { organizationId: context.organization.id, initiativeId: initiative.id })).balanceCents).toBe(0);
    expect((await getAccountBalance(db, 'AUTO_BOOST_EXPENSE', { organizationId: context.organization.id })).balanceCents).toBe(0);

    const invoices = await db.invoice.findMany({ where: { payoutId }, include: { lines: { orderBy: { position: 'asc' } } } });
    expect(invoices).toHaveLength(1);
    const invoice = invoices[0]!;
    expect(invoice.lines.map((line) => [line.kind, line.baseAmountCents, line.taxRateBps, line.taxAmountCents, line.totalAmountCents])).toEqual([
      ['BRACKET_FEE', 28_926, 2_100, 6_074, 35_000],
      ['SELF_BOOST_DISCOUNT', 4_132 - 28_926, 2_100, 868 - 6_074, -30_000]
    ]);
    // Los totales de la factura son los de su asiento: base 41,32 €, IVA 8,68 €, total 50,00 €.
    expect(invoice).toMatchObject({ baseAmountCents: 4_132, taxAmountCents: 868, totalAmountCents: 5_000 });
    // Con la liquidación aprobada la bonificación ya no cambia: ni se quita ni se reabre la campaña desde la base.
    await expect(db.initiative.update({ where: { id: initiative.id }, data: { status: 'FUNDRAISING', selfBoostCents: 0, selfBoostAppliedAt: null } })).rejects.toThrow(/KORUM: (la bonificación del Auto-Impulso|una campaña)/);
  });

  it('una bonificación de 1 céntimo deja una línea sin base o sin cuota, según la comisión, y la base de datos la acepta igual: la liquidación sale con su factura', async () => {
    // La línea es la diferencia entre dos particiones del IVA: con 350,00 € de comisión, 1 céntimo menos baja la base (−0,01 € y cuota 0); con 350,01 €, la cuota
    // (base 0 y −0,01 € de cuota). Las dos formas deben pasar el CHECK de `InvoiceLine` (base + cuota = total, total distinto de 0) dentro de la aprobación.
    for (const [commissionCents, discountBase, discountTax] of [[35_000, -1, 0], [35_001, 0, -1]] as const) {
      const context = await team();
      const { initiative } = await campaign(context.organization.id, [500_000, 499_999], { bracketFeeCents: commissionCents });
      await armSelfBoost(db, verified, initiative.id);
      expect(await closeWithSelfBoostNow(db, initiative.id)).toBe(true);
      expect((await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).selfBoostCents).toBe(1);

      const { payoutId } = await requestCampaignPayout(db, { secret: SECRET }, context.director, context.organization.id, { initiativeId: initiative.id, invoiceFileId: null, purposeConfirmed: true });
      expect(await completeSignature(db, SECRET, context.director, await linkFor(context.director.userId))).toMatchObject({ status: 'SIGNED', complete: true });
      expect(await settleSignedCampaignPayout(db, async () => mock, payoutId, { secret: SECRET })).toEqual({ status: 'EXECUTED' });
      expect(await db.escrowPayout.findUniqueOrThrow({ where: { id: payoutId } })).toMatchObject({ korumFeeSettledCents: commissionCents - 1, netPaidCents: GOAL - commissionCents });

      const invoice = await db.invoice.findFirstOrThrow({ where: { payoutId }, include: { lines: { orderBy: { position: 'asc' } } } });
      expect(invoice.lines.map((line) => [line.kind, line.baseAmountCents, line.taxAmountCents, line.totalAmountCents])[1]).toEqual(['SELF_BOOST_DISCOUNT', discountBase, discountTax, -1]);
      expect(invoice.totalAmountCents).toBe(commissionCents - 1);
    }
  });

  it('sin los datos del emisor el dinero sale igual y el reintento emite la factura con la bonificación, nunca por la comisión entera (revisión financiera del 5.21, G1)', async () => {
    const context = await team();
    const { initiative } = await campaign(context.organization.id, [485_000, 485_000]);
    await armSelfBoost(db, verified, initiative.id);
    expect(await closeWithSelfBoostNow(db, initiative.id)).toBe(true);
    await setIssuer(db, false);
    let payoutId: number;
    try {
      ({ payoutId } = await requestCampaignPayout(db, { secret: SECRET }, context.director, context.organization.id, { initiativeId: initiative.id, invoiceFileId: null, purposeConfirmed: true }));
      expect(await completeSignature(db, SECRET, context.director, await linkFor(context.director.userId))).toMatchObject({ status: 'SIGNED', complete: true });
      expect(await settleSignedCampaignPayout(db, async () => mock, payoutId, { secret: SECRET })).toEqual({ status: 'EXECUTED' });
      expect(await db.escrowPayout.findUniqueOrThrow({ where: { id: payoutId } })).toMatchObject({ korumFeeSettledCents: 5_000, netPaidCents: 965_000 });
      expect(await db.invoice.count({ where: { payoutId } })).toBe(0);
      // La alerta guarda la bonificación con lo retenido: es lo que el reintento vuelve a leer.
      expect(await db.opsAlert.findFirst({ where: { dedupeKey: payoutPendingKey(payoutId) } })).toMatchObject({ status: 'OPEN', detailJson: { reason: 'ISSUER_MISSING', retained: { bracketFeeCents: COMMISSION, selfBoostCents: 30_000 } } });
    } finally {
      await setIssuer(db, true);
    }
    await retryPendingInvoices(db, new Date(), 5_000);
    const invoice = await db.invoice.findFirstOrThrow({ where: { payoutId }, include: { lines: { orderBy: { position: 'asc' } } } });
    expect(invoice.lines.map((line) => [line.kind, line.baseAmountCents, line.taxAmountCents, line.totalAmountCents])).toEqual([
      ['BRACKET_FEE', 28_926, 6_074, 35_000],
      ['SELF_BOOST_DISCOUNT', 4_132 - 28_926, 868 - 6_074, -30_000]
    ]);
    // Los mismos importes que el asiento de la liquidación: 41,32 € + 8,68 € = 50,00 €.
    expect(invoice).toMatchObject({ baseAmountCents: 4_132, taxAmountCents: 868, totalAmountCents: 5_000 });
    expect(await db.opsAlert.findFirst({ where: { dedupeKey: payoutPendingKey(payoutId) } })).toMatchObject({ status: 'RESOLVED' });

    // Una alerta cuya bonificación pasara de la comisión no es válida: sigue pendiente, al final de la cola, sin cortar la tanda del reintento.
    const broken = payoutPendingKey(2_000_000_000);
    await raiseAlert(db, { type: 'INVOICE_PENDING', severity: 'WARNING', dedupeKey: broken, organizationId: context.organization.id, targetType: 'EscrowPayout', targetId: '2000000000', detail: { payoutId: 2_000_000_000, reason: 'ISSUER_MISSING', retained: { bracketFeeCents: 10_000, selfBoostCents: 12_000, maintFeeCents: 0, gatewayInGoalCents: 0 }, initiativeTitle: 'Detalle roto' } }, new Date());
    await expect(retryPendingInvoices(db, new Date(), 5_000)).resolves.toMatchObject({ stillPending: expect.any(Number) });
    expect(await db.opsAlert.findFirst({ where: { dedupeKey: broken } })).toMatchObject({ status: 'OPEN' });
    await db.opsAlert.updateMany({ where: { dedupeKey: broken }, data: { status: 'RESOLVED', resolvedAt: new Date() } });
  });
});

describe('QA-PAY15 · lo que pasa después de aplicarla: contracargo, cobros tardíos y suspensión', () => {
  it('un contracargo la reabre y quita la bonificación, que sigue armada: al volver a cerrar se aplica con lo que falta ahora', async () => {
    const { organization } = await team();
    const { initiative, contributions } = await campaign(organization.id, [480_000, 488_000, 2_000]);
    await armSelfBoost(db, verified, initiative.id);
    expect(await reachDeadline(initiative.id)).toMatchObject({ status: 'GOAL_REACHED', selfBoostCents: 30_000 });

    expect(await notify('CHARGEBACK', contributions[2]!.paycometOrder!, 2_000)).toMatchObject({ status: 200 });
    const reopened = await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } });
    expect(reopened).toMatchObject({ status: 'FUNDRAISING', raisedCents: 968_000, selfBoostCents: 0, selfBoostAppliedAt: null });
    expect(reopened.selfBoostArmedAt).toBeInstanceOf(Date);
    expect((await auditsOf(initiative.id, 'selfboost.withdrawn'))[0]).toMatchObject({ actorType: 'SYSTEM', metadataJson: { amountCents: 30_000, raisedCents: 968_000, goalCents: GOAL } });

    // Su fecha ya pasó: la tarea la vuelve a cerrar con lo que falta ahora (320 €, dentro del tope).
    expect(await reachDeadline(initiative.id)).toMatchObject({ status: 'GOAL_REACHED', raisedCents: 968_000, selfBoostCents: 32_000 });
    expect((await auditsOf(initiative.id, 'selfboost.applied')).map((row) => (row.metadataJson as { amountCents: number }).amountCents)).toEqual([30_000, 32_000]);
    expect(await reasonsOf(initiative.id)).toEqual(['GOAL_REACHED:DEADLINE_WITH_SELF_BOOST', 'FUNDRAISING:REOPENED_BY_REVERSAL', 'GOAL_REACHED:DEADLINE_WITH_SELF_BOOST']);
    // Quienes firman reciben cada cierre con su importe; quienes donaron ya recibieron su «¡Lo hemos conseguido!»: no se repite.
    const signerNotices = await db.outboxMessage.findMany({ where: { organizationId: organization.id, templateKey: 'initiative.goalReached' }, orderBy: { id: 'asc' } });
    expect(signerNotices.map((message) => (message.payloadJson as { selfBoostCents: number }).selfBoostCents)).toEqual([30_000, 32_000]);
    expect(await db.supporterBroadcast.count({ where: { initiativeId: initiative.id, templateKey: 'initiative.goalReachedSupporter' } })).toBe(1);
  });

  it('nadie paga después de la bonificación: un cobro que el banco confirma tarde se devuelve entero y la base no deja sumar a lo recaudado', async () => {
    const { organization } = await team();
    const { initiative } = await campaign(organization.id, [485_000, 485_000]);
    const late = await pending(organization.id, initiative.id, 5_000);
    await armSelfBoost(db, verified, initiative.id);
    expect(await closeWithSelfBoostNow(db, initiative.id)).toBe(true);

    expect(await notify('PAYMENT', late.paycometOrder!, 5_000)).toMatchObject({ status: 200 });
    expect((await db.contribution.findUniqueOrThrow({ where: { id: late.id } })).status).toBe('REFUND_PENDING');
    expect(await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).toMatchObject({ status: 'GOAL_REACHED', raisedCents: 970_000, selfBoostCents: 30_000 });
    expect((await getAccountBalance(db, 'INITIATIVE_ESCROW', { organizationId: organization.id, initiativeId: initiative.id })).balanceCents).toBe(970_000);
    await expect(db.initiative.update({ where: { id: initiative.id }, data: { raisedCents: { increment: 1 } } })).rejects.toThrow(/no recibe más dinero/);
  });

  it('si KORUM devuelve el dinero de la campaña suspendida, la bonificación se quita: ya no se consigue', async () => {
    const { organization } = await team();
    const { initiative } = await campaign(organization.id, [485_000, 485_000]);
    await armSelfBoost(db, verified, initiative.id);
    expect(await closeWithSelfBoostNow(db, initiative.id)).toBe(true);
    const { actor } = await verifiedSuperadmin(db, new Date(), 'organization.suspend');
    await suspendEntity(db, actor, { organizationId: organization.id, reason: 'FRAUD', facts: SUSPENSION_FACTS });
    const suspension = await db.organizationSuspension.findFirstOrThrow({ where: { organizationId: organization.id, liftedAt: null } });
    await decideSuspendedFunds(db, actor, { suspensionId: suspension.id, initiativeId: initiative.id, choice: 'REFUND' });
    expect(await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).toMatchObject({ status: 'REFUNDING', selfBoostCents: 0, selfBoostAppliedAt: null });
    expect((await auditsOf(initiative.id, 'selfboost.withdrawn'))[0]).toMatchObject({ actorUserId: actor.userId, metadataJson: { amountCents: 30_000, bySuspension: true } });
    expect(await isSelfBoostShown(db, initiative.id)).toBe(false);
  });
});

describe('QA-PAY15 · quién y cuándo se arma (decisiones 33, 81 y 239)', () => {
  it('se desarma mientras recauda, también en silencio; armar dos veces o desarmar sin armar no hace nada', async () => {
    const { organization } = await team();
    const { initiative } = await campaign(organization.id, [970_000]);
    await armSelfBoost(db, verified, initiative.id);
    await expect(armSelfBoost(db, verified, initiative.id)).rejects.toMatchObject({ reason: 'ALREADY_ARMED' });
    const outboxBefore = await db.outboxMessage.count({ where: { organizationId: organization.id } });
    expect(await disarmSelfBoost(db, verified, initiative.id)).toEqual({ initiativeId: initiative.id, armed: false, capCents: COMMISSION, gapCents: 30_000 });
    expect(await db.outboxMessage.count({ where: { organizationId: organization.id } })).toBe(outboxBefore);
    expect(await auditsOf(initiative.id, 'selfboost.disarmed')).toHaveLength(1);
    await expect(disarmSelfBoost(db, verified, initiative.id)).rejects.toMatchObject({ reason: 'NOT_ARMED' });
    // Desarmado, al cerrar vence como cualquier otra.
    expect(await reachDeadline(initiative.id)).toMatchObject({ status: 'EXPIRED', selfBoostCents: 0 });
    expect(await auditsOf(initiative.id, 'selfboost.not_applied')).toHaveLength(0);

    // Llegada su fecha, aunque la tarea aún no haya pasado, ya no se desarma: el cierre que toca decide con lo que falta entonces.
    const late = (await campaign(organization.id, [970_000])).initiative;
    await armSelfBoost(db, verified, late.id);
    await db.initiative.update({ where: { id: late.id }, data: { closesAt: new Date(Date.now() - 60_000) } });
    await expect(disarmSelfBoost(db, verified, late.id)).rejects.toMatchObject({ reason: 'PAST_DEADLINE' });
    expect((await loadInitiativePopup(db, late.id))!.boost).toMatchObject({ canArm: false, canDisarm: false });
    expect(await reachDeadline(late.id)).toMatchObject({ status: 'GOAL_REACHED', selfBoostCents: 30_000 });
  });

  it('no se arma sin comisión que bonificar, con la comisión que no cubre lo que KORUM paga de PAYCOMET, pasada su fecha, con la entidad archivada o suspendida', async () => {
    const { organization } = await team();
    const exempt = await campaign(organization.id, [900_000], { bracketFeeCents: 0 });
    await expect(armSelfBoost(db, verified, exempt.initiative.id)).rejects.toMatchObject({ reason: 'NO_ROOM' });
    // KORUM cubre 50,00 € de PAYCOMET (con el IVA dentro): su comisión de 60,00 € deja 60,00 − 60,50 → sin sitio.
    const covered = await campaign(organization.id, [900_000], { bracketFeeCents: 6_000, gatewayFeeCents: 5_000, gatewayVatOnTop: false, absorbsGatewayCostByKorum: true });
    await expect(armSelfBoost(db, verified, covered.initiative.id)).rejects.toMatchObject({ reason: 'NO_ROOM' });
    const late = await campaign(organization.id, [900_000], { closesAt: new Date(Date.now() - 60_000) });
    await expect(armSelfBoost(db, verified, late.initiative.id)).rejects.toMatchObject({ reason: 'PAST_DEADLINE' });

    const archived = await team();
    const archivedCampaign = await campaign(archived.organization.id, [900_000]);
    await db.organization.update({ where: { id: archived.organization.id }, data: { archivedAt: new Date() } });
    await expect(armSelfBoost(db, verified, archivedCampaign.initiative.id)).rejects.toMatchObject({ reason: 'ORG_ARCHIVED' });

    const suspended = await team();
    const suspendedCampaign = await campaign(suspended.organization.id, [900_000]);
    await suspendEntity(db, (await verifiedSuperadmin(db, new Date(), 'organization.suspend')).actor, { organizationId: suspended.organization.id, reason: 'FRAUD', facts: SUSPENSION_FACTS });
    await expect(armSelfBoost(db, verified, suspendedCampaign.initiative.id)).rejects.toMatchObject({ reason: 'SUSPENDED' });

    for (const id of [exempt.initiative.id, covered.initiative.id, late.initiative.id, archivedCampaign.initiative.id, suspendedCampaign.initiative.id]) {
      expect((await db.initiative.findUniqueOrThrow({ where: { id } })).selfBoostArmedAt).toBeNull();
    }
  });

  it('una campaña con 🚨 se corrige por sus precios: no se arma; y sin el Super-Admin verificado, nada', async () => {
    const { organization } = await team();
    // Un evento cuyos Gastos de gestión digital no cubren la pasarela (🚨): el servidor lo rechaza antes de mirar el formato.
    const event = await createInitiative(db, organization.id, { status: 'FUNDRAISING', format: 'TICKETING', ticketSubtype: 'EVENT', ticketFeeMode: 'ADD', ticketPriceCents: 1_000, ticketMax: 50, digitalFeeFixedCents: 0, digitalFeeBps: 0, goalCents: 50_000 });
    expect((await loadBiSnapshot(db, { organizationId: organization.id })).initiatives.find((candidate) => candidate.id === event.id)).toMatchObject({ isNegativeReturnAlert: true });
    await expect(armSelfBoost(db, verified, event.id)).rejects.toMatchObject({ reason: 'NEGATIVE_RETURN' });

    const { initiative } = await campaign(organization.id, [970_000]);
    const forged = { kind: 'verified-superadmin', userId: verified.userId, sessionId: verified.sessionId } as VerifiedSuperadminActor;
    await expect(armSelfBoost(db, forged, initiative.id)).rejects.toBeInstanceOf(SuperadminRequiredError);
    await expect(armSelfBoost(db, verified, 2_000_000_000)).rejects.toMatchObject({ reason: 'NOT_FOUND' });
    expect((await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).selfBoostArmedAt).toBeNull();
  });

  it('la base de datos tampoco deja saltárselo: ni armarlo fuera de una campaña con presupuesto, ni una bonificación que no sea lo que falta, ni aportaciones o asientos del sistema anterior', async () => {
    const { organization } = await team();
    const event = await createInitiative(db, organization.id, { status: 'FUNDRAISING', format: 'TICKETING', ticketSubtype: 'EVENT', ticketPriceCents: 1_000, ticketMax: 50, goalCents: 50_000 });
    await expect(db.initiative.update({ where: { id: event.id }, data: { selfBoostArmedAt: new Date(), selfBoostArmedById: verified.userId } })).rejects.toThrow(/Initiative_self_boost_check|check constraint/);

    const { initiative } = await campaign(organization.id, [970_000]);
    await armSelfBoost(db, verified, initiative.id);
    // Lo que falta son 300 €: ni 200 € ni 400 €.
    for (const selfBoostCents of [20_000, 40_000]) {
      await expect(db.initiative.update({ where: { id: initiative.id }, data: { status: 'GOAL_REACHED', selfBoostCents, selfBoostAppliedAt: new Date() } })).rejects.toThrow(/exactamente lo que falta|no recibe más dinero/);
    }
    // Nunca más que la comisión, aunque sea lo que falta.
    const big = await campaign(organization.id, [900_000]);
    await armSelfBoost(db, verified, big.initiative.id);
    await expect(db.initiative.update({ where: { id: big.initiative.id }, data: { status: 'GOAL_REACHED', selfBoostCents: 100_000, selfBoostAppliedAt: new Date() } })).rejects.toThrow(/Initiative_self_boost_check|check constraint/);
    // Ni se aplica sin cerrar la campaña.
    await expect(db.initiative.update({ where: { id: initiative.id }, data: { selfBoostCents: 30_000, selfBoostAppliedAt: new Date() } })).rejects.toThrow(/solo se aplica al cerrar/);

    await expect(db.contribution.create({ data: { organizationId: organization.id, initiativeId: initiative.id, fiscalYear: 2026, type: 'SELF_BOOST', amountCents: 30_000, totalChargedCents: 30_000, paymentMethod: 'PLATFORM', paycometOrder: uniqueId('KB'), status: 'COMPLETED' } })).rejects.toThrow(/ya no es una aportación/);
    expect((await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).selfBoostCents).toBe(0);
  });
});
