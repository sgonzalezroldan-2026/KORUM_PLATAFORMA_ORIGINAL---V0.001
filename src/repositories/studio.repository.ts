import { academicYearFor } from '@/core/finance/academic-year';
import { inTransaction } from '@/lib/db';
import { liveExemptionLots, syncExemptionLots } from '@/core/finance/exemption-lots';
import { lastValidDayOf } from '@/core/finance/exemption-rules';
import { renewOrganizationQuotas } from '@/core/finance/quota-renewal';
import { bracketConfigFor } from '@/core/finance/tco.service';
import { effectiveGatewayRates, ORGANIZATION_GATEWAY_SELECT } from '@/core/finance/gateway-rates';
import { TICKETING_CATEGORY, type StudioVertical } from '@/core/studio/studio-draft';
import { isForProfitSchool } from '@/core/onboarding/for-profit-school';
import { effectiveGoalCapCents } from '@/core/studio/goal-cap';
import type { StudioCategory, StudioContext } from '@/core/studio/studio-board';
import type { TariffRates } from '@/core/studio/tariff-terms';
import { hasOverdueDebt } from '@/services/debts/entity-debts';
import { suspendedInitiativeIds } from './entity-standing';
import { loadExemptSlots } from './exempt-slots.repository';
import type { Db } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { requireOwnedResource } from './ownership';
import { authorizeTenant, ResourceNotFoundError, type SessionActor } from './tenant-guard';

/**
 * Lecturas del Estudio de edición (Sprint 4.3). Cada función autoriza primero (`DIRECTOR` o `COSIGNER` de **esa** entidad, `AuditLog` si se deniega)
 * y elige los campos uno a uno: ni el PIN de portería ni los datos de las personas llegan a la pantalla. Las reglas (tramos, pasarela, mantenimiento) y
 * los cupos salen siempre de la base de datos: el navegador nunca aporta una cifra con la que se calcule.
 */

const STAFF = ['DIRECTOR', 'COSIGNER'] as const;

/** Tope de borradores abiertos por entidad: cada iniciativa es permanente (sus enlaces y su hucha no se borran), así que no se admiten sin límite. */
export const MAX_OPEN_DRAFTS = 20;

/** Lo que el Estudio muestra y edita de una iniciativa. `gatePinHash` y el resto de campos internos quedan fuera. */
const STUDIO_INITIATIVE_VIEW = {
  id: true,
  walletEscrowId: true,
  format: true,
  status: true,
  title: true,
  category: true,
  stage: true,
  closesAt: true,
  description: true,
  academicYear: true,
  goalCents: true,
  raisedCents: true,
  costMatCents: true,
  costInstCents: true,
  contingencyBps: true,
  showPublicBreakdown: true,
  plaqueEnabled: true,
  rewardEnabled: true,
  rewardText: true,
  targetFamiliesPerCourse: true,
  defaultExemptAppliedCents: true,
  medalExemptAppliedCents: true,
  referralExemptAppliedCents: true,
  bracketRateAppliedBps: true,
  bracketFeeCents: true,
  maintFeeCents: true,
  gatewayFeeCents: true,
  gatewayVatOnTop: true,
  absorbsGatewayCostByKorum: true,
  ticketSubtype: true,
  ticketPriceCents: true,
  ticketMax: true,
  ticketsSold: true,
  ticketFeeMode: true,
  // Gastos de gestión digital con los que se publicó una taquilla o venta de vales (Sprint 5.18): la pizarra de una ya publicada enseña los suyos, no los de hoy.
  digitalFeeFixedCents: true,
  digitalFeeBps: true,
  updatedAt: true,
  ticketVenue: true,
  voucherValidUntil: true,
  voucherNoProductEnabled: true,
  voucherTargetCount: true,
  coverFileId: true,
  sourceIdeaId: true,
  // Campaña al 0 % (Sprint 5.18a3): el destino declarado, el justificante, la revisión en curso y la última revisión (para enseñar su resultado y su motivo).
  exemptPurposeType: true,
  exemptPayeeName: true,
  exemptActivityOn: true,
  exemptEvidenceFileId: true,
  exemptReviewDeadlineAt: true,
  exemptApprovedAt: true,
  exemptReviews: {
    orderBy: { id: 'desc' },
    take: 1,
    select: { id: true, status: true, submittedAt: true, deadlineAt: true, decidedAt: true, rejectReason: true, decisionNote: true, publishedAt: true, publishFailure: true, fingerprint: true }
  },
  // Condiciones económicas con las que se publicó (Sprint 5.18): el Estudio de una campaña publicada dice desde cuándo las conserva.
  tariffAcceptances: { where: { publishedAt: { not: null } }, take: 1, select: { acceptedAt: true } },
  // Votación de redimensionamiento (Sprint 4.4b): si se cerró con un proyecto, el Estudio enseña la campaña en solo lectura con su meta fija (Sprint 5.6).
  resizePoll: { select: { status: true, originalGoalCents: true, newGoalCents: true } }
} as const;

export type StudioInitiative = NonNullable<Awaited<ReturnType<typeof findStudioInitiative>>>;

async function findStudioInitiative(db: Db, organizationId: string, initiativeId: number) {
  return db.initiative.findFirst({ where: { id: initiativeId, organizationId }, select: STUDIO_INITIATIVE_VIEW });
}

/** Una categoría propia con el mismo nombre que una global manda sobre ella, como en el prototipo (`getEffectiveCategoriesForSchool`); la de taquilla siempre existe. */
function effectiveCategories(globalCategories: readonly StudioCategory[], customCategories: readonly StudioCategory[]): StudioCategory[] {
  const byName = new Map<string, StudioCategory>();
  for (const category of [...globalCategories, ...customCategories]) byName.set(category.name, { name: category.name, icon: category.icon, rule: category.rule });
  const categories = [...byName.values()];
  if (!byName.has(TICKETING_CATEGORY)) categories.push({ name: TICKETING_CATEGORY, icon: '🎟️', rule: 'EXEMPT' });
  return categories;
}

/**
 * Reglas y cupos con los que se calcula la pizarra. Lo usan el panel (para pintarla) y el servicio (para guardar y publicar), por eso recibe un `Db` ya
 * autorizado: quien llama es responsable de haber pasado la guardia de esa entidad.
 */
export async function loadStudioContext(db: Db, organizationId: string, now: Date = new Date()): Promise<StudioContext & { organizationName: string; contentLocale: 'es' | 'ca' | 'en'; slug: string }> {
  const [organization, global, globalCategories, customCategories] = await Promise.all([
    db.organization.findUnique({
      where: { id: organizationId },
      select: {
        name: true,
        slug: true,
        vertical: true,
        contentLocale: true,
        kybStatus: true,
        challengesEnabled: true,
        customRules: true,
        t1Bps: true,
        t2Bps: true,
        t3Bps: true,
        exemptRemainingCents: true,
        medalGrantAvailableCents: true,
        referralExemptRemainingCents: true,
        exemptCapPerCampaignCents: true,
        exemptCapPerCampaignBps: true,
        quotaPeriod: true,
        medalRank: true,
        maintActive: true,
        maintPerInitCents: true,
        maintAnnualCapCents: true,
        maintPaidCents: true,
        ticketFeeFixedCents: true,
        ticketFeeBps: true,
        voucherFeeFixedCents: true,
        voucherFeeBps: true,
        legalForm: true,
        donationPresetsCents: true,
        defaultDonationIdx: true,
        tariffsChangedAt: true,
        maxGoalCents: true,
        ...ORGANIZATION_GATEWAY_SELECT
      }
    }),
    db.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' } }),
    db.globalCategory.findMany({ select: { name: true, icon: true, rule: true }, orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] }),
    db.organizationCategory.findMany({ where: { organizationId }, select: { name: true, icon: true, rule: true }, orderBy: { id: 'asc' } })
  ]);
  if (!organization) throw new ResourceNotFoundError('Entidad');

  const categories = effectiveCategories(globalCategories, customCategories);

  return {
    organizationName: organization.name,
    slug: organization.slug,
    contentLocale: organization.contentLocale,
    vertical: organization.vertical as StudioVertical,
    challengesEnabled: organization.challengesEnabled,
    bracket: bracketConfigFor(global, organization),
    // El coste de PAYCOMET de la entidad, si tiene uno propio (Sprint 5.20a2, decisión 172).
    gateway: effectiveGatewayRates(global, organization),
    donationTicketCents: organization.donationPresetsCents[organization.defaultDonationIdx] ?? 2500,
    exemptRemainingCents: organization.exemptRemainingCents,
    medalGrantAvailableCents: organization.medalGrantAvailableCents,
    referralExemptAvailableCents: organization.referralExemptRemainingCents,
    exemptionLots: (await liveExemptionLots(db, organizationId, organization.quotaPeriod, now)).map((lot) => ({ kind: lot.kind, remainingCents: lot.remainingCents, lastDay: lastValidDayOf(lot.expiresAt) })),
    exemptCap: { maxCents: organization.exemptCapPerCampaignCents, maxBps: organization.exemptCapPerCampaignBps },
    medalRank: organization.medalRank,
    maint: { active: organization.maintActive, perInitCents: organization.maintPerInitCents, annualCapCents: organization.maintAnnualCapCents, paidCents: organization.maintPaidCents },
    ticketFee: { fixedCents: organization.ticketFeeFixedCents, pctBps: organization.ticketFeeBps },
    voucherFee: { fixedCents: organization.voucherFeeFixedCents, pctBps: organization.voucherFeeBps },
    forProfitSchool: isForProfitSchool(organization.legalForm),
    maxCampaignDays: global.maxCampaignDays,
    categories,
    kybVerified: organization.kybStatus === 'VERIFIED',
    tariffsChangedAt: organization.tariffsChangedAt?.toISOString() ?? null,
    // Meta máxima (Sprint 5.18b, decisión 146): la de la entidad o, sin ella, la global.
    goalCapCents: effectiveGoalCapCents(organization.maxGoalCents, global.maxGoalCents),
    // Plazas de campañas al 0 % del curso (Sprint 5.20a2, decisiones 166 y 169 a 171).
    exemptSlots: await loadExemptSlots(db, organizationId, now),
    entityLeaving: (await db.organizationExit.count({ where: { organizationId, status: { in: ['NOTICE', 'WINDING_DOWN', 'DOWNLOAD_WINDOW'] } } })) > 0,
    // Una deuda con KORUM vencida y sin desbloquear (Sprint 5.20c, decisión 192): el Estudio lo dice antes de publicar o de enviar a revisión.
    entityDebtOverdue: await hasOverdueDebt(db, organizationId, now)
  };
}

/**
 * Solo las tarifas de la entidad (Sprint 5.18): las mismas fuentes que `loadStudioContext` (tramos y pasarela globales, el resto de la copia de la entidad), sin los
 * cupos. La publicación las vuelve a leer con la fila de la entidad ya bloqueada para no publicar con unas tarifas que el Super-Admin acaba de cambiar.
 */
export async function loadTariffRates(db: Db, organizationId: string): Promise<TariffRates> {
  const [organization, global] = await Promise.all([
    db.organization.findUniqueOrThrow({
      where: { id: organizationId },
      select: { customRules: true, t1Bps: true, t2Bps: true, t3Bps: true, maintActive: true, maintPerInitCents: true, maintAnnualCapCents: true, ticketFeeFixedCents: true, ticketFeeBps: true, voucherFeeFixedCents: true, voucherFeeBps: true, exemptCapPerCampaignCents: true, exemptCapPerCampaignBps: true, ...ORGANIZATION_GATEWAY_SELECT }
    }),
    db.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' }, select: { bracketMode: true, t1MaxCents: true, t2MaxCents: true, t1Bps: true, t2Bps: true, t3Bps: true, gatewayPctBps: true, gatewayFixedCents: true } })
  ]);
  const [globalCategories, customCategories] = await Promise.all([
    db.globalCategory.findMany({ select: { name: true, icon: true, rule: true }, orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] }),
    db.organizationCategory.findMany({ where: { organizationId }, select: { name: true, icon: true, rule: true }, orderBy: { id: 'asc' } })
  ]);
  return {
    bracket: bracketConfigFor(global, organization),
    gateway: effectiveGatewayRates(global, organization),
    maint: { active: organization.maintActive, perInitCents: organization.maintPerInitCents, annualCapCents: organization.maintAnnualCapCents },
    ticketFee: { fixedCents: organization.ticketFeeFixedCents, pctBps: organization.ticketFeeBps },
    voucherFee: { fixedCents: organization.voucherFeeFixedCents, pctBps: organization.voucherFeeBps },
    exemptCap: { maxCents: organization.exemptCapPerCampaignCents, maxBps: organization.exemptCapPerCampaignBps },
    categories: effectiveCategories(globalCategories, customCategories)
  };
}

/**
 * Meta máxima que aplica hoy a la entidad (Sprint 5.18b, decisiones 77 y 146). La publicación la vuelve a leer con la fila de la entidad ya bloqueada: si el
 * Super-Admin la bajó mientras se preparaba la campaña, no se publica por encima de ella. `null`: sin límite.
 */
export async function loadGoalCapCents(db: Db, organizationId: string): Promise<number | null> {
  const [organization, global] = await Promise.all([
    db.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { maxGoalCents: true } }),
    db.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' }, select: { maxGoalCents: true } })
  ]);
  return effectiveGoalCapCents(organization.maxGoalCents, global.maxGoalCents);
}

/**
 * Cupos al día antes de calcular: al cambiar de curso la publicación renueva el exento de la entidad (`reserveInitiativeQuotas`), así que una pizarra
 * calculada con el del curso anterior cobraría comisión sobre un exento que está a punto de renovarse (auditoría financiera del 4.3). La renovación es
 * idempotente y deja su rastro; una entidad sin curso asignado se queda como está. `db` ya debe haber pasado la guardia de esa entidad.
 */
export async function loadFreshStudioContext(db: Db, organizationId: string, now: Date) {
  const organization = await db.organization.findUnique({ where: { id: organizationId }, select: { quotaPeriod: true } });
  if (organization?.quotaPeriod) await renewOrganizationQuotas(db, organizationId, academicYearFor(now), now);
  // Lo que ya caducó no entra en la pizarra (Sprint 5.18a2): se cierra antes de calcular. Solo escribe si hay algo vencido o descuadrado.
  if (organization) await inTransaction(db, (tx) => syncExemptionLots(tx, organizationId, now));
  return loadStudioContext(db, organizationId, now);
}

/** Contexto del Estudio y lista de iniciativas de la entidad (las más recientes primero) para el selector. */
export async function getStudioOverview(db: KorumPrismaClient, actor: SessionActor, organizationId: string) {
  await authorizeTenant(db, actor, organizationId, { roles: STAFF, action: 'studio.overview', targetType: 'Initiative' });
  const [base, lastCampaign] = await Promise.all([
    loadFreshStudioContext(db, organizationId, new Date()),
    // Solo una conseguida sirve de referencia: en marcha el número es parcial y, al devolver, cada devolución lo resta (acabaría en cero).
    db.initiative.findFirst({ where: { organizationId, format: 'BUDGET', status: { in: ['GOAL_REACHED', 'CLOSED'] } }, orderBy: [{ closesAt: 'desc' }, { id: 'desc' }], select: { title: true, totalContributions: true } })
  ]);
  const context = { ...base, lastCampaign: lastCampaign ? { title: lastCampaign.title, contributions: lastCampaign.totalContributions } : null };
  const [initiatives, openDrafts] = await Promise.all([
    db.initiative.findMany({ where: { organizationId }, orderBy: { id: 'desc' }, select: { id: true, walletEscrowId: true, title: true, format: true, ticketSubtype: true, status: true } }),
    db.initiative.count({ where: { organizationId, status: 'BUDGETING' } })
  ]);
  return { context, initiatives, canCreate: openDrafts < MAX_OPEN_DRAFTS };
}

/** Una iniciativa de la entidad para editarla: 404 uniforme si es de otra (y queda registrado el intento). */
export async function getStudioInitiative(db: KorumPrismaClient, actor: SessionActor, organizationId: string, initiativeId: number): Promise<StudioInitiative> {
  await authorizeTenant(db, actor, organizationId, { roles: STAFF, action: 'studio.initiative_get', targetType: 'Initiative', targetId: initiativeId });
  // Un identificador que no cabe en la base de datos responde igual que uno inexistente (y no un error del servidor).
  if (!Number.isSafeInteger(initiativeId) || initiativeId < 1 || initiativeId > 2_147_483_647) throw new ResourceNotFoundError('Iniciativa');
  const owner = await db.initiative.findUnique({ where: { id: initiativeId }, select: { organizationId: true } });
  await requireOwnedResource(db, actor, { organizationId, resourceType: 'Initiative', resourceId: initiativeId, resourceLabel: 'Iniciativa', ownerOrganizationId: owner?.organizationId ?? null });
  const initiative = await findStudioInitiative(db, organizationId, initiativeId);
  if (!initiative) throw new ResourceNotFoundError('Iniciativa');
  return initiative;
}

/** Lo que necesita el cartel: la iniciativa, el nombre y el logotipo de la entidad y su idioma de contenido. */
export async function getPosterData(db: KorumPrismaClient, actor: SessionActor, organizationId: string, initiativeId: number) {
  const initiative = await getStudioInitiative(db, actor, organizationId, initiativeId);
  const organization = await db.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { name: true, slug: true, contentLocale: true, logoFileId: true, brandPrimary: true } });
  // El sello, como en el portal: solo si KORUM la aprobó y ni ella ni su entidad están suspendidas (auditoría antifraude del 5.18a3).
  const sealed = initiative.format === 'BUDGET' && initiative.exemptApprovedAt !== null && !(await suspendedInitiativeIds(db, [initiative.id])).has(initiative.id);
  return {
    initiative: { id: initiative.id, title: initiative.title, status: initiative.status, walletEscrowId: initiative.walletEscrowId, format: initiative.format, ticketSubtype: initiative.ticketSubtype, socialReviewed: sealed },
    organization
  };
}

/**
 * Cierre y validez guardados de una venta de vales ya publicada (Sprint 5.18b, decisión 76): el Estudio la deja guardar su texto aunque su validez pase de los 3 meses,
 * porque la conserva. `null` si no hay campaña, es un borrador o no es una venta de vales. `db` ya debe haber pasado la guardia de esa entidad.
 */
export async function publishedVoucherOf(db: Db, organizationId: string, initiativeId: number | null): Promise<{ closesAt: Date; voucherValidUntil: Date } | null> {
  if (initiativeId === null) return null;
  const row = await db.initiative.findFirst({ where: { id: initiativeId, organizationId }, select: { status: true, ticketSubtype: true, closesAt: true, voucherValidUntil: true } });
  if (!row || row.status === 'BUDGETING' || row.ticketSubtype !== 'VOUCHER' || row.voucherValidUntil === null) return null;
  return { closesAt: row.closesAt, voucherValidUntil: row.voucherValidUntil };
}