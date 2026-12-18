import { notFound } from 'next/navigation';
import { cache } from 'react';
import { compareForCatalog, type VisibleHuchaMode } from '@/core/public/catalog';
import { findGroupBySlug, orderedGroupNames, groupSlug } from '@/core/public/course-challenge';
import { localizeRow, toCardData, toDetailData, type InitiativeCardData, type InitiativeDetailData, type InitiativeRow } from '@/core/public/view-model';
import { entitySponsorshipBlock, isForProfitSchool } from '@/core/onboarding/for-profit-school';
import { getPrisma } from '@/lib/prisma';
import { isIndexable } from '@/lib/seo/indexing';
import { getIndexingFacts, getPublicImpact, getPublicInitiative, isSelfBoostShown, getPublicOrganization, getPublicReferralCode, listPricingFacts, listPublicInitiatives } from '@/repositories/public.repository';
import { entitySponsorshipAnchor, getSponsorPageFacts, listFriendlySponsors, listSponsorableInitiatives, listThankedSponsors, loadSponsorTenures } from '@/repositories/sponsorship.repository';
import { thankedSponsorNames } from '@/core/sponsors/sponsor-thanks';
import type { MilestonesBlock } from '@/core/public/milestones';
import { loadPublicMilestonesBlock } from '@/repositories/milestones.repository';
import { hasPublicAchievements } from '@/repositories/achievements.repository';
import { ResourceNotFoundError } from '@/repositories/tenant-guard';
import { getSetting } from '@/services/settings/settings.service';

/**
 * Datos del portal público (Entorno 1) listos para pintar. Las páginas y el `layout` comparten la lectura de la entidad con `cache()` de React
 * (una sola consulta por petición). Todo lo que sale de aquí es público y serializable; el `layout` resuelve antes de enviar nada si la entidad
 * existe, para que una URL inexistente responda un `404` de verdad.
 */

/**
 * La entidad del portal. Una entidad que no existe (o está archivada) es un `404` de verdad: se convierte aquí, para que ni el `layout`, ni la
 * página, ni `generateMetadata` (que se ejecutan a la vez) puedan dejar escapar un error y responder `500`.
 */
export const loadPortalOrganization = cache(async (slug: string) => {
  try {
    const db = getPrisma();
    const [organization, indexing] = await Promise.all([getPublicOrganization(db, slug), getIndexingFacts(db, slug)]);
    // `indexable` es el único dato que sale del KYB hacia las páginas: el estado en sí no es público.
    return { ...organization, indexable: isIndexable(indexing) };
  } catch (error) {
    if (error instanceof ResourceNotFoundError) notFound();
    throw error;
  }
});

/** Modo de Mi Hucha que fija el Super-Admin. `DISABLED` (o cualquier fallo al leerlo) la oculta: nunca se enseña una Hucha que no funciona. */
export async function loadHuchaMode(): Promise<VisibleHuchaMode | null> {
  try {
    const mode = await getSetting(getPrisma(), 'hucha.mode');
    return mode === 'PLEDGE' ? mode : null;
  } catch {
    return null;
  }
}

/** Une los campos públicos de una iniciativa con los datos internos que el servidor necesita para derivar el desglose y el sello de comisión. */
function withPricingFacts<T extends object>(row: T, fact: Awaited<ReturnType<typeof listPricingFacts>>[number] | undefined): InitiativeRow & T {
  return { ...row, costMatCents: fact?.costMatCents ?? 0, costInstCents: fact?.costInstCents ?? 0, contingencyBps: fact?.contingencyBps ?? 0, bracketFeeCents: fact?.bracketFeeCents ?? 0, maintFeeCents: fact?.maintFeeCents ?? 0, quotaReservedAt: fact?.quotaReservedAt ?? null, bracketRateAppliedBps: fact?.bracketRateAppliedBps ?? 0, absorbsGatewayCostByKorum: fact?.absorbsGatewayCostByKorum ?? false, gatewayVatOnTop: fact?.gatewayVatOnTop ?? false, gatewayFeeCents: fact?.gatewayFeeCents ?? 0, overGoalCents: fact?.overGoalCents ?? 0, overGoalGatewayCents: fact?.overGoalGatewayCents ?? 0 } as InitiativeRow & T;
}

export interface PortalHomeData {
  cards: InitiativeCardData[];
  contentLang: string | undefined;
  groups: { slug: string; name: string }[];
  impact: { academicYear: string; raisedCents: number; achievementsCount: number };
  huchaMode: VisibleHuchaMode | null;
  /** Los hitos de la comunidad del curso vigente (Sprint 5.27b): ya resueltos con el interruptor de la entidad; `null` si no hay nada que enseñar. */
  milestones: MilestonesBlock;
}

export async function loadPortalHome(slug: string, locale: string, now: Date): Promise<PortalHomeData> {
  const db = getPrisma();
  const organization = await loadPortalOrganization(slug);
  const [publicRows, impact, huchaMode, milestones] = await Promise.all([listPublicInitiatives(db, slug), getPublicImpact(db, slug, now), loadHuchaMode(), loadPublicMilestonesBlock(db, slug, now)]);
  const facts = new Map((await listPricingFacts(db, slug, publicRows.map((row) => row.id))).map((fact) => [fact.id, fact]));
  const rows = publicRows.map((row) => withPricingFacts(row, facts.get(row.id)));
  const cards = rows
    .map((row) => ({ row, localized: localizeRow(row, locale, organization.contentLocale) }))
    .sort((a, b) => compareForCatalog(a.row, b.row))
    .map(({ localized }) => toCardData(localized.row, now, organization));
  const hasChallenge = rows.some((row) => row.rewardEnabled);
  const groups = hasChallenge ? orderedGroupNames(organization.vertical, organization.participationGroupsJson).map((name) => ({ slug: groupSlug(name), name })) : [];
  return {
    cards,
    contentLang: organization.contentLocale === locale ? undefined : organization.contentLocale,
    groups,
    impact,
    // Un colegio con ánimo de lucro no recibe aportaciones mensuales nuevas (decisión 245): sin el enlace a Mi Hucha.
    huchaMode: isForProfitSchool(organization.legalForm) ? null : huchaMode,
    milestones
  };
}

export interface InitiativePageData {
  detail: InitiativeDetailData;
  contentLang: string | undefined;
  groups: { slug: string; name: string }[];
  updatedAt: Date;
  /** Grupo pedido con `?grupo=` si existe y ya suma aportaciones (para la tarjeta social); nunca texto de la URL. */
  groupSlug: string | null;
  /** Grupo pedido con `?grupo=` que existe en la entidad, aunque aún no sume (la tarjeta del reto lo abre); nunca texto de la URL. */
  challengeGroup: string | null;
  rawDescription: string;
  title: string;
  /** ¿La ficha dice que la plataforma KORUM ayudó a conseguir la meta? Solo si se decidió mostrarlo; nunca lleva importe. */
  selfBoostShown: boolean;
}

/** Una lectura por petición: `generateMetadata` y la página comparten el resultado. `requestedGroup` es `''` si no se pidió ninguno. */
export const loadInitiativePage = cache(async (slug: string, initiativeId: number, locale: string, requestedGroup: string): Promise<InitiativePageData> => {
  const now = new Date();
  const db = getPrisma();
  const organization = await loadPortalOrganization(slug);
  const row = await getPublicInitiative(db, slug, initiativeId);
  const { organization: context, ...publicFields } = row;
  const [[fact], selfBoostShown] = await Promise.all([listPricingFacts(db, slug, [initiativeId]), isSelfBoostShown(db, initiativeId)]);
  const rest = withPricingFacts(publicFields, fact);
  const localized = localizeRow(rest, locale, organization.contentLocale);
  const detail = toDetailData(localized.row, context, now);
  const names = rest.rewardEnabled ? orderedGroupNames(context.vertical, context.participationGroupsJson) : [];
  const match = findGroupBySlug(rest.courses, requestedGroup || null);
  return {
    detail,
    contentLang: localized.lang,
    groups: names.map((name) => ({ slug: groupSlug(name), name })),
    updatedAt: row.updatedAt,
    groupSlug: match ? groupSlug(match.groupName) : null,
    challengeGroup: detail.challenge.lines.find((line) => line.slug === requestedGroup)?.slug ?? null,
    rawDescription: localized.row.description,
    title: localized.row.title,
    selfBoostShown
  };
});

/**
 * La página de comercios de la entidad (Sprint 5.16b): los comercios amigos de publicidad aprobados y vigentes (siguen hasta su fecha aunque la entidad vuelva
 * a donación, decisión 112), los nombres que agradece en donación si lo activó, las campañas que un comercio nuevo puede elegir y lo que recibiría hoy según
 * el modo de la entidad.
 */
export async function loadSponsorDirectory(slug: string, now: Date) {
  const db = getPrisma();
  const [sponsors, thanked, sponsorable, facts] = await Promise.all([listFriendlySponsors(db, slug, now), listThankedSponsors(db, slug, now), listSponsorableInitiatives(db, slug, now), getSponsorPageFacts(db, slug)]);
  // Un colegio con ánimo de lucro no tiene campañas que patrocinar: sus comercios lo patrocinan a él, con «Patrocinar el colegio» cuando ya ha publicado un
  // evento o una venta de vales y declaró que factura con IVA (Sprint 5.22b, decisiones 243 y 244).
  const forProfitSchool = facts !== null && isForProfitSchool(facts.legalForm);
  const anchorId = forProfitSchool ? await entitySponsorshipAnchor(db, facts.id) : null;
  // «Comercio amigo desde…» (Sprint 5.27b, decisión 270): solo los comercios de publicidad, sin importes.
  const tenures = facts ? await loadSponsorTenures(db, facts.id, sponsors.map((sponsor) => sponsor.id)) : new Map<number, { sinceYear: number; courses: number }>();
  return {
    sponsors: sponsors.map((sponsor) => ({ ...sponsor, tenure: tenures.get(sponsor.id) ?? null })),
    thanked: thanked.rows,
    thankedHidden: thanked.hidden,
    sponsorable: forProfitSchool ? [] : sponsorable,
    forProfitSchool,
    entitySponsorship: forProfitSchool && facts.exits.length === 0 && entitySponsorshipBlock({ legalForm: facts.legalForm, sponsorMode: facts.sponsorMode, anchorId, tiersCount: facts.sponsorTiersCents.length }) === null,
    mode: facts?.sponsorMode ?? 'DONATION',
    thanksEnabled: facts?.sponsorThanksEnabled ?? false,
    certificate: facts ? facts.ley49 && facts.ley49VerifiedAt !== null : false
  };
}

/** La página de comercios de ahora, una sola lectura por petición: la comparten la propia página y la barra de pestañas. */
export const loadCurrentSponsorDirectory = cache((slug: string) => loadSponsorDirectory(slug, new Date()));

/** Las pestañas del portal que pueden ocultarse cuando no tienen nada que enseñar, y si la entidad emite certificado fiscal (para la ayuda). */
export interface PortalSectionsShown {
  achievements: boolean;
  sponsors: boolean;
  certificate: boolean;
}

/** El código de recomendación que lleva el enlace al alta del portal (Sprint 5.25c). */
export const loadPortalReferralCode = cache(async (slug: string) => getPublicReferralCode(getPrisma(), slug));

/**
 * Qué pestañas enseña el portal (Sprint 5.25a, R-09): «Logros» solo con algún logro, y «Comercios amigos» solo si hay comercios que enseñar, nombres que
 * agradecer o algo que un comercio pueda patrocinar (esa página es también donde se apunta un comercio nuevo). Un colegio con ánimo de lucro la enseña
 * siempre: allí explica cómo se le patrocina. El buzón de ideas se enseña siempre (decisión del promotor, 2026-12-14). Las páginas siguen existiendo
 * aunque su pestaña no se vea.
 */
export const loadPortalSections = cache(async (slug: string): Promise<PortalSectionsShown> => {
  const [achievements, directory, organization] = await Promise.all([hasPublicAchievements(getPrisma(), slug), loadCurrentSponsorDirectory(slug), loadPortalOrganization(slug)]);
  // Los nombres que agradece, como los enseña la página: sin los que la entidad quitó.
  const thanked = thankedSponsorNames(directory.thanked, organization.contentLocale, directory.thankedHidden);
  const sponsors = directory.forProfitSchool || directory.sponsors.length > 0 || thanked.length > 0 || directory.sponsorable.length > 0;
  return { achievements, sponsors, certificate: directory.certificate };
});
