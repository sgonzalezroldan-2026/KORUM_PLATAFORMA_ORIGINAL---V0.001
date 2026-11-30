import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { blankStudioDraft, defaultCloseOn, madridIsoDate, type StudioDraft } from '@/core/studio/studio-draft';
import { SuperadminRequiredError } from '@/core/security/superadmin-guard';
import type { KorumPrismaClient } from '@/lib/prisma';
import { getPublicInitiativeCard } from '@/repositories/public.repository';
import { getPosterData } from '@/repositories/studio.repository';
import { ResourceNotFoundError } from '@/repositories/tenant-guard';
import { decideExemptReview, ExemptReviewDecisionError, publishDueExemptReviews } from '@/services/admin/exempt-review-admin.service';
import { loadExemptCampaigns } from '@/services/admin/exempt-campaigns';
import { loadExemptReviewTray } from '@/services/admin/exempt-review-tray';
import { draftFingerprint, ExemptReviewError, submitExemptReview, withdrawExemptReview } from '@/services/panel/exempt-review.service';
import { publishReviewedCampaign } from '@/services/panel/exempt-review-publish';
import { discardStudioDraft, publishStudioInitiative, saveStudioDraft, StudioError } from '@/services/panel/studio.service';
import { createOrganization, createTestClient, signerOf, uniqueId, verifiedSuperadmin, withAcceptedTerms } from './test-database';

/**
 * QA-FIN14 · Revisión de las campañas al 0 % por el Super-Admin contra PostgreSQL real (Sprint 5.18a3, decisiones 138 a 143): publicar una campaña de categoría
 * al 0 % la deja en revisión, sin cobrar y fuera del portal; no se edita mientras tanto (se retira para editarla); el Super-Admin la aprueba (se publica con el
 * sello) o la rechaza con motivo (vuelve al Estudio); sin respuesta en 5 días se publica sola y sin sello; una aprobación que no se pudo publicar sirve para
 * publicarla después sin otra revisión si el texto no cambió; y el texto que cambia con la campaña recaudando queda marcado para la consola.
 */

let db: KorumPrismaClient;

beforeAll(async () => {
  db = createTestClient();
  await db.globalConfig.upsert({ where: { id: 'GLOBAL' }, create: { id: 'GLOBAL' }, update: {} });
});

afterAll(async () => {
  await db.$disconnect();
});

/** Una entidad verificada con su propia categoría al 0 % (así ninguna otra prueba la cambia) y otra por tramos. */
async function entity() {
  const organization = await createOrganization(db, { kybStatus: 'VERIFIED', exemptRemainingCents: 0, exemptLimitCents: 0 });
  const exempt = uniqueId('Viajes');
  await db.organizationCategory.createMany({ data: [{ organizationId: organization.id, name: exempt, rule: 'EXEMPT' }, { organizationId: organization.id, name: 'Obras propias', rule: 'BRACKETS' }] });
  const director = await signerOf(db, organization.id, 'DIRECTOR');
  return { organization, director, exempt };
}

const closesOn = () => defaultCloseOn(new Date(), 30);
const activityOn = () => madridIsoDate(new Date(Date.now() + 40 * 86_400_000));

const colonias = (category: string, overrides: Partial<StudioDraft> = {}): StudioDraft => ({
  ...blankStudioDraft('BUDGET', 'SCHOOL', closesOn()),
  title: 'Colonias de quinto',
  description: 'Tres días de colonias en la sierra con todo el curso',
  category,
  costMatCents: 120_000,
  costInstCents: 0,
  exemptPurpose: { type: 'TRIP_OR_CAMP', payeeName: 'Albergue Sierra Azul', activityOn: activityOn() },
  ...overrides
});

async function goalOf(organizationId: string, draft: StudioDraft, actor: Awaited<ReturnType<typeof signerOf>>) {
  const saved = await saveStudioDraft(db, actor, organizationId, draft);
  return { ...draft, initiativeId: saved.initiativeId, goalCents: saved.goalCents };
}

async function submit(organizationId: string, actor: Awaited<ReturnType<typeof signerOf>>, draft: StudioDraft) {
  const saved = await goalOf(organizationId, draft, actor);
  const { goalCents, ...accepted } = saved;
  const outcome = await publishStudioInitiative(db, actor, organizationId, await withAcceptedTerms(db, organizationId, { draft: accepted, expectedGoalCents: goalCents, exemptCommitment: true }));
  return { outcome, draft: accepted, goalCents };
}

async function studioError(promise: Promise<unknown>): Promise<StudioError> {
  const error = await promise.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(StudioError);
  return error as StudioError;
}

const pendingReview = (initiativeId: number) => db.exemptCampaignReview.findFirstOrThrow({ where: { initiativeId, status: 'PENDING' } });

describe('QA-FIN14 · enviar una campaña al 0 % a revisión', () => {
  it('queda en revisión, sin cobrar y fuera del portal, con lo enviado guardado y el acuse a quienes firman', async () => {
    const { organization, director, exempt } = await entity();
    const { outcome } = await submit(organization.id, director, colonias(exempt));
    expect(outcome.published).toBe(false);
    expect(outcome.reviewDeadlineAt).toBeInstanceOf(Date);

    const initiative = await db.initiative.findUniqueOrThrow({ where: { id: outcome.initiativeId } });
    expect(initiative).toMatchObject({ status: 'BUDGETING', quotaReservedAt: null, exemptPurposeType: 'TRIP_OR_CAMP', exemptPayeeName: 'Albergue Sierra Azul', bracketFeeCents: 0, exemptApprovedAt: null });
    expect(initiative.exemptReviewDeadlineAt?.getTime()).toBe(outcome.reviewDeadlineAt?.getTime());
    await expect(getPublicInitiativeCard(db, outcome.initiativeId)).rejects.toBeInstanceOf(ResourceNotFoundError);

    const review = await pendingReview(outcome.initiativeId);
    expect(review).toMatchObject({ title: 'Colonias de quinto', category: exempt, purposeType: 'TRIP_OR_CAMP', payeeName: 'Albergue Sierra Azul', goalCents: initiative.goalCents });
    // Acaba en la última pasada de la tarea diaria dentro de los 5 días (H3): entre 4 y 5 días, a las 05:00 UTC.
    const span = review.deadlineAt.getTime() - review.submittedAt.getTime();
    expect(span).toBeGreaterThan(4 * 86_400_000);
    expect(span).toBeLessThanOrEqual(5 * 86_400_000);
    expect(review.deadlineAt.getUTCHours()).toBe(5);
    expect(review.commitmentVersion.length).toBeGreaterThan(0);
    expect(await db.outboxMessage.count({ where: { organizationId: organization.id, templateKey: 'exemptReview.submitted' } })).toBeGreaterThan(0);
    expect(await db.auditLog.count({ where: { action: 'exempt_review.submitted', targetId: String(outcome.initiativeId) } })).toBe(1);
  });

  it('sin el compromiso de quien firma no se envía', async () => {
    const { organization, director, exempt } = await entity();
    const saved = await goalOf(organization.id, colonias(exempt), director);
    const { goalCents, ...draft } = saved;
    const error = await studioError(publishStudioInitiative(db, director, organization.id, await withAcceptedTerms(db, organization.id, { draft, expectedGoalCents: goalCents })));
    expect(error.reason).toBe('BLOCKED');
    expect(error.detail).toEqual(['EXEMPT_COMMITMENT_MISSING']);
    expect(await db.exemptCampaignReview.count({ where: { initiativeId: saved.initiativeId } })).toBe(0);
  });

  it('sin destino declarado, o cerrando demasiado pronto, no se envía', async () => {
    const { organization, director, exempt } = await entity();
    const saved = await goalOf(organization.id, colonias(exempt, { exemptPurpose: null, closesOn: madridIsoDate(new Date(Date.now() + 5 * 86_400_000)) }), director);
    const { goalCents, ...draft } = saved;
    const error = await studioError(publishStudioInitiative(db, director, organization.id, await withAcceptedTerms(db, organization.id, { draft, expectedGoalCents: goalCents, exemptCommitment: true })));
    expect(error.reason).toBe('BLOCKED');
    expect(error.detail).toEqual(expect.arrayContaining(['EXEMPT_PURPOSE_MISSING', 'EXEMPT_PAYEE_MISSING', 'CLOSING_TOO_SOON_FOR_REVIEW']));
  });

  it('una campaña por tramos se publica al momento, sin revisión ni destino', async () => {
    const { organization, director } = await entity();
    const { outcome } = await submit(organization.id, director, colonias('Obras propias', { title: 'Pintar el gimnasio', description: 'Pintura del gimnasio' }));
    expect(outcome.published).toBe(true);
    const initiative = await db.initiative.findUniqueOrThrow({ where: { id: outcome.initiativeId } });
    expect(initiative).toMatchObject({ status: 'FUNDRAISING', exemptPurposeType: null, exemptPayeeName: null, exemptApprovedAt: null });
    expect(await db.exemptCampaignReview.count({ where: { initiativeId: outcome.initiativeId } })).toBe(0);
  });

  it('en revisión no se edita, no se descarta ni se vuelve a enviar; retirada, se edita otra vez', async () => {
    const { organization, director, exempt } = await entity();
    const { outcome, draft, goalCents } = await submit(organization.id, director, colonias(exempt));
    expect((await studioError(saveStudioDraft(db, director, organization.id, { ...draft, description: 'Ahora son toldos para el patio' }))).reason).toBe('IN_REVIEW');
    expect((await studioError(publishStudioInitiative(db, director, organization.id, await withAcceptedTerms(db, organization.id, { draft, expectedGoalCents: goalCents, exemptCommitment: true })))).reason).toBe('IN_REVIEW');
    await expect(discardStudioDraft(db, director, organization.id, outcome.initiativeId)).rejects.toBeInstanceOf(StudioError);
    expect((await db.initiative.findUniqueOrThrow({ where: { id: outcome.initiativeId } })).description).toBe('Tres días de colonias en la sierra con todo el curso');

    await withdrawExemptReview(db, director, organization.id, outcome.initiativeId);
    expect((await db.exemptCampaignReview.findFirstOrThrow({ where: { initiativeId: outcome.initiativeId } })).status).toBe('WITHDRAWN');
    await expect(withdrawExemptReview(db, director, organization.id, outcome.initiativeId)).rejects.toBeInstanceOf(ExemptReviewError);
    const saved = await saveStudioDraft(db, director, organization.id, { ...draft, description: 'Cuatro días de colonias en la sierra' });
    expect(saved.status).toBe('BUDGETING');
  });

  it('otra entidad no puede retirar una revisión ajena', async () => {
    const { organization, director, exempt } = await entity();
    const other = await entity();
    const { outcome } = await submit(organization.id, director, colonias(exempt));
    await expect(withdrawExemptReview(db, other.director, other.organization.id, outcome.initiativeId)).rejects.toBeInstanceOf(ResourceNotFoundError);
    expect((await pendingReview(outcome.initiativeId)).status).toBe('PENDING');
  });
});

describe('QA-FIN14 · la decisión del Super-Admin', () => {
  it('aprobar la publica en el acto, con el sello, sus cupos reservados y el aviso; una segunda decisión ya no vale', async () => {
    const { organization, director, exempt } = await entity();
    const { outcome } = await submit(organization.id, director, colonias(exempt));
    const review = await pendingReview(outcome.initiativeId);
    const { actor } = await verifiedSuperadmin(db);

    const result = await decideExemptReview(db, actor, review.id, { decision: 'APPROVE', note: 'Todo en orden, ¡buen viaje!' });
    expect(result).toEqual({ decision: 'APPROVED', outcome: { published: true, failure: null } });
    const initiative = await db.initiative.findUniqueOrThrow({ where: { id: outcome.initiativeId } });
    expect(initiative.status).toBe('FUNDRAISING');
    expect(initiative.exemptApprovedAt).not.toBeNull();
    expect(initiative.exemptReviewDeadlineAt).toBeNull();
    expect(initiative.quotaReservedAt).not.toBeNull();
    expect(await db.exemptCampaignReview.findUniqueOrThrow({ where: { id: review.id } })).toMatchObject({ status: 'APPROVED', decidedById: actor.userId, decisionNote: 'Todo en orden, ¡buen viaje!' });
    expect((await getPublicInitiativeCard(db, outcome.initiativeId)).exemptApprovedAt).not.toBeNull();
    const notice = await db.outboxMessage.findFirstOrThrow({ where: { organizationId: organization.id, templateKey: 'exemptReview.approved' } });
    expect(notice.payloadJson).toMatchObject({ published: true, automatic: false });

    await expect(decideExemptReview(db, actor, review.id, { decision: 'APPROVE' })).rejects.toMatchObject({ reason: 'NOT_PENDING' });
  });

  it('sin el segundo factor reciente no se decide nada', async () => {
    const { organization, director, exempt } = await entity();
    const { outcome } = await submit(organization.id, director, colonias(exempt));
    const review = await pendingReview(outcome.initiativeId);
    const { actor } = await verifiedSuperadmin(db, new Date(Date.now() - 30 * 60_000));
    await expect(decideExemptReview(db, actor, review.id, { decision: 'APPROVE' })).rejects.toBeInstanceOf(SuperadminRequiredError);
    expect((await db.exemptCampaignReview.findUniqueOrThrow({ where: { id: review.id } })).status).toBe('PENDING');
  });

  it('dos decisiones a la vez: solo una gana', async () => {
    const { organization, director, exempt } = await entity();
    const { outcome } = await submit(organization.id, director, colonias(exempt));
    const review = await pendingReview(outcome.initiativeId);
    const { actor } = await verifiedSuperadmin(db);
    const results = await Promise.allSettled([
      decideExemptReview(db, actor, review.id, { decision: 'APPROVE' }),
      decideExemptReview(db, actor, review.id, { decision: 'REJECT', reason: 'UNCLEAR_PURPOSE', note: 'Falta el albergue y la fecha.' })
    ]);
    expect(results.filter((settled) => settled.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((settled) => settled.status === 'rejected');
    expect(rejected?.status === 'rejected' ? rejected.reason : null).toBeInstanceOf(ExemptReviewDecisionError);
  });

  it('rechazar exige motivo y texto, avisa con ellos y la campaña vuelve al Estudio; al volver a publicarla, otra revisión', async () => {
    const { organization, director, exempt } = await entity();
    const { outcome, draft } = await submit(organization.id, director, colonias(exempt));
    const review = await pendingReview(outcome.initiativeId);
    const { actor } = await verifiedSuperadmin(db);
    await expect(decideExemptReview(db, actor, review.id, { decision: 'REJECT', reason: 'NOT_IN_CATEGORY', note: 'Corto' })).rejects.toMatchObject({ reason: 'INVALID' });

    const result = await decideExemptReview(db, actor, review.id, { decision: 'REJECT', reason: 'AMOUNT_MISMATCH', note: 'El importe es muy alto para tres días: revisad el presupuesto.' });
    expect(result).toEqual({ decision: 'REJECTED', reason: 'AMOUNT_MISMATCH' });
    expect(await db.initiative.findUniqueOrThrow({ where: { id: outcome.initiativeId } })).toMatchObject({ status: 'BUDGETING', exemptReviewDeadlineAt: null, quotaReservedAt: null });
    const notice = await db.outboxMessage.findFirstOrThrow({ where: { organizationId: organization.id, templateKey: 'exemptReview.rejected' } });
    expect(notice.payloadJson).toMatchObject({ reason: 'AMOUNT_MISMATCH', note: 'El importe es muy alto para tres días: revisad el presupuesto.' });

    const again = await submit(organization.id, director, { ...draft, costMatCents: 60_000 });
    expect(again.outcome.published).toBe(false);
    expect(await db.exemptCampaignReview.count({ where: { initiativeId: outcome.initiativeId } })).toBe(2);
    expect((await loadExemptReviewTray(db)).find((item) => item.initiativeId === outcome.initiativeId)?.previousRejections).toBe(1);
  });
});

describe('QA-FIN14 · sin respuesta en 5 días', () => {
  it('se publica sola, sin sello, y avisa; antes de su plazo no', async () => {
    const { organization, director, exempt } = await entity();
    const { outcome } = await submit(organization.id, director, colonias(exempt));
    const review = await pendingReview(outcome.initiativeId);

    await publishDueExemptReviews(db, new Date(review.deadlineAt.getTime() - 60_000), 50);
    expect((await db.initiative.findUniqueOrThrow({ where: { id: outcome.initiativeId } })).status).toBe('BUDGETING');

    const later = new Date(review.deadlineAt.getTime() + 60_000);
    const result = await publishDueExemptReviews(db, later, 50);
    expect(result.failure).toBeNull();
    expect(result.autoApproved).toBeGreaterThanOrEqual(1);
    const initiative = await db.initiative.findUniqueOrThrow({ where: { id: outcome.initiativeId } });
    expect(initiative).toMatchObject({ status: 'FUNDRAISING', exemptApprovedAt: null, exemptReviewDeadlineAt: null });
    expect(await db.exemptCampaignReview.findUniqueOrThrow({ where: { id: review.id } })).toMatchObject({ status: 'AUTO_APPROVED', decidedById: null });
    const notice = await db.outboxMessage.findFirstOrThrow({ where: { organizationId: organization.id, templateKey: 'exemptReview.approved' } });
    expect(notice.payloadJson).toMatchObject({ published: true, automatic: true });

    // Idempotente: otra pasada no la vuelve a publicar.
    await publishDueExemptReviews(db, later, 50);
    expect(await db.auditLog.count({ where: { action: 'exempt_review.published', targetId: String(outcome.initiativeId) } })).toBe(1);
  });
});

describe('QA-FIN14 · aprobada pero sin publicar, y vuelta a publicar sin otra revisión', () => {
  it('si al aprobarla la categoría ya no es al 0 %, queda aprobada y sin publicar; vuelta al 0 % y con el mismo texto, se publica al momento con el sello', async () => {
    const { organization, director, exempt } = await entity();
    const { outcome, draft, goalCents } = await submit(organization.id, director, colonias(exempt));
    const review = await pendingReview(outcome.initiativeId);
    await db.organizationCategory.updateMany({ where: { organizationId: organization.id, name: exempt }, data: { rule: 'BRACKETS' } });
    const { actor } = await verifiedSuperadmin(db);

    const result = await decideExemptReview(db, actor, review.id, { decision: 'APPROVE' });
    expect(result).toEqual({ decision: 'APPROVED', outcome: { published: false, failure: 'FIGURES_CHANGED' } });
    expect(await db.initiative.findUniqueOrThrow({ where: { id: outcome.initiativeId } })).toMatchObject({ status: 'BUDGETING', exemptReviewDeadlineAt: null });
    expect(await db.exemptCampaignReview.findUniqueOrThrow({ where: { id: review.id } })).toMatchObject({ status: 'APPROVED', publishedAt: null, publishFailure: 'FIGURES_CHANGED' });
    const notice = await db.outboxMessage.findFirstOrThrow({ where: { organizationId: organization.id, templateKey: 'exemptReview.approved' } });
    expect(notice.payloadJson).toMatchObject({ published: false, failure: 'FIGURES_CHANGED' });

    await db.organizationCategory.updateMany({ where: { organizationId: organization.id, name: exempt }, data: { rule: 'EXEMPT' } });
    const again = await publishStudioInitiative(db, director, organization.id, await withAcceptedTerms(db, organization.id, { draft, expectedGoalCents: goalCents }));
    expect(again.published).toBe(true);
    expect(await db.exemptCampaignReview.count({ where: { initiativeId: outcome.initiativeId } })).toBe(1);
    expect(await db.exemptCampaignReview.findUniqueOrThrow({ where: { id: review.id } })).toMatchObject({ publishFailure: null });
    expect((await db.initiative.findUniqueOrThrow({ where: { id: outcome.initiativeId } })).exemptApprovedAt).not.toBeNull();
  });

  it('con el texto cambiado tras la aprobación, la aprobación ya no vale y vuelve a revisión', async () => {
    const { organization, director, exempt } = await entity();
    const { outcome, draft } = await submit(organization.id, director, colonias(exempt));
    const review = await pendingReview(outcome.initiativeId);
    await db.organizationCategory.updateMany({ where: { organizationId: organization.id, name: exempt }, data: { rule: 'BRACKETS' } });
    const { actor } = await verifiedSuperadmin(db);
    await decideExemptReview(db, actor, review.id, { decision: 'APPROVE' });
    await db.organizationCategory.updateMany({ where: { organizationId: organization.id, name: exempt }, data: { rule: 'EXEMPT' } });

    const changed = await submit(organization.id, director, { ...draft, description: 'Tres días de colonias en la playa con todo el curso' });
    expect(changed.outcome.published).toBe(false);
    expect(await db.exemptCampaignReview.count({ where: { initiativeId: outcome.initiativeId, status: 'PENDING' } })).toBe(1);
  });
});

describe('QA-FIN14 · texto cambiado con la campaña recaudando', () => {
  it('no se para, queda en la auditoría y la consola enseña el antes y el después', async () => {
    const { organization, director, exempt } = await entity();
    const { outcome, draft } = await submit(organization.id, director, colonias(exempt));
    const { actor } = await verifiedSuperadmin(db);
    await decideExemptReview(db, actor, (await pendingReview(outcome.initiativeId)).id, { decision: 'APPROVE' });

    const saved = await saveStudioDraft(db, director, organization.id, { ...draft, description: 'Tres días de colonias en la sierra, con excursión al lago' });
    expect(saved.status).toBe('FUNDRAISING');
    expect(await db.auditLog.count({ where: { action: 'exempt_review.text_changed', targetId: String(outcome.initiativeId) } })).toBe(1);
    const row = (await loadExemptCampaigns(db)).find((campaign) => campaign.initiativeId === outcome.initiativeId);
    expect(row).toMatchObject({ review: 'APPROVED', textChange: { before: 'Tres días de colonias en la sierra con todo el curso', after: 'Tres días de colonias en la sierra, con excursión al lago' } });
  });
});

describe('QA-FIN14 · correcciones de la auditoría antifraude', () => {
  it('H1 · aprobada (o publicada sola), sigue sin poder editarse hasta que se publica, y se publica con lo revisado', async () => {
    const { organization, director, exempt } = await entity();
    const { outcome, draft } = await submit(organization.id, director, colonias(exempt));
    const review = await pendingReview(outcome.initiativeId);
    // Lo que deja la decisión antes de publicar (la publicación va en su propia transacción).
    const decidedAt = new Date(Date.now() - 20 * 60_000);
    await db.exemptCampaignReview.update({ where: { id: review.id }, data: { status: 'AUTO_APPROVED', decidedAt } });
    expect((await studioError(saveStudioDraft(db, director, organization.id, { ...draft, category: 'Obras propias', description: 'Ahora son toldos para el patio' }))).reason).toBe('IN_REVIEW');

    await publishDueExemptReviews(db, new Date(), 50);
    const initiative = await db.initiative.findUniqueOrThrow({ where: { id: outcome.initiativeId } });
    expect(initiative).toMatchObject({ status: 'FUNDRAISING', category: exempt, description: 'Tres días de colonias en la sierra con todo el curso', exemptReviewDeadlineAt: null });
  });

  it('H2 · una aprobación sin publicar no sirve para publicar otro texto', async () => {
    const { organization, director, exempt } = await entity();
    const { outcome, draft, goalCents } = await submit(organization.id, director, colonias(exempt));
    const review = await pendingReview(outcome.initiativeId);
    await db.organizationCategory.updateMany({ where: { organizationId: organization.id, name: exempt }, data: { rule: 'BRACKETS' } });
    const { actor } = await verifiedSuperadmin(db);
    await decideExemptReview(db, actor, review.id, { decision: 'APPROVE' });
    await db.organizationCategory.updateMany({ where: { organizationId: organization.id, name: exempt }, data: { rule: 'EXEMPT' } });

    const other = { ...draft, title: 'Colonias de quinto y sexto' };
    const error = await studioError(publishStudioInitiative(db, director, organization.id, await withAcceptedTerms(db, organization.id, { draft: other, expectedGoalCents: goalCents })));
    expect(error.detail).toEqual(['EXEMPT_COMMITMENT_MISSING']);
    expect((await db.initiative.findUniqueOrThrow({ where: { id: outcome.initiativeId } })).status).toBe('BUDGETING');
    expect(await db.exemptCampaignReview.findUniqueOrThrow({ where: { id: review.id } })).toMatchObject({ publishedAt: null });
  });

  it('H3 · pasado su plazo el Super-Admin ya no decide: se publica sola', async () => {
    const { organization, director, exempt } = await entity();
    const { outcome } = await submit(organization.id, director, colonias(exempt));
    const review = await pendingReview(outcome.initiativeId);
    const after = new Date(review.deadlineAt.getTime() + 60_000);
    const { actor } = await verifiedSuperadmin(db, after);
    await expect(decideExemptReview(db, actor, review.id, { decision: 'REJECT', reason: 'OTHER', note: 'Fuera de plazo, no debería valer.' }, after)).rejects.toMatchObject({ reason: 'EXPIRED' });
    expect((await pendingReview(outcome.initiativeId)).status).toBe('PENDING');
  });

  it('H4 · si otra persona firmante guarda entre medias, no se envía lo que no aceptó quien firma', async () => {
    const { organization, director, exempt } = await entity();
    const saved = await goalOf(organization.id, colonias(exempt), director);
    const { goalCents, ...draft } = saved;
    await saveStudioDraft(db, director, organization.id, { ...draft, description: 'Cuatro días de colonias en la sierra' });
    await expect(submitExemptReview(db, director as Extract<typeof director, { kind: 'user' }>, organization.id, saved.initiativeId, new Date(), { fingerprint: draftFingerprint(draft), goalCents, terms: (await withAcceptedTerms(db, organization.id, { draft })).expectedTerms })).rejects.toMatchObject({ reason: 'CHANGED' });
    expect(await db.exemptCampaignReview.count({ where: { initiativeId: saved.initiativeId } })).toBe(0);
    expect((await db.initiative.findUniqueOrThrow({ where: { id: saved.initiativeId } })).exemptReviewDeadlineAt).toBeNull();
  });

  it('H6 · con la campaña suspendida el sello no se enseña', async () => {
    const { organization, director, exempt } = await entity();
    const { outcome } = await submit(organization.id, director, colonias(exempt));
    const { actor, admin } = await verifiedSuperadmin(db);
    await decideExemptReview(db, actor, (await pendingReview(outcome.initiativeId)).id, { decision: 'APPROVE' });
    expect((await getPublicInitiativeCard(db, outcome.initiativeId)).exemptApprovedAt).not.toBeNull();
    await db.organizationSuspension.create({ data: { organizationId: organization.id, initiativeId: outcome.initiativeId, reason: 'SERIOUS_BREACH', facts: 'Incumplimiento grave de las condiciones.', hidesPublic: false, createdById: admin.id } });
    expect((await getPublicInitiativeCard(db, outcome.initiativeId)).exemptApprovedAt).toBeNull();
  });

  it('H9 · un justificante que la purga ya borró no se envía ni adelanta la revisión', async () => {
    const { organization, director, exempt } = await entity();
    const saved = await goalOf(organization.id, colonias(exempt), director);
    const file = await db.fileAsset.create({ data: { bucket: 'private', objectKey: uniqueId('evidence'), visibility: 'PRIVATE', purpose: 'EXEMPT_EVIDENCE', mimeType: 'application/pdf', sizeBytes: 10, sha256: 'x'.repeat(64), organizationId: organization.id, deletedAt: new Date() } });
    await db.initiative.update({ where: { id: saved.initiativeId }, data: { exemptEvidenceFileId: file.id } });
    const { goalCents, ...draft } = saved;
    await publishStudioInitiative(db, director, organization.id, await withAcceptedTerms(db, organization.id, { draft, expectedGoalCents: goalCents, exemptCommitment: true }));
    expect((await pendingReview(saved.initiativeId)).evidenceFileId).toBeNull();
    expect((await db.initiative.findUniqueOrThrow({ where: { id: saved.initiativeId } })).exemptEvidenceFileId).toBeNull();
  });

  it('H8 · el justificante se guarda como expediente solo cuando la campaña se publica', async () => {
    const { organization, director, exempt } = await entity();
    const saved = await goalOf(organization.id, colonias(exempt), director);
    const shortTerm = new Date(Date.now() + 30 * 86_400_000);
    const file = await db.fileAsset.create({ data: { bucket: 'private', objectKey: uniqueId('evidence'), visibility: 'PRIVATE', purpose: 'EXEMPT_EVIDENCE', mimeType: 'application/pdf', sizeBytes: 10, sha256: 'y'.repeat(64), organizationId: organization.id, retainUntil: shortTerm } });
    await db.initiative.update({ where: { id: saved.initiativeId }, data: { exemptEvidenceFileId: file.id } });
    const { goalCents, ...draft } = saved;
    await publishStudioInitiative(db, director, organization.id, await withAcceptedTerms(db, organization.id, { draft, expectedGoalCents: goalCents, exemptCommitment: true }));
    // Enviada, solo se alarga hasta 30 días después del plazo de la revisión: todavía no es el expediente de una campaña publicada.
    const pending = await pendingReview(saved.initiativeId);
    expect((await db.fileAsset.findUniqueOrThrow({ where: { id: file.id } })).retainUntil?.getTime()).toBe(Math.max(shortTerm.getTime(), pending.deadlineAt.getTime() + 30 * 86_400_000));
    const { actor } = await verifiedSuperadmin(db);
    const result = await decideExemptReview(db, actor, (await pendingReview(saved.initiativeId)).id, { decision: 'APPROVE' });
    expect(result).toMatchObject({ outcome: { published: true } });
    expect((await db.fileAsset.findUniqueOrThrow({ where: { id: file.id } })).retainUntil!.getTime()).toBeGreaterThan(Date.now() + 365 * 86_400_000);
  });

  it('una publicación de una revisión ya publicada no hace nada', async () => {
    const { organization, director, exempt } = await entity();
    const { outcome } = await submit(organization.id, director, colonias(exempt));
    const review = await pendingReview(outcome.initiativeId);
    const { actor } = await verifiedSuperadmin(db);
    await decideExemptReview(db, actor, review.id, { decision: 'APPROVE' });
    expect(await publishReviewedCampaign(db, review.id, new Date(), null)).toEqual({ published: false, failure: null });
  });

  it('segunda vuelta · el justificante enviado no se borra a mitad de la revisión, ni mientras una aprobación sin publicar puede reutilizarse', async () => {
    const { organization, director, exempt } = await entity();
    const saved = await goalOf(organization.id, colonias(exempt), director);
    // Subido hace 27 días: sin enviar, le quedarían 3.
    const soon = new Date(Date.now() + 3 * 86_400_000);
    const file = await db.fileAsset.create({ data: { bucket: 'private', objectKey: uniqueId('evidence'), visibility: 'PRIVATE', purpose: 'EXEMPT_EVIDENCE', mimeType: 'application/pdf', sizeBytes: 10, sha256: 'z'.repeat(64), organizationId: organization.id, retainUntil: soon } });
    await db.initiative.update({ where: { id: saved.initiativeId }, data: { exemptEvidenceFileId: file.id } });
    const { goalCents, ...draft } = saved;
    await publishStudioInitiative(db, director, organization.id, await withAcceptedTerms(db, organization.id, { draft, expectedGoalCents: goalCents, exemptCommitment: true }));
    const review = await pendingReview(saved.initiativeId);
    const afterReview = (await db.fileAsset.findUniqueOrThrow({ where: { id: file.id } })).retainUntil!;
    expect(afterReview.getTime()).toBe(review.deadlineAt.getTime() + 30 * 86_400_000);

    // Aprobada sin poder publicarse: otros 30 días desde entonces, nunca menos de lo que ya tenía.
    await db.organizationCategory.updateMany({ where: { organizationId: organization.id, name: exempt }, data: { rule: 'BRACKETS' } });
    const later = new Date(Date.now() + 2 * 86_400_000);
    const { actor } = await verifiedSuperadmin(db, later);
    await decideExemptReview(db, actor, review.id, { decision: 'APPROVE' }, later);
    const afterFailure = (await db.fileAsset.findUniqueOrThrow({ where: { id: file.id } })).retainUntil!;
    expect(afterFailure.getTime()).toBeGreaterThanOrEqual(Math.max(afterReview.getTime(), later.getTime() + 30 * 86_400_000));
  });

  it('segunda vuelta · el cartel tampoco lleva el sello con la campaña suspendida', async () => {
    const { organization, director, exempt } = await entity();
    const { outcome } = await submit(organization.id, director, colonias(exempt));
    const { actor, admin } = await verifiedSuperadmin(db);
    await decideExemptReview(db, actor, (await pendingReview(outcome.initiativeId)).id, { decision: 'APPROVE' });
    expect((await getPosterData(db, director, organization.id, outcome.initiativeId)).initiative.socialReviewed).toBe(true);
    await db.organizationSuspension.create({ data: { organizationId: organization.id, reason: 'SERIOUS_BREACH', facts: 'Incumplimiento grave de las condiciones.', hidesPublic: false, createdById: admin.id } });
    expect((await getPosterData(db, director, organization.id, outcome.initiativeId)).initiative.socialReviewed).toBe(false);
  });
});
