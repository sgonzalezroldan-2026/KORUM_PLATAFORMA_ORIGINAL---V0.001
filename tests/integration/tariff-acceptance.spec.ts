import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildTicketInfo, type InitiativeRow } from '@/core/public/view-model';
import { buildVoucherCard } from '@/core/public/voucher-card';
import { computeStudioBoard } from '@/core/studio/studio-board';
import { blankStudioDraft, defaultCloseOn, madridIsoDate, TICKETING_CATEGORY, type StudioDraft } from '@/core/studio/studio-draft';
import { tariffTermsOf, termsFingerprint } from '@/core/studio/tariff-terms';
import { reserveTickets } from '@/core/ticketing/ticket-reservation.service';
import { reserveVouchers } from '@/core/ticketing/voucher-reservation.service';
import type { KorumPrismaClient } from '@/lib/prisma';
import { getPublicInitiative } from '@/repositories/public.repository';
import { loadFreshStudioContext } from '@/repositories/studio.repository';
import type { SessionActor } from '@/repositories/tenant-guard';
import { decideExemptReview } from '@/services/admin/exempt-review-admin.service';
import { saveOrganizationTariffs } from '@/services/admin/org-admin.service';
import { loadDossierTerms } from '@/services/dossier/dossier-terms';
import { publishStudioInitiative, saveStudioDraft, StudioError } from '@/services/panel/studio.service';
import { createOrganization, createTestClient, createUser, TEST_SCHEMA, uniqueId, verifiedSuperadmin, withAcceptedTerms } from './test-database';

/**
 * QA-FIN07 / QA-FIN10 · Sprint 5.18 (decisión 87) contra PostgreSQL real: quien firma acepta en euros las condiciones económicas al publicar; se guardan con
 * su huella, se aplican una vez y llegan por email a quienes firman; una taquilla o venta de vales cobra hasta el final los Gastos de gestión digital con los que
 * se publicó, aunque la entidad o KORUM cambien sus tarifas; un cambio de tarifas a mitad se detecta y pide aceptar lo nuevo; y el texto público que se cambia
 * con la campaña recaudando se guarda (`L-096`). Lo aceptado y los textos anteriores no se pueden cambiar ni borrar.
 */

let db: KorumPrismaClient;

beforeAll(async () => {
  db = createTestClient();
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
  await db.globalCategory.upsert({ where: { name: 'Infraestructura y Confort' }, create: { name: 'Infraestructura y Confort', icon: '🌡️', rule: 'BRACKETS', sortOrder: 1 }, update: { rule: 'BRACKETS' } });
  await db.globalCategory.upsert({ where: { name: TICKETING_CATEGORY }, create: { name: TICKETING_CATEGORY, icon: '🎟️', rule: 'EXEMPT', sortOrder: 6 }, update: { rule: 'EXEMPT' } });
});

afterAll(async () => {
  await db.$disconnect();
});

type Signer = Extract<SessionActor, { kind: 'user' }>;
const actorFor = (userId: string, organizationId: string, role: 'DIRECTOR' | 'COSIGNER'): Signer => ({ kind: 'user', userId, isSuperadmin: false, memberships: [{ organizationId, role }], secondFactor: true });

/** Una entidad verificada con tarifa propia (así ninguna otra prueba se la cambia), sus dos firmantes y una categoría al 0 % propia. */
async function entity() {
  const organization = await createOrganization(db, { kybStatus: 'VERIFIED', customRules: true, exemptRemainingCents: 100_000, exemptLimitCents: 100_000, ticketFeeFixedCents: 45, ticketFeeBps: 200, voucherFeeFixedCents: 40, voucherFeeBps: 150 });
  const [director, cosigner] = await Promise.all([createUser(db, { twoFactorEnabled: true }), createUser(db, { twoFactorEnabled: true })]);
  await db.organizationMember.createMany({ data: [{ organizationId: organization.id, userId: director.id, role: 'DIRECTOR' }, { organizationId: organization.id, userId: cosigner.id, role: 'COSIGNER' }] });
  const exempt = uniqueId('Viajes');
  await db.organizationCategory.create({ data: { organizationId: organization.id, name: exempt, rule: 'EXEMPT' } });
  return { organization, exempt, director: actorFor(director.id, organization.id, 'DIRECTOR'), cosigner: actorFor(cosigner.id, organization.id, 'COSIGNER') };
}

const closesOn = () => defaultCloseOn(new Date(), 30);
const budget = (overrides: Partial<StudioDraft> = {}): StudioDraft => ({
  ...blankStudioDraft('BUDGET', 'SCHOOL', closesOn()),
  title: 'Aulas más frescas',
  description: 'Ventilación para las aulas',
  category: 'Infraestructura y Confort',
  costMatCents: 380_000,
  costInstCents: 130_000,
  rewardText: 'Tarde de cine',
  ...overrides
});
const event = (overrides: Partial<StudioDraft> = {}): StudioDraft => ({
  ...blankStudioDraft('TICKETING', 'SCHOOL', closesOn()),
  title: 'Festival solidario',
  description: 'Entradas para el festival de fin de curso',
  ticketSubtype: 'EVENT',
  ticketPriceCents: 800,
  ticketMax: 200,
  ...overrides
});
const vouchers = (overrides: Partial<StudioDraft> = {}): StudioDraft => ({
  ...blankStudioDraft('TICKETING', 'SCHOOL', defaultCloseOn(new Date(), 20), 'VOUCHER'),
  title: 'Vales de la merienda',
  description: 'Cada vale, una merienda en el puesto del AFA.',
  ticketPriceCents: 300,
  ticketMax: 100,
  ...overrides
});

async function studioError(promise: Promise<unknown>): Promise<StudioError> {
  const error = await promise.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(StudioError);
  return error as StudioError;
}

async function publish(organizationId: string, actor: Signer, draft: StudioDraft, extra: Record<string, unknown> = {}) {
  const context = await loadFreshStudioContext(db, organizationId, new Date());
  return publishStudioInitiative(db, actor, organizationId, await withAcceptedTerms(db, organizationId, { draft, expectedGoalCents: computeStudioBoard(context, draft).goalCents, ...extra }));
}

describe('QA-FIN07 · aceptar las condiciones económicas al publicar', () => {
  it('publica con lo aceptado: lo guarda con su huella, lo marca como aplicado, lo deja en la auditoría y lo manda por email a las dos personas firmantes', async () => {
    const { organization, director, cosigner } = await entity();
    const context = await loadFreshStudioContext(db, organization.id, new Date());
    const terms = tariffTermsOf(context, budget(), computeStudioBoard(context, budget()));
    const result = await publish(organization.id, director, budget());
    expect(result.published).toBe(true);

    const acceptance = await db.tariffAcceptance.findFirstOrThrow({ where: { initiativeId: result.initiativeId } });
    expect(acceptance).toMatchObject({ purpose: 'PUBLISH', acceptedById: director.userId, reviewId: null, fingerprint: termsFingerprint(terms), goalCents: terms.goalCents, commissionCents: terms.commissionCents, maintFeeCents: terms.maintFeeCents, gatewayCents: terms.gatewayCents, totalRetainedCents: terms.totalRetainedCents });
    expect(acceptance.publishedAt).not.toBeNull();
    expect(acceptance.totalRetainedCents).toBe(acceptance.commissionCents + acceptance.maintFeeCents + acceptance.gatewayCents);
    const row = await db.initiative.findUniqueOrThrow({ where: { id: result.initiativeId } });
    expect(row).toMatchObject({ status: 'FUNDRAISING', goalCents: terms.goalCents, bracketFeeCents: terms.commissionCents, gatewayFeeCents: terms.gatewayCents, digitalFeeFixedCents: null });

    const audit = await db.auditLog.findFirstOrThrow({ where: { action: 'studio.tariff_accepted', organizationId: organization.id, targetId: String(result.initiativeId) } });
    expect(audit.metadataJson).toMatchObject({ acceptanceId: acceptance.id, purpose: 'PUBLISH', totalRetainedCents: terms.totalRetainedCents });
    const emails = await db.outboxMessage.findMany({ where: { templateKey: 'tariff.accepted', organizationId: organization.id } });
    expect(emails.map((email) => email.userId).sort()).toEqual([director.userId, cosigner.userId].sort());
    expect(emails[0]!.payloadJson).toMatchObject({ initiativeId: result.initiativeId, kind: 'BUDGET', goalCents: terms.goalCents, totalRetainedCents: terms.totalRetainedCents });

    // Repetir la publicación no acepta nada más ni manda otro email.
    await publish(organization.id, director, budget({ initiativeId: result.initiativeId }));
    expect(await db.tariffAcceptance.count({ where: { initiativeId: result.initiativeId } })).toBe(1);
    expect(await db.outboxMessage.count({ where: { templateKey: 'tariff.accepted', organizationId: organization.id } })).toBe(2);
  });

  it('sin la casilla no se publica, y unas condiciones que no son las de ahora tampoco: nada se acepta ni se reserva', async () => {
    const { organization, director } = await entity();
    const draft = budget();
    const context = await loadFreshStudioContext(db, organization.id, new Date());
    const board = computeStudioBoard(context, draft);
    const terms = tariffTermsOf(context, draft, board);
    expect((await studioError(publishStudioInitiative(db, director, organization.id, { draft, expectedGoalCents: board.goalCents, expectedTerms: terms })))).toMatchObject({ reason: 'INVALID_INPUT' });
    expect((await studioError(publishStudioInitiative(db, director, organization.id, { draft, expectedGoalCents: board.goalCents, tariffAccepted: false, expectedTerms: terms })))).toMatchObject({ reason: 'INVALID_INPUT' });
    // Lo enseñado tenía otra comisión (la misma fecha de tarifas): son los cupos, no la tarifa.
    const stale = await studioError(publishStudioInitiative(db, director, organization.id, { draft, expectedGoalCents: board.goalCents, tariffAccepted: true, expectedTerms: { ...terms, commissionCents: terms.commissionCents + 1 } }));
    expect(stale.reason).toBe('STALE_BOARD');
    expect(await db.tariffAcceptance.count({ where: { organizationId: organization.id } })).toBe(0);
    expect(await db.initiative.count({ where: { organizationId: organization.id, status: 'FUNDRAISING' } })).toBe(0);
    expect((await db.organization.findUniqueOrThrow({ where: { id: organization.id } })).exemptRemainingCents).toBe(100_000);
  });

  it('si el Super-Admin cambia las tarifas de la entidad mientras se prepara, no se publica con las de antes: lo dice, y con las nuevas aceptadas sí se publica', async () => {
    const { organization, director } = await entity();
    const draft = budget();
    const before = await withAcceptedTerms(db, organization.id, { draft, expectedGoalCents: 0 });
    const goalBefore = before.expectedTerms.goalCents;
    // La ficha 360º sube el tramo 2, que es el de esta campaña.
    const { actor } = await verifiedSuperadmin(db);
    const own = await db.organization.findUniqueOrThrow({ where: { id: organization.id } });
    await saveOrganizationTariffs(db, actor, organization.id, {
      customRules: true, exemptLimitCents: own.exemptLimitCents, exemptCapPerCampaignCents: own.exemptCapPerCampaignCents, exemptCapPerCampaignBps: own.exemptCapPerCampaignBps, t1Bps: own.t1Bps, t2Bps: own.t2Bps + 100, t3Bps: own.t3Bps,
      sponsorFeeBps: own.sponsorFeeBps, sponsorDonationFeeBps: own.sponsorDonationFeeBps, fullIntegrityCheckCents: own.fullIntegrityCheckCents, ticketFeeFixedCents: own.ticketFeeFixedCents, ticketFeeBps: own.ticketFeeBps,
      voucherFeeFixedCents: own.voucherFeeFixedCents, voucherFeeBps: own.voucherFeeBps, maintActive: own.maintActive, maintPerInitCents: own.maintPerInitCents, maintAnnualCapCents: own.maintAnnualCapCents
    });
    const changed = await studioError(publishStudioInitiative(db, director, organization.id, { ...before, expectedGoalCents: goalBefore }));
    expect(changed.reason).toBe('TARIFF_CHANGED');
    expect(await db.tariffAcceptance.count({ where: { organizationId: organization.id } })).toBe(0);
    // Quien firma recibió el aviso del cambio, y el Estudio recalculó: con lo nuevo aceptado se publica, con su comisión nueva.
    expect(await db.outboxMessage.count({ where: { templateKey: 'tariff.changed', organizationId: organization.id, userId: director.userId } })).toBe(1);
    const fresh = await withAcceptedTerms(db, organization.id, { draft: { ...draft, initiativeId: changed.initiativeId ?? null }, expectedGoalCents: 0 });
    expect(fresh.expectedTerms.commissionCents).toBeGreaterThan(before.expectedTerms.commissionCents);
    const published = await publishStudioInitiative(db, director, organization.id, { ...fresh, expectedGoalCents: fresh.expectedTerms.goalCents });
    expect(published.published).toBe(true);
    expect((await db.tariffAcceptance.findFirstOrThrow({ where: { initiativeId: published.initiativeId } })).commissionCents).toBe(fresh.expectedTerms.commissionCents);
  });

  it('lo aceptado no se cambia ni se borra; solo se marca una vez como aplicado', async () => {
    const { organization, director } = await entity();
    const { initiativeId } = await publish(organization.id, director, budget());
    const acceptance = await db.tariffAcceptance.findFirstOrThrow({ where: { initiativeId } });
    const table = `"${TEST_SCHEMA}"."TariffAcceptance"`;
    await expect(db.$executeRawUnsafe(`UPDATE ${table} SET "commissionCents" = 0 WHERE "id" = $1`, acceptance.id)).rejects.toThrow(/KORUM_IMMUTABLE/);
    await expect(db.$executeRawUnsafe(`UPDATE ${table} SET "publishedAt" = now() WHERE "id" = $1`, acceptance.id)).rejects.toThrow(/KORUM_IMMUTABLE/);
    await expect(db.$executeRawUnsafe(`DELETE FROM ${table} WHERE "id" = $1`, acceptance.id)).rejects.toThrow(/KORUM_IMMUTABLE/);
    await expect(db.$executeRawUnsafe(`TRUNCATE ${table}`)).rejects.toThrow();
  });
});

describe('QA-FIN10 · taquilla y vales: la tarifa con la que se publicó vale hasta el final', () => {
  it('un evento guarda sus Gastos de gestión digital: la compra y la ficha los usan aunque la entidad cambie los suyos', async () => {
    const { organization, director } = await entity();
    const { initiativeId, published } = await publish(organization.id, director, event());
    expect(published).toBe(true);
    expect(await db.initiative.findUniqueOrThrow({ where: { id: initiativeId }, select: { digitalFeeFixedCents: true, digitalFeeBps: true } })).toEqual({ digitalFeeFixedCents: 45, digitalFeeBps: 200 });
    const acceptance = await db.tariffAcceptance.findFirstOrThrow({ where: { initiativeId } });
    expect(acceptance.termsJson).toMatchObject({ kind: 'EVENT', digitalFeeFixedCents: 45, digitalFeeBps: 200, units: 200 });

    // La entidad sube sus gastos a 1 € + 5 %: la taquilla abierta sigue cobrando 0,45 € + 2 %.
    await db.organization.update({ where: { id: organization.id }, data: { ticketFeeFixedCents: 100, ticketFeeBps: 500 } });
    const reservation = await reserveTickets(db, { initiativeId, quantity: 1, buyer: { guestEmail: `${uniqueId('compra')}@pruebas.example` }, paymentMethod: 'BIZUM' });
    const expectedFee = 45 + Math.round((800 * 200) / 10_000);
    expect(reservation.serviceFeeCents).toBe(expectedFee);
    const row = await getPublicInitiative(db, organization.slug, initiativeId);
    expect(buildTicketInfo(row, { ticketFeeFixedCents: 100, ticketFeeBps: 500 })?.feeUnitCents).toBe(expectedFee);
  });

  it('una venta de vales guarda su tarifa por compra: la compra y la ficha la usan aunque cambie la de la entidad', async () => {
    const { organization, director } = await entity();
    const draft = vouchers({ voucherValidOn: madridIsoDate(new Date(Date.now() + 60 * 86_400_000)) });
    const { initiativeId, published } = await publish(organization.id, director, draft);
    expect(published).toBe(true);
    expect(await db.initiative.findUniqueOrThrow({ where: { id: initiativeId }, select: { digitalFeeFixedCents: true, digitalFeeBps: true } })).toEqual({ digitalFeeFixedCents: 40, digitalFeeBps: 150 });
    await db.organization.update({ where: { id: organization.id }, data: { voucherFeeFixedCents: 90, voucherFeeBps: 400 } });
    const purchase = await reserveVouchers(db, { initiativeId, mode: 'VOUCHERS', quantity: 2, buyer: { guestEmail: `${uniqueId('vales')}@pruebas.example` }, paymentMethod: 'BIZUM' });
    expect(purchase.serviceFeeCents).toBe(40 + Math.round((600 * 150) / 10_000));
    const row = await getPublicInitiative(db, organization.slug, initiativeId);
    // La ficha pública lee la fila de la venta; aquí solo cuentan sus campos de vales.
    expect(buildVoucherCard(row as unknown as InitiativeRow, new Date(), { ticketFeeFixedCents: 0, ticketFeeBps: 0, voucherFeeFixedCents: 90, voucherFeeBps: 400 })).toMatchObject({ feeFixedCents: 40, feeBps: 150 });
  });

  it('una taquilla que sale a la venta sin tarifa guardada (escrita a mano) toma la de su entidad en ese momento, y ya no cambia', async () => {
    const { organization } = await entity();
    const initiative = await db.initiative.create({
      data: {
        walletEscrowId: uniqueId('WLT-ESC'), organizationId: organization.id, academicYear: '2026-2027', title: 'Teatro', category: TICKETING_CATEGORY, stage: 'Todo el colegio', status: 'FUNDRAISING', closesAt: new Date(Date.now() + 10 * 86_400_000),
        quarter: 'T1', goalCents: 10_000, description: 'Teatro de fin de curso', format: 'TICKETING', ticketSubtype: 'EVENT', ticketPriceCents: 500, ticketMax: 20, ticketFeeMode: 'ADD'
      },
      select: { id: true, digitalFeeFixedCents: true, digitalFeeBps: true }
    });
    expect(initiative).toMatchObject({ digitalFeeFixedCents: 45, digitalFeeBps: 200 });
    await expect(db.$executeRawUnsafe(`UPDATE "${TEST_SCHEMA}"."Initiative" SET "digitalFeeFixedCents" = 0 WHERE "id" = $1`, initiative.id)).rejects.toThrow(/KORUM_IMMUTABLE/);
  });
});

describe('QA-FIN07 · campaña al 0 %: se acepta al enviarla a revisión y se aplica al publicarse', () => {
  const colonias = (category: string): StudioDraft => ({
    ...budget({ category, title: 'Colonias de quinto', description: 'Tres días de colonias en la sierra con todo el curso', costMatCents: 120_000, costInstCents: 0 }),
    exemptPurpose: { type: 'TRIP_OR_CAMP', payeeName: 'Albergue Sierra Azul', activityOn: madridIsoDate(new Date(Date.now() + 40 * 86_400_000)) }
  });

  it('la aprobación la publica con las condiciones aceptadas al enviarla; si las tarifas cambian en esos días, no se publica y la entidad acepta las nuevas', async () => {
    const { organization, director, exempt } = await entity();
    const sent = await publish(organization.id, director, colonias(exempt), { exemptCommitment: true });
    expect(sent.published).toBe(false);
    const review = await db.exemptCampaignReview.findFirstOrThrow({ where: { initiativeId: sent.initiativeId, status: 'PENDING' } });
    const accepted = await db.tariffAcceptance.findFirstOrThrow({ where: { initiativeId: sent.initiativeId } });
    expect(accepted).toMatchObject({ purpose: 'REVIEW', reviewId: review.id, publishedAt: null, commissionCents: 0 });
    const { actor } = await verifiedSuperadmin(db);
    await decideExemptReview(db, actor, review.id, { decision: 'APPROVE', note: 'Todo en orden' });
    expect((await db.tariffAcceptance.findUniqueOrThrow({ where: { id: accepted.id } })).publishedAt).not.toBeNull();
    expect(await db.outboxMessage.count({ where: { templateKey: 'tariff.accepted', organizationId: organization.id } })).toBe(2);

    // Otra, y en sus días de revisión se enciende el mantenimiento de la entidad: la aprobación no la publica con lo de antes.
    const second = await publish(organization.id, director, { ...colonias(exempt), title: 'Colonias de sexto' }, { exemptCommitment: true });
    const secondReview = await db.exemptCampaignReview.findFirstOrThrow({ where: { initiativeId: second.initiativeId, status: 'PENDING' } });
    await db.organization.update({ where: { id: organization.id }, data: { maintActive: true, maintPerInitCents: 4_900, maintAnnualCapCents: 14_700 } });
    const outcome = await decideExemptReview(db, actor, secondReview.id, { decision: 'APPROVE' });
    expect(outcome).toMatchObject({ decision: 'APPROVED', outcome: { published: false, failure: 'FIGURES_CHANGED' } });
    expect(await db.tariffAcceptance.count({ where: { initiativeId: second.initiativeId, publishedAt: { not: null } } })).toBe(0);
    // Desde el Estudio, con la aprobación aún válida y las condiciones nuevas aceptadas, se publica sin otra revisión.
    const draft = { ...colonias(exempt), title: 'Colonias de sexto', initiativeId: second.initiativeId };
    const republished = await publish(organization.id, director, draft);
    expect(republished.published).toBe(true);
    const applied = await db.tariffAcceptance.findFirstOrThrow({ where: { initiativeId: second.initiativeId, publishedAt: { not: null } } });
    expect(applied).toMatchObject({ purpose: 'PUBLISH', maintFeeCents: 4_900 });
  });
});

describe('L-096 · el texto público que cambia con la campaña recaudando se guarda', () => {
  it('guarda lo que había antes de cada cambio, desde cuándo y hasta cuándo se vio; sin cambios no guarda nada; y no se puede tocar', async () => {
    const { organization, director } = await entity();
    const { initiativeId } = await publish(organization.id, director, budget());
    const publishedAt = (await db.tariffAcceptance.findFirstOrThrow({ where: { initiativeId } })).publishedAt!;

    await saveStudioDraft(db, director, organization.id, budget({ initiativeId }));
    expect(await db.initiativeTextVersion.count({ where: { initiativeId } })).toBe(0);

    await saveStudioDraft(db, director, organization.id, budget({ initiativeId, description: 'Ventilación y toldos para las aulas' }));
    await saveStudioDraft(db, director, organization.id, budget({ initiativeId, description: 'Ventilación y toldos para las aulas', rewardText: 'Fiesta de fin de curso' }));
    const versions = await db.initiativeTextVersion.findMany({ where: { initiativeId }, orderBy: { id: 'asc' } });
    expect(versions).toHaveLength(2);
    expect(versions[0]).toMatchObject({ description: 'Ventilación para las aulas', rewardText: 'Tarde de cine', replacedById: director.userId });
    expect(versions[0]!.validFrom?.getTime()).toBe(publishedAt.getTime());
    expect(versions[1]).toMatchObject({ description: 'Ventilación y toldos para las aulas', rewardText: 'Tarde de cine' });
    expect(versions[1]!.validFrom?.getTime()).toBe(versions[0]!.replacedAt.getTime());
    expect(await db.auditLog.count({ where: { action: 'studio.public_text_changed', organizationId: organization.id } })).toBe(2);

    // En el expediente, con lo aceptado.
    const terms = await loadDossierTerms(db, initiativeId);
    expect(terms.accepted).toMatchObject({ kind: 'BUDGET', purpose: 'PUBLISH' });
    expect(terms.textVersions.map((version) => version.description)).toEqual(['Ventilación para las aulas', 'Ventilación y toldos para las aulas']);
    expect(terms.totalTextVersions).toBe(2);

    const table = `"${TEST_SCHEMA}"."InitiativeTextVersion"`;
    await expect(db.$executeRawUnsafe(`UPDATE ${table} SET "description" = 'otra' WHERE "id" = $1`, versions[0]!.id)).rejects.toThrow(/KORUM_IMMUTABLE/);
    await expect(db.$executeRawUnsafe(`DELETE FROM ${table} WHERE "id" = $1`, versions[0]!.id)).rejects.toThrow(/KORUM_IMMUTABLE/);
  });
});

describe('auditoría financiera del 5.18 · el cambio de tarifas que llega mientras se publica', () => {
  /** Bloquea la fila de la entidad con un cambio de tarifas sin confirmar, lanza `act` (que espera esa fila al reservar los cupos) y confirma el cambio. */
  async function changeWhilePublishing(organizationId: string, data: { ticketFeeBps: number }, act: () => Promise<unknown>) {
    let pending: Promise<unknown> = Promise.resolve();
    await db.$transaction(
      async (tx) => {
        await tx.organization.update({ where: { id: organizationId }, data });
        pending = act().then(
          (value) => value,
          (error: unknown) => error
        );
        await new Promise((resolve) => setTimeout(resolve, 1500));
      },
      { timeout: 20_000 }
    );
    return pending;
  }

  it('la comprobación con la fila de la entidad bloqueada no publica con las tarifas de antes, aunque el cálculo inicial las diera por buenas', async () => {
    const { organization, director } = await entity();
    const saved = await saveStudioDraft(db, director, organization.id, event());
    const payload = await withAcceptedTerms(db, organization.id, { draft: event({ initiativeId: saved.initiativeId }), expectedGoalCents: saved.goalCents });
    // Sin tocar la fecha de las tarifas: si el cálculo inicial hubiera visto la tarifa nueva, saldría «han cambiado los cupos»; «han cambiado las tarifas» solo sale
    // de la segunda comprobación, dentro de la transacción.
    const outcome = await changeWhilePublishing(organization.id, { ticketFeeBps: 350 }, () => publishStudioInitiative(db, director, organization.id, payload));
    expect(outcome).toBeInstanceOf(StudioError);
    expect(outcome).toMatchObject({ reason: 'TARIFF_CHANGED' });
    const row = await db.initiative.findUniqueOrThrow({ where: { id: saved.initiativeId }, select: { status: true, quotaReservedAt: true } });
    expect(row).toEqual({ status: 'BUDGETING', quotaReservedAt: null });
    expect(await db.tariffAcceptance.count({ where: { initiativeId: saved.initiativeId } })).toBe(0);
  });

  it('tampoco la publica tras la revisión del 0 % si las tarifas cambian mientras se publica: queda aprobada sin publicar', async () => {
    const { organization, director, exempt } = await entity();
    const sent = await publish(organization.id, director, { ...budget({ category: exempt, title: 'Colonias de cuarto', description: 'Tres días de colonias en la sierra con todo el curso', costMatCents: 120_000, costInstCents: 0 }), exemptPurpose: { type: 'TRIP_OR_CAMP', payeeName: 'Albergue Sierra Azul', activityOn: madridIsoDate(new Date(Date.now() + 40 * 86_400_000)) } }, { exemptCommitment: true });
    const review = await db.exemptCampaignReview.findFirstOrThrow({ where: { initiativeId: sent.initiativeId, status: 'PENDING' } });
    const { actor } = await verifiedSuperadmin(db);
    const outcome = await changeWhilePublishing(organization.id, { ticketFeeBps: 350 }, () => decideExemptReview(db, actor, review.id, { decision: 'APPROVE' }));
    expect(outcome).toMatchObject({ decision: 'APPROVED', outcome: { published: false, failure: 'FIGURES_CHANGED' } });
    expect((await db.initiative.findUniqueOrThrow({ where: { id: sent.initiativeId } })).status).toBe('BUDGETING');
    expect(await db.tariffAcceptance.count({ where: { initiativeId: sent.initiativeId, publishedAt: { not: null } } })).toBe(0);
  });

  it('la aceptación no deja cambiar su identificador al marcarla como aplicada', async () => {
    const { organization, director, exempt } = await entity();
    const sent = await publish(organization.id, director, { ...budget({ category: exempt, title: 'Colonias de tercero', description: 'Tres días de colonias en la sierra con todo el curso', costMatCents: 120_000, costInstCents: 0 }), exemptPurpose: { type: 'TRIP_OR_CAMP', payeeName: 'Albergue Sierra Azul', activityOn: madridIsoDate(new Date(Date.now() + 40 * 86_400_000)) } }, { exemptCommitment: true });
    const acceptance = await db.tariffAcceptance.findFirstOrThrow({ where: { initiativeId: sent.initiativeId } });
    await expect(db.$executeRawUnsafe(`UPDATE "${TEST_SCHEMA}"."TariffAcceptance" SET "publishedAt" = now(), "id" = $1 WHERE "id" = $2`, acceptance.id + 100_000, acceptance.id)).rejects.toThrow(/KORUM_IMMUTABLE/);
  });

  it('dos guardados a la vez del texto de una campaña que recauda dejan las dos versiones, cada una con lo que había de verdad', async () => {
    const { organization, director, cosigner } = await entity();
    const { initiativeId } = await publish(organization.id, director, budget());
    await Promise.all([
      saveStudioDraft(db, director, organization.id, budget({ initiativeId, description: 'Texto de la dirección' })),
      saveStudioDraft(db, cosigner, organization.id, budget({ initiativeId, description: 'Texto de la presidencia' }))
    ]);
    const versions = await db.initiativeTextVersion.findMany({ where: { initiativeId }, orderBy: { id: 'asc' } });
    expect(versions).toHaveLength(2);
    // La primera guarda el texto publicado; la segunda, el que dejó la primera (no otra vez el publicado).
    expect(versions[0]!.description).toBe('Ventilación para las aulas');
    expect(['Texto de la dirección', 'Texto de la presidencia']).toContain(versions[1]!.description);
  });
});

describe('Sprint 5.19 · decisión 150 · quien publica se compromete a destinar lo recaudado a lo que describe', () => {
  it('sin la casilla del compromiso no se publica, ni se acepta ni se reserva nada; con ella queda guardado con lo aceptado, en la auditoría y en el email, y no se retoca', async () => {
    const { organization, director } = await entity();
    const draft = budget();
    const context = await loadFreshStudioContext(db, organization.id, new Date());
    const board = computeStudioBoard(context, draft);
    const terms = tariffTermsOf(context, draft, board);
    const missing = await studioError(publishStudioInitiative(db, director, organization.id, { draft, expectedGoalCents: board.goalCents, tariffAccepted: true, expectedTerms: terms }));
    expect(missing).toMatchObject({ reason: 'BLOCKED', detail: ['PURPOSE_COMMITMENT_MISSING'] });
    // El borrador queda guardado para no perder lo escrito, pero nada se ha aceptado, publicado ni reservado.
    expect(await db.tariffAcceptance.count({ where: { organizationId: organization.id } })).toBe(0);
    expect(await db.initiative.count({ where: { organizationId: organization.id, status: 'FUNDRAISING' } })).toBe(0);
    expect((await db.organization.findUniqueOrThrow({ where: { id: organization.id } })).exemptRemainingCents).toBe(100_000);
    // Una casilla «a medias» no vale: solo `true`.
    expect(await studioError(publishStudioInitiative(db, director, organization.id, { draft, expectedGoalCents: board.goalCents, tariffAccepted: true, expectedTerms: terms, purposeCommitment: false }))).toMatchObject({ reason: 'INVALID_INPUT' });

    const result = await publish(organization.id, director, { ...draft, initiativeId: missing.initiativeId ?? null });
    expect(result.published).toBe(true);
    const acceptance = await db.tariffAcceptance.findFirstOrThrow({ where: { initiativeId: result.initiativeId } });
    expect(acceptance).toMatchObject({ purpose: 'PUBLISH', purposeCommitment: true, acceptedById: director.userId });
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: 'studio.tariff_accepted', organizationId: organization.id, targetId: String(result.initiativeId) } });
    expect(audit.metadataJson).toMatchObject({ acceptanceId: acceptance.id, purposeCommitment: true });
    const email = await db.outboxMessage.findFirstOrThrow({ where: { templateKey: 'tariff.accepted', organizationId: organization.id } });
    expect(email.payloadJson).toMatchObject({ initiativeId: result.initiativeId, purposeCommitment: true });
    // El compromiso es parte de lo aceptado: la base no deja retocarlo.
    await expect(db.$executeRawUnsafe(`UPDATE "${TEST_SCHEMA}"."TariffAcceptance" SET "purposeCommitment" = false WHERE "id" = ${acceptance.id}`)).rejects.toThrow(/KORUM_IMMUTABLE/);
    expect((await db.tariffAcceptance.findUniqueOrThrow({ where: { id: acceptance.id } })).purposeCommitment).toBe(true);
  });

  it('también lo llevan un evento con entradas y una venta de vales, y una campaña al 0 % lo deja guardado al enviarse a revisión', async () => {
    const { organization, director, exempt } = await entity();
    for (const draft of [event(), vouchers()]) {
      const context = await loadFreshStudioContext(db, organization.id, new Date());
      const board = computeStudioBoard(context, draft);
      const blocked = await studioError(publishStudioInitiative(db, director, organization.id, { draft, expectedGoalCents: board.goalCents, tariffAccepted: true, expectedTerms: tariffTermsOf(context, draft, board) }));
      expect(blocked).toMatchObject({ reason: 'BLOCKED', detail: ['PURPOSE_COMMITMENT_MISSING'] });
      const published = await publish(organization.id, director, { ...draft, initiativeId: blocked.initiativeId ?? null });
      expect(published.published).toBe(true);
      expect(await db.tariffAcceptance.findFirstOrThrow({ where: { initiativeId: published.initiativeId } })).toMatchObject({ purposeCommitment: true });
    }
    const colonias: StudioDraft = {
      ...budget({ category: exempt, title: 'Colonias de cuarto', description: 'Tres días de colonias en la sierra con todo el curso', costMatCents: 120_000, costInstCents: 0 }),
      exemptPurpose: { type: 'TRIP_OR_CAMP', payeeName: 'Albergue Sierra Azul', activityOn: madridIsoDate(new Date(Date.now() + 40 * 86_400_000)) }
    };
    const sent = await publish(organization.id, director, colonias, { exemptCommitment: true });
    expect(sent.published).toBe(false);
    expect(await db.tariffAcceptance.findFirstOrThrow({ where: { initiativeId: sent.initiativeId } })).toMatchObject({ purpose: 'REVIEW', purposeCommitment: true });
  });
});
