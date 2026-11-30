import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { computeStudioBoard } from '@/core/studio/studio-board';
import { blankStudioDraft, defaultCloseOn, madridIsoDate, TICKETING_CATEGORY, type StudioDraft } from '@/core/studio/studio-draft';
import type { KorumPrismaClient } from '@/lib/prisma';
import { loadFreshStudioContext } from '@/repositories/studio.repository';
import type { SessionActor } from '@/repositories/tenant-guard';
import { decideExemptReview } from '@/services/admin/exempt-review-admin.service';
import { GlobalRulesRejectedError } from '@/services/admin/global-rules.service';
import { saveGlobalGoalCap, saveOrganizationGoalCap } from '@/services/admin/goal-cap.service';
import { OrgAdminRejectedError } from '@/services/admin/org-admin.service';
import { publishStudioInitiative, saveStudioDraft, StudioError } from '@/services/panel/studio.service';
import { createOrganization, createTestClient, createUser, uniqueId, verifiedSuperadmin, withAcceptedTerms } from './test-database';

/**
 * QA-FIN10 · Sprint 5.18b contra PostgreSQL real: el tope de la meta (decisiones 77 y 146) desde la consola, con su auditoría y sin tocar las tarifas; el Estudio
 * no publica una meta por encima del tope que aplica (el propio de la entidad o el global), tampoco si el Super-Admin lo baja mientras se publica (segunda
 * lectura con la fila de la entidad bloqueada) ni tras la revisión de una campaña al 0 %; y no publica entradas o vales cuya tarifa no cubre PAYCOMET (decisiones
 * 74 y 147). Lo ya publicado no cambia.
 */

let db: KorumPrismaClient;

beforeAll(async () => {
  db = createTestClient();
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
  await db.globalCategory.upsert({ where: { name: 'Infraestructura y Confort' }, create: { name: 'Infraestructura y Confort', icon: '🌡️', rule: 'BRACKETS', sortOrder: 1 }, update: { rule: 'BRACKETS' } });
  await db.globalCategory.upsert({ where: { name: TICKETING_CATEGORY }, create: { name: TICKETING_CATEGORY, icon: '🎟️', rule: 'EXEMPT', sortOrder: 6 }, update: { rule: 'EXEMPT' } });
});

afterAll(async () => {
  // La meta máxima global vuelve a vacía (sin límite): el resto de archivos no cuenta con ella.
  await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { maxGoalCents: null } });
  await db.$disconnect();
});

type Signer = Extract<SessionActor, { kind: 'user' }>;
const actorFor = (userId: string, organizationId: string, role: 'DIRECTOR' | 'COSIGNER'): Signer => ({ kind: 'user', userId, isSuperadmin: false, memberships: [{ organizationId, role }], secondFactor: true });

/** Entidad verificada con tarifa propia (ninguna otra prueba se la cambia), sus firmantes y una categoría al 0 % propia. */
async function entity(overrides: { maxGoalCents?: number | null; ticketFeeFixedCents?: number; ticketFeeBps?: number; voucherFeeFixedCents?: number; voucherFeeBps?: number } = {}) {
  const organization = await createOrganization(db, { kybStatus: 'VERIFIED', customRules: true, exemptRemainingCents: 0, exemptLimitCents: 0, ticketFeeFixedCents: 45, ticketFeeBps: 200, voucherFeeFixedCents: 45, voucherFeeBps: 200, ...overrides });
  const [director, cosigner] = await Promise.all([createUser(db, { twoFactorEnabled: true }), createUser(db, { twoFactorEnabled: true })]);
  await db.organizationMember.createMany({ data: [{ organizationId: organization.id, userId: director.id, role: 'DIRECTOR' }, { organizationId: organization.id, userId: cosigner.id, role: 'COSIGNER' }] });
  const exempt = uniqueId('Viajes');
  await db.organizationCategory.create({ data: { organizationId: organization.id, name: exempt, rule: 'EXEMPT' } });
  return { organization, exempt, director: actorFor(director.id, organization.id, 'DIRECTOR') };
}

const closesOn = () => defaultCloseOn(new Date(), 30);
const budget = (overrides: Partial<StudioDraft> = {}): StudioDraft => ({
  ...blankStudioDraft('BUDGET', 'SCHOOL', closesOn()),
  title: 'Aulas más frescas',
  description: 'Ventilación para las aulas',
  category: 'Infraestructura y Confort',
  costMatCents: 250_000,
  costInstCents: 0,
  rewardText: 'Tarde de cine',
  ...overrides
});
/** 350 entradas de 10 €, gestión encima: 3.500 € de meta. */
const event = (overrides: Partial<StudioDraft> = {}): StudioDraft => ({
  ...blankStudioDraft('TICKETING', 'SCHOOL', closesOn()),
  title: 'Festival solidario',
  description: 'Entradas para el festival de fin de curso',
  ticketSubtype: 'EVENT',
  ticketPriceCents: 1000,
  ticketMax: 350,
  ticketFeeMode: 'ADD',
  ...overrides
});
/** 350 vales de 10 €, gestión encima: 3.500 € de meta. */
const vouchers = (overrides: Partial<StudioDraft> = {}): StudioDraft => ({
  ...blankStudioDraft('TICKETING', 'SCHOOL', defaultCloseOn(new Date(), 20), 'VOUCHER'),
  title: 'Vales de la merienda',
  description: 'Cada vale, una merienda en el puesto del AFA.',
  ticketPriceCents: 1000,
  ticketMax: 350,
  ticketFeeMode: 'ADD',
  ...overrides
});

async function attempt(organizationId: string, actor: Signer, draft: StudioDraft, extra: Record<string, unknown> = {}): Promise<{ published: boolean; initiativeId: number } | StudioError> {
  const context = await loadFreshStudioContext(db, organizationId, new Date());
  const payload = await withAcceptedTerms(db, organizationId, { draft, expectedGoalCents: computeStudioBoard(context, draft).goalCents, ...extra });
  return publishStudioInitiative(db, actor, organizationId, payload).then(
    (value) => value,
    (error: unknown) => {
      if (error instanceof StudioError) return error;
      throw error;
    }
  );
}

describe('QA-FIN10 · la meta máxima desde la consola', () => {
  it('global: se guarda con el Super-Admin verificado, queda en la auditoría, no pisa lo que otra persona guardó y no toca las tarifas', async () => {
    const { actor } = await verifiedSuperadmin(db);
    const before = await db.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' }, select: { tariffsChangedAt: true, maxGoalCents: true } });
    const emails = await db.outboxMessage.count({ where: { templateKey: 'tariff.changed' } });
    try {
      expect(await saveGlobalGoalCap(db, actor, { maxGoalCents: 2_000_000, expectedCents: before.maxGoalCents })).toBe(true);
      const audit = await db.auditLog.findFirstOrThrow({ where: { action: 'rules.goal_cap_updated' }, orderBy: { id: 'desc' } });
      expect(audit).toMatchObject({ actorUserId: actor.userId, targetType: 'GlobalConfig', targetId: 'GLOBAL' });
      expect(audit.metadataJson).toEqual({ changes: { maxGoalCents: { from: before.maxGoalCents, to: 2_000_000 } } });
      // Lo mismo otra vez no cambia nada ni deja otra fila.
      expect(await saveGlobalGoalCap(db, actor, { maxGoalCents: 2_000_000, expectedCents: 2_000_000 })).toBe(false);
      expect(await db.auditLog.count({ where: { action: 'rules.goal_cap_updated', id: { gt: audit.id } } })).toBe(0);
      // Lo que se veía ya no es lo guardado: no se pisa.
      await expect(saveGlobalGoalCap(db, actor, { maxGoalCents: 1_000_000, expectedCents: null })).rejects.toMatchObject({ reason: 'STALE' });
      // Datos imposibles: 0, decimales, menos de 1 €.
      for (const wrong of [0, 50, 1500.5]) await expect(saveGlobalGoalCap(db, actor, { maxGoalCents: wrong, expectedCents: 2_000_000 })).rejects.toBeInstanceOf(GlobalRulesRejectedError);
      // No es una tarifa: ni fecha de «vigentes desde» ni email.
      const after = await db.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' }, select: { tariffsChangedAt: true } });
      expect(after.tariffsChangedAt).toEqual(before.tariffsChangedAt);
      expect(await db.outboxMessage.count({ where: { templateKey: 'tariff.changed' } })).toBe(emails);
      // Vacía otra vez: sin límite.
      expect(await saveGlobalGoalCap(db, actor, { maxGoalCents: null, expectedCents: 2_000_000 })).toBe(true);
    } finally {
      await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { maxGoalCents: before.maxGoalCents } });
    }
  });

  it('de una entidad: se guarda y se quita con su auditoría (que la entidad ve en su registro); una archivada no se toca', async () => {
    const { organization } = await entity();
    const { actor } = await verifiedSuperadmin(db);
    expect(await saveOrganizationGoalCap(db, actor, organization.id, { maxGoalCents: 300_000, expectedCents: null })).toBe(true);
    expect((await db.organization.findUniqueOrThrow({ where: { id: organization.id } })).maxGoalCents).toBe(300_000);
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: 'organization.goal_cap_updated', organizationId: organization.id } });
    expect(audit.metadataJson).toEqual({ changes: { maxGoalCents: { from: null, to: 300_000 } } });
    await expect(saveOrganizationGoalCap(db, actor, organization.id, { maxGoalCents: 400_000, expectedCents: null })).rejects.toMatchObject({ reason: 'STALE' });
    expect(await saveOrganizationGoalCap(db, actor, organization.id, { maxGoalCents: null, expectedCents: 300_000 })).toBe(true);
    expect((await db.organization.findUniqueOrThrow({ where: { id: organization.id } })).maxGoalCents).toBeNull();

    const archived = await createOrganization(db, { archivedAt: new Date() });
    await expect(saveOrganizationGoalCap(db, actor, archived.id, { maxGoalCents: 300_000, expectedCents: null })).rejects.toMatchObject({ reason: 'ARCHIVED' });
    await expect(saveOrganizationGoalCap(db, actor, uniqueId('nadie'), { maxGoalCents: 300_000, expectedCents: null })).rejects.toBeInstanceOf(OrgAdminRejectedError);
  });

  it('la base de datos no admite una meta máxima de 0 ni negativa', async () => {
    const { organization } = await entity();
    await expect(db.organization.update({ where: { id: organization.id }, data: { maxGoalCents: 0 } })).rejects.toThrow();
    await expect(db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { maxGoalCents: -1 } })).rejects.toThrow();
  });
});

describe('QA-FIN10 · el Estudio no publica por encima de la meta máxima', () => {
  it('con un tope propio de 3.000 €, ni campaña, ni taquilla, ni venta de vales de 3.500 €: nada se publica ni se acepta; con 3.500 €, sí', async () => {
    const { organization, director } = await entity({ maxGoalCents: 300_000 });
    for (const draft of [budget({ costMatCents: 330_000 }), event(), vouchers()]) {
      const outcome = await attempt(organization.id, director, draft);
      expect(outcome).toBeInstanceOf(StudioError);
      expect(outcome).toMatchObject({ reason: 'BLOCKED' });
      expect((outcome as StudioError).detail).toContain('GOAL_ABOVE_CAP');
    }
    expect(await db.initiative.count({ where: { organizationId: organization.id, status: 'FUNDRAISING' } })).toBe(0);
    expect(await db.tariffAcceptance.count({ where: { organizationId: organization.id } })).toBe(0);

    await db.organization.update({ where: { id: organization.id }, data: { maxGoalCents: 350_000 } });
    const published = await attempt(organization.id, director, event());
    expect(published).toMatchObject({ published: true });
  });

  it('sin tope propio manda el global (20.000 €); con uno propio más alto, el suyo; lo ya publicado no cambia al bajarlo', async () => {
    const before = await db.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' }, select: { maxGoalCents: true } });
    try {
      await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { maxGoalCents: 2_000_000 } });
      const big = budget({ costMatCents: 2_000_000 });
      const plain = await entity();
      expect(await attempt(plain.organization.id, plain.director, big)).toMatchObject({ reason: 'BLOCKED', detail: ['GOAL_ABOVE_CAP'] });
      const generous = await entity({ maxGoalCents: 5_000_000 });
      const published = await attempt(generous.organization.id, generous.director, big);
      expect(published).toMatchObject({ published: true });
      // Bajar el tope después no toca lo publicado.
      await db.organization.update({ where: { id: generous.organization.id }, data: { maxGoalCents: 100_000 } });
      const row = await db.initiative.findUniqueOrThrow({ where: { id: (published as { initiativeId: number }).initiativeId } });
      expect(row.status).toBe('FUNDRAISING');
    } finally {
      await db.globalConfig.update({ where: { id: 'GLOBAL' }, data: { maxGoalCents: before.maxGoalCents } });
    }
  });

  /** Bloquea la fila de la entidad con un cambio sin confirmar, lanza `act` (que espera esa fila al reservar los cupos) y confirma el cambio. */
  async function changeWhilePublishing(organizationId: string, maxGoalCents: number, act: () => Promise<unknown>) {
    let pending: Promise<unknown> = Promise.resolve();
    await db.$transaction(
      async (tx) => {
        await tx.organization.update({ where: { id: organizationId }, data: { maxGoalCents } });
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

  it('si el Super-Admin baja el tope mientras se publica, la segunda lectura con la fila bloqueada no publica: nada se reserva ni se acepta', async () => {
    const { organization, director } = await entity();
    const saved = await saveStudioDraft(db, director, organization.id, event());
    const payload = await withAcceptedTerms(db, organization.id, { draft: event({ initiativeId: saved.initiativeId }), expectedGoalCents: saved.goalCents });
    // El cálculo inicial lee el tope de antes (sin límite): solo la segunda lectura, dentro de la transacción, ve el nuevo.
    const outcome = await changeWhilePublishing(organization.id, 100_000, () => publishStudioInitiative(db, director, organization.id, payload));
    expect(outcome).toBeInstanceOf(StudioError);
    expect(outcome).toMatchObject({ reason: 'BLOCKED', detail: ['GOAL_ABOVE_CAP'] });
    const row = await db.initiative.findUniqueOrThrow({ where: { id: saved.initiativeId }, select: { status: true, quotaReservedAt: true } });
    expect(row).toEqual({ status: 'BUDGETING', quotaReservedAt: null });
    expect(await db.tariffAcceptance.count({ where: { initiativeId: saved.initiativeId } })).toBe(0);
  });

  it('una campaña al 0 % que se envió a revisión no se publica tras ella si el tope baja: queda aprobada sin publicar con su motivo, también si baja mientras se publica', async () => {
    const exemptDraft = (exempt: string, title: string): StudioDraft => ({
      ...budget({ category: exempt, title, description: 'Tres días de colonias en la sierra con todo el curso', costMatCents: 120_000 }),
      exemptPurpose: { type: 'TRIP_OR_CAMP', payeeName: 'Albergue Sierra Azul', activityOn: madridIsoDate(new Date(Date.now() + 40 * 86_400_000)) }
    });
    const { actor } = await verifiedSuperadmin(db);

    const first = await entity();
    const sent = await attempt(first.organization.id, first.director, exemptDraft(first.exempt, 'Colonias de cuarto'), { exemptCommitment: true });
    expect(sent).toMatchObject({ published: false });
    const sentId = (sent as { initiativeId: number }).initiativeId;
    await db.organization.update({ where: { id: first.organization.id }, data: { maxGoalCents: 100_000 } });
    const review = await db.exemptCampaignReview.findFirstOrThrow({ where: { initiativeId: sentId, status: 'PENDING' } });
    expect(await decideExemptReview(db, actor, review.id, { decision: 'APPROVE' })).toMatchObject({ decision: 'APPROVED', outcome: { published: false, failure: 'GOAL_ABOVE_CAP' } });
    expect((await db.initiative.findUniqueOrThrow({ where: { id: sentId } })).status).toBe('BUDGETING');
    expect(await db.exemptCampaignReview.findUniqueOrThrow({ where: { id: review.id } })).toMatchObject({ publishFailure: 'GOAL_ABOVE_CAP', publishedAt: null });
    const email = await db.outboxMessage.findFirstOrThrow({ where: { templateKey: 'exemptReview.approved', organizationId: first.organization.id }, orderBy: { id: 'desc' } });
    expect(email.payloadJson).toMatchObject({ published: false, failure: 'GOAL_ABOVE_CAP' });

    const second = await entity();
    const sentAgain = await attempt(second.organization.id, second.director, exemptDraft(second.exempt, 'Colonias de quinto'), { exemptCommitment: true });
    const pending = await db.exemptCampaignReview.findFirstOrThrow({ where: { initiativeId: (sentAgain as { initiativeId: number }).initiativeId, status: 'PENDING' } });
    const outcome = await changeWhilePublishing(second.organization.id, 100_000, () => decideExemptReview(db, actor, pending.id, { decision: 'APPROVE' }));
    expect(outcome).toMatchObject({ decision: 'APPROVED', outcome: { published: false, failure: 'GOAL_ABOVE_CAP' } });
  });
});

describe('QA-FIN10 · validez de los vales de una venta ya publicada (decisión 76; auditoría financiera del 5.18b, H1)', () => {
  it('una venta publicada antes del sprint con más de 3 meses de validez sigue guardando su texto y conserva su fecha', async () => {
    const { organization, director } = await entity();
    const draft = vouchers({ ticketPriceCents: 300, ticketMax: 100 });
    const published = await attempt(organization.id, director, draft);
    expect(published).toMatchObject({ published: true });
    const initiativeId = (published as { initiativeId: number }).initiativeId;
    // Como las publicadas con el máximo de antes (12 meses): la validez pasa a 7 meses del cierre.
    const row = await db.initiative.findUniqueOrThrow({ where: { id: initiativeId }, select: { closesAt: true } });
    const legacyValidity = new Date(row.closesAt.getTime() + 210 * 86_400_000);
    await db.initiative.update({ where: { id: initiativeId }, data: { voucherValidUntil: legacyValidity } });

    const saved = await saveStudioDraft(db, director, organization.id, { ...draft, initiativeId, voucherValidOn: madridIsoDate(legacyValidity), description: 'Cada vale, una merienda o un zumo en el puesto del AFA.' });
    expect(saved.initiativeId).toBe(initiativeId);
    const after = await db.initiative.findUniqueOrThrow({ where: { id: initiativeId }, select: { description: true, voucherValidUntil: true, status: true } });
    expect(after).toEqual({ description: 'Cada vale, una merienda o un zumo en el puesto del AFA.', voucherValidUntil: legacyValidity, status: 'FUNDRAISING' });
  });
});

describe('QA-FIN10 · entradas y vales con margen negativo (decisiones 74 y 147)', () => {
  it('con una tarifa que no cubre PAYCOMET no se publican entradas de 1 €, ni con la gestión dentro ni encima, ni vales; con la normal, sí', async () => {
    const low = await entity({ ticketFeeFixedCents: 5, ticketFeeBps: 0, voucherFeeFixedCents: 5, voucherFeeBps: 0 });
    for (const draft of [event({ ticketPriceCents: 100, ticketMax: 200, ticketFeeMode: 'INC' }), event({ ticketPriceCents: 100, ticketMax: 200, ticketFeeMode: 'ADD' }), vouchers({ ticketPriceCents: 100, ticketMax: 50, ticketFeeMode: 'INC' })]) {
      const outcome = await attempt(low.organization.id, low.director, draft);
      expect(outcome).toBeInstanceOf(StudioError);
      expect((outcome as StudioError).detail).toContain('GATEWAY_NOT_COVERED');
    }
    expect(await db.initiative.count({ where: { organizationId: low.organization.id, status: 'FUNDRAISING' } })).toBe(0);

    const normal = await entity();
    expect(await attempt(normal.organization.id, normal.director, event({ ticketPriceCents: 100, ticketMax: 200, ticketFeeMode: 'INC' }))).toMatchObject({ published: true });
  });
});
