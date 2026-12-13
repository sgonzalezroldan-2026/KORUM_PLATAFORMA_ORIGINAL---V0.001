import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { blankStudioDraft, defaultCloseOn, madridIsoDate, type StudioDraft } from '@/core/studio/studio-draft';
import { NO_DEBT, payoutFigures } from '@/core/payouts/campaign-payout-rules';
import { SuperadminRequiredError } from '@/core/security/superadmin-guard';
import { ENTITY_VISIBLE_ACTIONS, KORUM_INTERNAL_ACTIONS } from '@/core/audit/audit-catalog';
import type { KorumPrismaClient } from '@/lib/prisma';
import { loadExemptSlots } from '@/repositories/exempt-slots.repository';
import { loadGatewayRates } from '@/repositories/gateway-rates.repository';
import { decideExemptReview } from '@/services/admin/exempt-review-admin.service';
import { loadOrganizationExemptSlots, saveGlobalExemptSlotsCap, saveOrganizationExemptSlotsCap } from '@/services/admin/exempt-slots-cap.service';
import { GatewayCoverError, setGatewayCover } from '@/services/admin/gateway-cover.service';
import { saveOrganizationGatewayRates } from '@/services/admin/org-gateway-rates.service';
import { noticeGlobalTariffChange } from '@/services/admin/tariff-notice.service';
import { withdrawExemptReview } from '@/services/panel/exempt-review.service';
import { publishStudioInitiative, saveStudioDraft, StudioError } from '@/services/panel/studio.service';
import { inTransaction } from '@/lib/db';
import { createInitiative, createOrganization, createTestClient, signerOf, table, uniqueId, verifiedSuperadmin, withAcceptedTerms } from './test-database';

/**
 * QA-FIN15 y QA-FIN16 · Sprint 5.20a2 contra PostgreSQL real (decisiones 166 a 174): el tope de campañas al 0 % por curso (la plaza se ocupa al enviar a revisión,
 * se libera al retirarla o rechazarla, y la cuarta se publica con la comisión de su tramo y sin revisión; dos envíos a la vez no ocupan la misma plaza); la línea
 * de la pasarela con el IVA de PAYCOMET encima en lo que se publica desde ahora, que la base de datos no deja cambiar; el coste de PAYCOMET propio de una entidad,
 * que se avisa como un cambio de tarifas y que el aviso global no le cuenta; y «KORUM cubre la pasarela», solo en una campaña con presupuesto abierta y sin
 * liquidación pedida, con su auditoría, su aviso y su reflejo en la liquidación.
 */

let db: KorumPrismaClient;

beforeAll(async () => {
  db = createTestClient();
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
});

afterAll(async () => {
  await db.$disconnect();
});

const NOTE = 'Campaña solidaria de arranque: KORUM asume la pasarela de pago.';

/** Una entidad verificada con su propia categoría al 0 % y su tope propio de campañas al 0 % (así el global, que otras pruebas cambian, no le afecta). */
async function entity(ownCap: number | null = 2) {
  const organization = await createOrganization(db, { kybStatus: 'VERIFIED', exemptRemainingCents: 0, exemptLimitCents: 0, exemptCampaignsPerYear: ownCap });
  const exempt = uniqueId('Viajes');
  await db.organizationCategory.createMany({ data: [{ organizationId: organization.id, name: exempt, rule: 'EXEMPT' }, { organizationId: organization.id, name: 'Obras propias', rule: 'BRACKETS' }] });
  const director = await signerOf(db, organization.id, 'DIRECTOR');
  return { organization, director, exempt };
}

const closesOn = () => defaultCloseOn(new Date(), 30);

const colonias = (category: string, overrides: Partial<StudioDraft> = {}): StudioDraft => ({
  ...blankStudioDraft('BUDGET', 'SCHOOL', closesOn()),
  title: `Colonias ${uniqueId('curso')}`,
  description: 'Tres días de colonias en la sierra con todo el curso',
  category,
  costMatCents: 69_000,
  costInstCents: 0,
  contingencyBps: 0,
  exemptPurpose: { type: 'TRIP_OR_CAMP', payeeName: 'Albergue Sierra Azul', activityOn: madridIsoDate(new Date(Date.now() + 40 * 86_400_000)) },
  ...overrides
});

type Signer = Awaited<ReturnType<typeof signerOf>>;

async function saved(organizationId: string, actor: Signer, draft: StudioDraft) {
  const result = await saveStudioDraft(db, actor, organizationId, draft);
  return { draft: { ...draft, initiativeId: result.initiativeId }, goalCents: result.goalCents };
}

async function publish(organizationId: string, actor: Signer, draft: StudioDraft, goalCents: number) {
  return publishStudioInitiative(db, actor, organizationId, await withAcceptedTerms(db, organizationId, { draft, expectedGoalCents: goalCents, exemptCommitment: true }));
}

async function submit(organizationId: string, actor: Signer, draft: StudioDraft) {
  const first = await saved(organizationId, actor, draft);
  return { ...(await publish(organizationId, actor, first.draft, first.goalCents)), goalCents: first.goalCents };
}

describe('QA-FIN15 · tope de campañas al 0 % por curso (decisiones 166 y 169 a 171)', () => {
  it('la plaza se ocupa al enviar a revisión; sin plazas, la siguiente se publica con la comisión de su tramo y sin revisión', async () => {
    const { organization, director, exempt } = await entity(2);
    const one = await submit(organization.id, director, colonias(exempt));
    const two = await submit(organization.id, director, colonias(exempt));
    expect([one.published, two.published]).toEqual([false, false]);
    // Excursión de 690 € al 0 %: la meta lleva la pasarela con su IVA encima, 702 € (decisión 173).
    expect(one.goalCents).toBe(70_200);
    expect(await loadExemptSlots(db, organization.id, new Date())).toMatchObject({ cap: 2, usedCount: 2 });

    // La tercera ya no tiene plaza: la pizarra la calcula con la comisión de su tramo y se publica al momento, sin revisión ni sello.
    const third = await saved(organization.id, director, colonias(exempt));
    expect(third.goalCents).toBeGreaterThan(70_200);
    // En el borrador se conserva lo declarado (la falta de plaza puede ser pasajera); al publicarse con comisión, se vacía.
    expect(await db.initiative.findUniqueOrThrow({ where: { id: third.draft.initiativeId! }, select: { exemptPurposeType: true, exemptPayeeName: true } })).toEqual({ exemptPurposeType: 'TRIP_OR_CAMP', exemptPayeeName: 'Albergue Sierra Azul' });
    const outcome = await publish(organization.id, director, third.draft, third.goalCents);
    expect(outcome.published).toBe(true);
    const initiative = await db.initiative.findUniqueOrThrow({ where: { id: outcome.initiativeId } });
    expect(initiative).toMatchObject({ status: 'FUNDRAISING', exemptApprovedAt: null, gatewayVatOnTop: true, exemptPurposeType: null, exemptPayeeName: null, exemptActivityOn: null, exemptEvidenceFileId: null });
    expect(initiative.bracketFeeCents).toBeGreaterThan(0);
    expect(await db.exemptCampaignReview.count({ where: { initiativeId: outcome.initiativeId } })).toBe(0);
    // Las que ya tienen su plaza no la pierden.
    expect(await loadExemptSlots(db, organization.id, new Date())).toMatchObject({ usedCount: 2, holderIds: expect.arrayContaining([one.initiativeId, two.initiativeId]) });
  });

  it('retirarla o rechazarla libera la plaza; aprobada, la conserva; y el curso siguiente vuelve a empezar', async () => {
    const { organization, director, exempt } = await entity(1);
    const first = await submit(organization.id, director, colonias(exempt));
    expect((await loadExemptSlots(db, organization.id, new Date())).usedCount).toBe(1);
    await withdrawExemptReview(db, director, organization.id, first.initiativeId);
    expect((await loadExemptSlots(db, organization.id, new Date())).usedCount).toBe(0);

    const second = await submit(organization.id, director, colonias(exempt));
    expect(second.published).toBe(false);
    const { actor } = await verifiedSuperadmin(db);
    const review = await db.exemptCampaignReview.findFirstOrThrow({ where: { initiativeId: second.initiativeId, status: 'PENDING' } });
    await decideExemptReview(db, actor, review.id, { decision: 'REJECT', reason: 'UNCLEAR_PURPOSE', note: 'Indicad el albergue y el día de la salida, por favor.' });
    expect((await loadExemptSlots(db, organization.id, new Date())).usedCount).toBe(0);

    const third = await submit(organization.id, director, colonias(exempt));
    const pending = await db.exemptCampaignReview.findFirstOrThrow({ where: { initiativeId: third.initiativeId, status: 'PENDING' } });
    await decideExemptReview(db, actor, pending.id, { decision: 'APPROVE', note: 'Todo en orden, buen viaje.' });
    expect((await db.initiative.findUniqueOrThrow({ where: { id: third.initiativeId } })).status).toBe('FUNDRAISING');
    expect(await loadExemptSlots(db, organization.id, new Date())).toMatchObject({ usedCount: 1, holderIds: [third.initiativeId] });
    // Al empezar el curso siguiente (1 de septiembre) no cuenta: la plaza es del curso en que se envió.
    const nextCourse = new Date(Date.UTC(new Date().getUTCFullYear() + 1, 9, 1));
    expect(await loadExemptSlots(db, organization.id, nextCourse)).toMatchObject({ usedCount: 0 });
    // Devuelta al 100 %, tampoco ocupa plaza.
    await db.initiative.update({ where: { id: third.initiativeId }, data: { status: 'REFUNDED' } });
    expect((await loadExemptSlots(db, organization.id, new Date())).usedCount).toBe(0);
  });

  it('una aprobación que no se pudo publicar guarda la plaza en el Estudio; publicada después con la comisión de otra categoría, ya no la gasta', async () => {
    const { organization, director, exempt } = await entity(1);
    const sent = await submit(organization.id, director, colonias(exempt));
    // Aprobada (aquí, sola a los 5 días), pero sin publicar (cifras cambiadas): vuelve al Estudio con su aprobación, que sirve para publicarla después sin otra revisión.
    await db.exemptCampaignReview.updateMany({ where: { initiativeId: sent.initiativeId }, data: { status: 'AUTO_APPROVED', decidedAt: new Date(), publishFailure: 'FIGURES_CHANGED' } });
    await db.initiative.update({ where: { id: sent.initiativeId }, data: { exemptReviewDeadlineAt: null } });
    expect((await db.initiative.findUniqueOrThrow({ where: { id: sent.initiativeId } })).status).toBe('BUDGETING');
    expect(await loadExemptSlots(db, organization.id, new Date())).toMatchObject({ usedCount: 1, holderIds: [sent.initiativeId] });
    // La entidad la pasa a una categoría con comisión y la publica sin revisión: ya no es una campaña al 0 % y la plaza queda libre.
    await db.initiative.update({ where: { id: sent.initiativeId }, data: { status: 'FUNDRAISING', category: 'Obras propias' } });
    expect(await loadExemptSlots(db, organization.id, new Date())).toMatchObject({ usedCount: 0, holderIds: [] });
  });

  it('dos envíos a la vez con la última plaza: solo uno queda en revisión y el otro recibe la pizarra de nuevo', async () => {
    const { organization, director, exempt } = await entity(1);
    const a = await saved(organization.id, director, colonias(exempt));
    const b = await saved(organization.id, director, colonias(exempt));
    const results = await Promise.allSettled([publish(organization.id, director, a.draft, a.goalCents), publish(organization.id, director, b.draft, b.goalCents)]);
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toBeInstanceOf(StudioError);
    expect((rejected[0]!.reason as StudioError).reason).toBe('STALE_BOARD');
    expect(await db.exemptCampaignReview.count({ where: { organizationId: organization.id, status: 'PENDING' } })).toBe(1);
  });

  it('el tope global y el de cada entidad se cambian desde la consola, con su marca de lo que había y su auditoría', async () => {
    const { actor } = await verifiedSuperadmin(db);
    const global = await db.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' } });
    await expect(saveGlobalExemptSlotsCap(db, actor, { cap: 4, expected: global.exemptCampaignsPerYear + 1 })).rejects.toMatchObject({ reason: 'STALE' });
    expect(await saveGlobalExemptSlotsCap(db, actor, { cap: global.exemptCampaignsPerYear, expected: global.exemptCampaignsPerYear })).toBe(false);
    await expect(saveGlobalExemptSlotsCap(db, actor, { cap: 101, expected: global.exemptCampaignsPerYear })).rejects.toMatchObject({ reason: 'INVALID' });

    const { organization } = await entity(null);
    expect(await loadOrganizationExemptSlots(db, organization.id)).toMatchObject({ ownCap: null, globalCap: global.exemptCampaignsPerYear, usedCount: 0 });
    // La auditoría guarda desde dónde se hizo (huella de la IP y navegador resumido), como el motor de reglas.
    expect(await saveOrganizationExemptSlotsCap(db, actor, organization.id, { cap: 5, expected: null }, new Date(), { ipHash: 'huella-ip', userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/120.0' })).toBe(true);
    expect((await db.organization.findUniqueOrThrow({ where: { id: organization.id } })).exemptCampaignsPerYear).toBe(5);
    expect(await db.auditLog.findMany({ where: { action: 'organization.exempt_slots_updated', organizationId: organization.id }, select: { ipHash: true, userAgent: true } })).toEqual([{ ipHash: 'huella-ip', userAgent: expect.any(String) }]);
    // Volver al global, con lo que había en pantalla; sin el segundo factor reciente, no.
    expect(await saveOrganizationExemptSlotsCap(db, actor, organization.id, { cap: null, expected: 5 })).toBe(true);
    const { actor: stale } = await verifiedSuperadmin(db, new Date(Date.now() - 30 * 60_000));
    await expect(saveOrganizationExemptSlotsCap(db, stale, organization.id, { cap: 2, expected: null })).rejects.toBeInstanceOf(SuperadminRequiredError);
  });
});

describe('QA-FIN16 · la pasarela de pago la paga la campaña (decisiones 167, 172 y 173)', () => {
  it('lo publicado desde ahora lleva el IVA de PAYCOMET encima y la base de datos no deja cambiarlo; un borrador sí', async () => {
    const { organization, director } = await entity();
    const result = await submit(organization.id, director, colonias('Obras propias', { title: 'Toldos para el patio', costMatCents: 300_000, exemptPurpose: null }));
    expect(result.published).toBe(true);
    const published = await db.initiative.findUniqueOrThrow({ where: { id: result.initiativeId } });
    expect(published.gatewayVatOnTop).toBe(true);
    await expect(db.initiative.update({ where: { id: published.id }, data: { gatewayVatOnTop: false } })).rejects.toThrow(/gatewayVatOnTop/);
    // Lo publicado antes conserva su línea con el IVA dentro.
    const legacy = await createInitiative(db, organization.id, { status: 'FUNDRAISING' });
    expect(legacy.gatewayVatOnTop).toBe(false);
    await expect(db.initiative.update({ where: { id: legacy.id }, data: { gatewayVatOnTop: true } })).rejects.toThrow(/gatewayVatOnTop/);
    const draft = await createInitiative(db, organization.id, { status: 'BUDGETING' });
    await expect(db.initiative.update({ where: { id: draft.id }, data: { gatewayVatOnTop: true } })).resolves.toMatchObject({ gatewayVatOnTop: true });
    // Una taquilla nunca lleva la marca: su pasarela la pagan los Gastos de gestión digital.
    await expect(createInitiative(db, organization.id, { status: 'BUDGETING', format: 'TICKETING', ticketPriceCents: 500, ticketMax: 10, gatewayVatOnTop: true })).rejects.toThrow();
  });

  it('el coste de PAYCOMET propio de una entidad se usa en su pizarra y en sus cobros, y se avisa como un cambio de tarifas', async () => {
    const { organization, director } = await entity();
    const global = await db.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' } });
    expect(await loadGatewayRates(db, organization.id)).toEqual({ pctBps: global.gatewayPctBps, fixedCents: global.gatewayFixedCents });
    const before = await saved(organization.id, director, colonias('Obras propias', { title: 'Toldos', costMatCents: 300_000, exemptPurpose: null }));

    const { actor } = await verifiedSuperadmin(db);
    const own = { pctBps: global.gatewayPctBps + 50, fixedCents: global.gatewayFixedCents + 6 };
    await expect(saveOrganizationGatewayRates(db, actor, organization.id, { rates: own, expected: { pctBps: 1, fixedCents: 1 } })).rejects.toMatchObject({ reason: 'STALE' });
    expect(await saveOrganizationGatewayRates(db, actor, organization.id, { rates: own, expected: null }, new Date(), { ipHash: 'huella-ip', userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/120.0' })).toBe(true);
    expect(await loadGatewayRates(db, organization.id)).toEqual(own);
    const notice = await db.outboxMessage.findFirstOrThrow({ where: { templateKey: 'tariff.changed', organizationId: organization.id } });
    expect(notice.payloadJson).toMatchObject({ scope: 'ENTITY', changes: expect.arrayContaining([{ key: 'gatewayPctBps', from: global.gatewayPctBps, to: own.pctBps }]) });
    expect((await db.organization.findUniqueOrThrow({ where: { id: organization.id } })).tariffsChangedAt).not.toBeNull();
    expect(await db.auditLog.findMany({ where: { action: 'organization.gateway_rates_updated', organizationId: organization.id }, select: { ipHash: true, userAgent: true } })).toEqual([{ ipHash: 'huella-ip', userAgent: expect.any(String) }]);

    // El mismo borrador, guardado otra vez, lleva la pasarela de la entidad: más cara, meta más alta.
    const after = await saved(organization.id, director, before.draft);
    expect(after.goalCents).toBeGreaterThan(before.goalCents);
    // Sin tarifa propia y sin cambio: vacío vuelve al global.
    expect(await saveOrganizationGatewayRates(db, actor, organization.id, { rates: null, expected: own })).toBe(true);
    expect(await loadGatewayRates(db, organization.id)).toEqual({ pctBps: global.gatewayPctBps, fixedCents: global.gatewayFixedCents });
    // Los dos o ninguno: la base de datos no deja uno solo.
    await expect(db.organization.update({ where: { id: organization.id }, data: { gatewayPctBps: 120 } })).rejects.toThrow();
  });

  it('el aviso de un cambio global de la pasarela no le llega a la entidad que tiene la suya propia, y sí el resto de cambios', async () => {
    const plain = await createOrganization(db, { kybStatus: 'VERIFIED' });
    const own = await createOrganization(db, { kybStatus: 'VERIFIED', gatewayPctBps: 150, gatewayFixedCents: 12 });
    await signerOf(db, plain.id, 'DIRECTOR');
    await signerOf(db, own.id, 'DIRECTOR');
    const noticesOf = (organizationId: string) => db.outboxMessage.findMany({ where: { templateKey: 'tariff.changed', organizationId }, select: { payloadJson: true }, orderBy: { id: 'asc' } });
    // El aviso global toca la fecha «vigentes desde» de la plataforma y de todas las entidades: se deja como estaba, con sus emails fuera, para las demás pruebas.
    const globalBefore = (await db.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' }, select: { tariffsChangedAt: true } })).tariffsChangedAt;
    const orgsBefore = new Map((await db.organization.findMany({ select: { id: true, tariffsChangedAt: true } })).map((org) => [org.id, org.tariffsChangedAt]));
    const first = new Date();
    const second = new Date(first.getTime() + 1_000);
    onTestFinished(async () => {
      await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { tariffsChangedAt: globalBefore } });
      for (const org of await db.organization.findMany({ where: { tariffsChangedAt: { in: [first, second] } }, select: { id: true } })) {
        await db.organization.update({ where: { id: org.id }, data: { tariffsChangedAt: orgsBefore.get(org.id) ?? null } });
      }
      await db.outboxMessage.deleteMany({ where: { templateKey: 'tariff.changed', status: 'PENDING', createdAt: { gte: first }, organizationId: { notIn: [plain.id, own.id] }, payloadJson: { path: ['scope'], equals: 'GLOBAL' } } });
    });

    await inTransaction(db, (tx) => noticeGlobalTariffChange(tx, [{ key: 'gatewayPctBps', from: 100, to: 110 }], first));
    expect(await noticesOf(plain.id)).toHaveLength(1);
    expect(await noticesOf(own.id)).toHaveLength(0);

    await inTransaction(db, (tx) => noticeGlobalTariffChange(tx, [{ key: 'gatewayFixedCents', from: 9, to: 10 }, { key: 'maintPerInitCents', from: 4_900, to: 5_900 }], second));
    expect(await noticesOf(plain.id)).toHaveLength(2);
    const [ownNotice, ...more] = await noticesOf(own.id);
    expect(more).toHaveLength(0);
    expect(ownNotice?.payloadJson).toMatchObject({ scope: 'GLOBAL', changes: [{ key: 'maintPerInitCents', from: 4_900, to: 5_900 }] });
  });
});

describe('QA-FIN16 · «KORUM cubre la pasarela» (decisión 174)', () => {
  async function openBudget(organizationId: string, overrides: Parameters<typeof createInitiative>[2] = {}) {
    return createInitiative(db, organizationId, { status: 'FUNDRAISING', goalCents: 315_200, raisedCents: 315_200, bracketFeeCents: 10_000, maintFeeCents: 0, gatewayFeeCents: 5_200, gatewayVatOnTop: true, ...overrides });
  }

  it('el Super-Admin la pone con su motivo: auditoría y aviso; la meta no cambia y al liquidar la entidad recibe también la línea de la pasarela', async () => {
    const { organization } = await entity();
    const initiative = await openBudget(organization.id);
    const { actor } = await verifiedSuperadmin(db);
    expect(await setGatewayCover(db, actor, { initiativeId: initiative.id, cover: true, expectedCovered: false, note: NOTE })).toBe(true);
    const covered = await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } });
    expect(covered).toMatchObject({ absorbsGatewayCostByKorum: true, goalCents: 315_200, gatewayFeeCents: 5_200 });
    expect(covered.gatewayCoveredAt).toBeInstanceOf(Date);
    // Quién lo hizo queda en la auditoría (Sprint 5.11c, N45: la columna se retiró).
    expect(await db.auditLog.count({ where: { action: 'initiative.gateway_covered', targetId: String(initiative.id), actorUserId: actor.userId } })).toBe(1);
    const visible = await db.auditLog.findFirstOrThrow({ where: { action: 'initiative.gateway_covered', targetId: String(initiative.id) } });
    expect(visible).toMatchObject({ organizationId: organization.id, actorUserId: actor.userId });
    expect(JSON.stringify(visible.metadataJson)).not.toContain(NOTE);
    // El motivo queda guardado solo para KORUM, aunque el email se purgue o la entidad no tenga a nadie que firme.
    const internal = await db.auditLog.findFirstOrThrow({ where: { action: 'initiative.gateway_cover_internal', targetId: String(initiative.id) } });
    expect(internal).toMatchObject({ organizationId: organization.id, actorUserId: actor.userId, metadataJson: expect.objectContaining({ cover: true, note: NOTE }) });
    expect(KORUM_INTERNAL_ACTIONS).toContain('initiative.gateway_cover_internal');
    // Un motivo largo (hasta 2.000 caracteres) se guarda entero: es lo único que queda cuando el email se purga.
    const longNote = `Campaña de arranque en un barrio con pocos recursos. ${'KORUM asume la pasarela para que llegue todo el dinero al proyecto. '.repeat(22)}`.trim();
    expect(longNote.length).toBeGreaterThan(1_400);
    const other = await openBudget(organization.id);
    expect(await setGatewayCover(db, actor, { initiativeId: other.id, cover: true, expectedCovered: false, note: longNote })).toBe(true);
    expect((await db.auditLog.findFirstOrThrow({ where: { action: 'initiative.gateway_cover_internal', targetId: String(other.id) } })).metadataJson).toMatchObject({ note: longNote });
    expect(ENTITY_VISIBLE_ACTIONS).not.toContain('initiative.gateway_cover_internal');
    expect(ENTITY_VISIBLE_ACTIONS).toContain('initiative.gateway_covered');
    const email = await db.outboxMessage.findFirstOrThrow({ where: { templateKey: 'gateway.covered', organizationId: organization.id } });
    expect(email.payloadJson).toMatchObject({ initiativeId: initiative.id, amountCents: 5_200, note: NOTE });
    // Al liquidar, KORUM no retiene la línea: la entidad recibe lo recaudado menos la comisión.
    const figures = payoutFigures({ ...covered, entityChargeCents: 0, debt: NO_DEBT });
    expect(figures).toMatchObject({ gatewayInGoalCents: 0, netPaidCents: 315_200 - 10_000 });
    // La misma marca otra vez no hace nada; quien tenía otra en pantalla, STALE.
    expect(await setGatewayCover(db, actor, { initiativeId: initiative.id, cover: true, expectedCovered: true, note: NOTE })).toBe(false);
    await expect(setGatewayCover(db, actor, { initiativeId: initiative.id, cover: false, expectedCovered: false, note: NOTE })).rejects.toMatchObject({ reason: 'STALE' });

    // Se quita antes de pedir la liquidación: vuelve a retenerse, con su aviso.
    expect(await setGatewayCover(db, actor, { initiativeId: initiative.id, cover: false, expectedCovered: true, note: 'Error al marcarla: la pasarela se retiene como se publicó.' })).toBe(true);
    expect(await db.initiative.findUniqueOrThrow({ where: { id: initiative.id } })).toMatchObject({ absorbsGatewayCostByKorum: false, gatewayCoveredAt: null });
    expect(await db.outboxMessage.count({ where: { templateKey: 'gateway.uncovered', organizationId: organization.id } })).toBeGreaterThan(0);
  });

  it('solo en una campaña con presupuesto abierta, sin liquidación pedida, con un motivo válido y el segundo factor reciente; la base de datos lo vuelve a exigir', async () => {
    const { organization } = await entity();
    const { actor } = await verifiedSuperadmin(db);
    const cover = (initiativeId: number, note = NOTE) => setGatewayCover(db, actor, { initiativeId, cover: true, expectedCovered: false, note });

    const event = await createInitiative(db, organization.id, { status: 'FUNDRAISING', format: 'TICKETING', ticketPriceCents: 500, ticketMax: 10 });
    await expect(cover(event.id)).rejects.toMatchObject({ reason: 'NOT_BUDGET' });
    const draft = await createInitiative(db, organization.id, { status: 'BUDGETING' });
    await expect(cover(draft.id)).rejects.toMatchObject({ reason: 'NOT_OPEN' });
    const closed = await openBudget(organization.id, { status: 'CLOSED' });
    await expect(cover(closed.id)).rejects.toMatchObject({ reason: 'NOT_OPEN' });
    await expect(cover(2_147_000_000)).rejects.toMatchObject({ reason: 'NOT_FOUND' });
    const open = await openBudget(organization.id);
    await expect(cover(open.id, 'corto')).rejects.toMatchObject({ reason: 'INVALID', fields: ['note'] });
    await expect(cover(open.id, 'Escribid a familia@correo.example para más detalles del caso.')).rejects.toBeInstanceOf(GatewayCoverError);
    const { actor: stale } = await verifiedSuperadmin(db, new Date(Date.now() - 30 * 60_000));
    await expect(setGatewayCover(db, stale, { initiativeId: open.id, cover: true, expectedCovered: false, note: NOTE })).rejects.toBeInstanceOf(SuperadminRequiredError);

    // Rehecha por votación, su reparto se calculó con la marca de entonces: ni el servicio ni la base de datos dejan cambiarla.
    // La votación se abre sobre una campaña vencida y, al cerrarse con un proyecto ganador, la campaña vuelve a estar conseguida.
    const resized = await openBudget(organization.id, { status: 'EXPIRED' });
    await db.resizePoll.create({ data: { initiativeId: resized.id, optionsJson: ['Proyecto más pequeño', 'Otro proyecto'], closesAt: new Date(Date.now() + 86_400_000), originalGoalCents: 400_000, raisedAtLaunchCents: 315_200 } });
    await db.resizePoll.update({ where: { initiativeId: resized.id }, data: { status: 'CLOSED_APPROVED', closedAt: new Date(), talliedAt: new Date(), winningOptionIndex: 0, newGoalCents: 315_200 } });
    await db.initiative.update({ where: { id: resized.id }, data: { status: 'GOAL_REACHED' } });
    await expect(cover(resized.id)).rejects.toMatchObject({ reason: 'RESIZED' });
    await expect(db.$executeRawUnsafe(`UPDATE ${table('Initiative')} SET "absorbsGatewayCostByKorum" = true, "gatewayCoveredAt" = now() WHERE "id" = $1`, resized.id)).rejects.toThrow(/votación/);
    expect((await db.initiative.findUniqueOrThrow({ where: { id: resized.id } })).absorbsGatewayCostByKorum).toBe(false);

    // Con la liquidación pedida, ni el servicio ni la base de datos dejan cambiarla.
    const reached = await openBudget(organization.id, { status: 'GOAL_REACHED' });
    await db.escrowPayout.create({ data: { organizationId: organization.id, initiativeId: reached.id, destinationType: 'ORGANIZATION', beneficiaryName: organization.legalName, netPaidCents: 300_000, korumFeeSettledCents: 10_000 } });
    await expect(cover(reached.id)).rejects.toMatchObject({ reason: 'PAYOUT_REQUESTED' });
    await expect(db.$executeRawUnsafe(`UPDATE ${table('Initiative')} SET "absorbsGatewayCostByKorum" = true, "gatewayCoveredAt" = now() WHERE "id" = $1`, reached.id)).rejects.toThrow(/liquidación/);
    // Ni en una campaña cerrada, ni la marca sin su fecha.
    await expect(db.$executeRawUnsafe(`UPDATE ${table('Initiative')} SET "absorbsGatewayCostByKorum" = true, "gatewayCoveredAt" = now() WHERE "id" = $1`, closed.id)).rejects.toThrow(/recaudando/);
    await expect(db.$executeRawUnsafe(`UPDATE ${table('Initiative')} SET "absorbsGatewayCostByKorum" = true WHERE "id" = $1`, open.id)).rejects.toThrow();
    expect(await db.auditLog.count({ where: { action: 'initiative.gateway_covered', organizationId: organization.id } })).toBe(0);
  });

  it('una campaña publicada antes con la pasarela fuera de su meta (como la #8 de la semilla) no deja de cubrirse: el proyecto no recibiría lo que dice su ficha', async () => {
    const { organization } = await entity();
    const { actor } = await verifiedSuperadmin(db);
    // Proyecto de 4.500,00 € con meta de 4.500,00 €: los 62,50 € de la pasarela nunca entraron en la meta y KORUM los paga.
    const legacy = await openBudget(organization.id, {
      goalCents: 450_000,
      raisedCents: 100_000,
      costMatCents: 450_000,
      costInstCents: 0,
      contingencyBps: 0,
      bracketFeeCents: 0,
      maintFeeCents: 0,
      gatewayFeeCents: 6_250,
      gatewayVatOnTop: false,
      absorbsGatewayCostByKorum: true
    });
    const uncover = { initiativeId: legacy.id, cover: false, expectedCovered: true, note: NOTE };
    await expect(setGatewayCover(db, actor, uncover)).rejects.toMatchObject({ reason: 'LINE_OUTSIDE_GOAL' });
    await expect(
      db.$executeRawUnsafe(`UPDATE ${table('Initiative')} SET "absorbsGatewayCostByKorum" = false, "gatewayCoveredAt" = NULL WHERE "id" = $1`, legacy.id)
    ).rejects.toThrow(/fuera de su meta/);
    expect(await db.initiative.findUniqueOrThrow({ where: { id: legacy.id } })).toMatchObject({ absorbsGatewayCostByKorum: true, goalCents: 450_000 });
    expect(payoutFigures({ ...(await db.initiative.findUniqueOrThrow({ where: { id: legacy.id } })), entityChargeCents: 0, debt: NO_DEBT })).toMatchObject({ gatewayInGoalCents: 0 });
    expect(await db.auditLog.count({ where: { action: 'initiative.gateway_uncovered', organizationId: organization.id } })).toBe(0);
    // Con la línea dentro de la meta, en cambio, se quita como siempre.
    const normal = await openBudget(organization.id, { absorbsGatewayCostByKorum: true });
    expect(await setGatewayCover(db, actor, { initiativeId: normal.id, cover: false, expectedCovered: true, note: NOTE })).toBe(true);
  });
});
