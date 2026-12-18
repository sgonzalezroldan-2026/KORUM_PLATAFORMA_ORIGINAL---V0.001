import { academicYearFor } from '@/core/finance/academic-year';
import { effectiveRewardEnabled } from '@/core/public/challenge-switch';
import { NOT_LEAVING_WHERE, PUBLIC_INITIATIVE_WHERE, PUBLIC_ORGANIZATION_WHERE, suspendedInitiativeIds } from './entity-standing';
import type { KorumPrismaClient } from '@/lib/prisma';
import { ResourceNotFoundError } from './tenant-guard';

/**
 * Lecturas PÚBLICAS (Entorno 1: familias, socios y comercios; no requieren sesión). Solo devuelven campos pensados para
 * ser públicos: nunca CIF, IBAN, correos de los firmantes, correos de las familias ni importes internos de la pizarra.
 * Se identifican por `orgSlug` (público) y solo ven entidades no archivadas.
 */

/** Un fichero solo se enseña si es público y no se ha retirado: del resto ni el identificador sale (Sprint 4.2e). */
const PUBLIC_FILE = { select: { id: true, visibility: true, deletedAt: true } } as const;
export const publicFileId = (file: { id: string; visibility: string; deletedAt: Date | null } | null): string | null => (file && file.visibility === 'PUBLIC' && file.deletedAt === null ? file.id : null);

const PUBLIC_ORGANIZATION_VIEW = {
  id: true,
  slug: true,
  name: true,
  /** Titular legal de los fondos: la información previa al pago debe decir quién recibe el dinero. */
  legalName: true,
  legalForm: true,
  vertical: true,
  province: true,
  city: true,
  postalCode: true,
  medalRank: true,
  brandPrimary: true,
  brandSecondary: true,
  contentLocale: true,
  /** Gastos de gestión digital de la taquilla: tarifa pública, se enseña en la ficha. */
  ticketFeeFixedCents: true,
  ticketFeeBps: true,
  /** Gastos de gestión digital de los vales, por compra (Sprint 5.14a): también son una tarifa pública. */
  voucherFeeFixedCents: true,
  voucherFeeBps: true,
  /** Grupos del reto por curso, equipo o grupo (solo sus nombres). */
  participationGroupsJson: true,
  publicIndexing: true,
  updatedAt: true
} as const;

const PUBLIC_INITIATIVE_VIEW = {
  id: true,
  walletEscrowId: true,
  format: true,
  title: true,
  category: true,
  stage: true,
  status: true,
  description: true,
  closesAt: true,
  raisedCents: true,
  goalCents: true,
  totalContributions: true,
  showPublicBreakdown: true,
  matchingPoolRemainingCents: true,
  matchingSponsorName: true,
  /** La bonificación del Auto-Impulso (Sprint 5.21): con ella la campaña se consiguió, aunque la barra enseñe solo el dinero real. */
  selfBoostCents: true,
  ticketSubtype: true,
  ticketPriceCents: true,
  ticketMax: true,
  ticketsSold: true,
  /** Plazas retenidas por pagos en curso: las libres son `ticketMax − ticketsSold − ticketsHeld`. */
  ticketsHeld: true,
  ticketFeeMode: true,
  /** Gastos de gestión digital con los que se publicó (Sprint 5.18): la ficha enseña los que cobrará la compra. */
  digitalFeeFixedCents: true,
  digitalFeeBps: true,
  ticketVenue: true,
  /** Venta de vales (Sprint 5.14b): validez, «sin producto» al agotarse y objetivo orientativo sin tope. */
  voucherValidUntil: true,
  voucherNoProductEnabled: true,
  voucherTargetCount: true,
  plaqueEnabled: true,
  rewardEnabled: true,
  rewardText: true,
  targetFamiliesPerCourse: true,
  academicYear: true,
  /** Versiona la tarjeta para WhatsApp: cambia con cada aportación. */
  updatedAt: true,
  translationsJson: true,
  /** Imagen representativa de la campaña (Sprint 4.4c): solo su identificador público, nunca el fichero ni su dueño. */
  coverFile: PUBLIC_FILE,
  /** Aprobada por KORUM tras su revisión (Sprint 5.18a3): el sello «Causa solidaria revisada por KORUM». Solo la fecha, nunca quién ni el motivo. */
  exemptApprovedAt: true,
  courses: { select: { groupName: true, familiesCount: true } },
  /** El interruptor de los retos de toda la entidad (Sprint 5.27a): se combina con el de la campaña y sale ya resuelto en `rewardEnabled`. */
  organization: { select: { challengesEnabled: true } }
} as const;

const PUBLIC_STATUSES = ['FUNDRAISING', 'GOAL_REACHED', 'CLOSED'] as const;

export async function getPublicOrganization(db: KorumPrismaClient, slug: string) {
  const organization = await db.organization.findFirst({ where: { slug, ...PUBLIC_ORGANIZATION_WHERE }, select: { ...PUBLIC_ORGANIZATION_VIEW, logoFile: PUBLIC_FILE, bannerFile: PUBLIC_FILE } });
  if (!organization) throw new ResourceNotFoundError('Entidad');
  const { logoFile, bannerFile, ...rest } = organization;
  return { ...rest, logoFileId: publicFileId(logoFile), bannerFileId: publicFileId(bannerFile) };
}

/**
 * El sello «Causa solidaria revisada por KORUM» solo se enseña mientras ni la campaña ni su entidad tienen una suspensión activa: una suspensión que no oculta
 * la ficha es justo la herramienta para una campaña que dejó de ser una causa social (auditoría antifraude del 5.18a3, H6). Una sola consulta, y solo si alguna
 * fila lleva el sello.
 */
async function withoutSuspendedSeal<T extends { id: number; exemptApprovedAt: Date | null }>(db: KorumPrismaClient, rows: T[]): Promise<T[]> {
  const sealed = rows.filter((row) => row.exemptApprovedAt !== null).map((row) => row.id);
  if (sealed.length === 0) return rows;
  const hidden = await suspendedInitiativeIds(db, sealed);
  if (hidden.size === 0) return rows;
  return rows.map((row) => (hidden.has(row.id) ? { ...row, exemptApprovedAt: null } : row));
}

/** Campañas abiertas (`FUNDRAISING`) de la entidad: lo que ven las familias en «Iniciativas y taquilla». */
export async function listPublicInitiatives(db: KorumPrismaClient, slug: string) {
  const rows = await db.initiative.findMany({
    where: { status: 'FUNDRAISING', ...PUBLIC_INITIATIVE_WHERE, organization: { slug, ...PUBLIC_ORGANIZATION_WHERE } },
    select: PUBLIC_INITIATIVE_VIEW,
    orderBy: [{ closesAt: 'asc' }, { id: 'asc' }]
  });
  return withoutSuspendedSeal(
    db,
    rows.map(({ coverFile, organization, ...row }) => ({ ...row, rewardEnabled: effectiveRewardEnabled(row.rewardEnabled, organization.challengesEnabled), coverFileId: publicFileId(coverFile) }))
  );
}

/**
 * Ficha pública de una iniciativa (abierta o ya conseguida). Una iniciativa en preparación o cancelada no es pública. Además de la
 * iniciativa devuelve lo que la ficha necesita de su entidad: el vertical y los grupos (orden del reto por curso) y los gastos de gestión
 * digital de la taquilla, que son una tarifa pública.
 */
export async function getPublicInitiative(db: KorumPrismaClient, slug: string, initiativeId: number) {
  const initiative = await db.initiative.findFirst({
    where: { id: initiativeId, status: { in: [...PUBLIC_STATUSES] }, ...PUBLIC_INITIATIVE_WHERE, organization: { slug, ...PUBLIC_ORGANIZATION_WHERE } },
    select: {
      ...PUBLIC_INITIATIVE_VIEW,
      organization: { select: { vertical: true, participationGroupsJson: true, challengesEnabled: true, ticketFeeFixedCents: true, ticketFeeBps: true, voucherFeeFixedCents: true, voucherFeeBps: true, legalForm: true } }
    }
  });
  if (!initiative) throw new ResourceNotFoundError('Iniciativa');
  const { coverFile, organization: { challengesEnabled, ...organization }, ...rest } = initiative;
  const [shown] = await withoutSuspendedSeal(db, [{ ...rest, organization, rewardEnabled: effectiveRewardEnabled(rest.rewardEnabled, challengesEnabled), coverFileId: publicFileId(coverFile) }]);
  return shown!;
}

/**
 * Datos mínimos de una iniciativa pública para su tarjeta social (`/api/og/initiative/[id]`), que se pide solo por identificador. Solo
 * iniciativas públicas de entidades no archivadas; cualquier otra devuelve el mismo `404` que una inexistente.
 */
export async function getPublicInitiativeCard(db: KorumPrismaClient, initiativeId: number) {
  const initiative = await db.initiative.findFirst({
    where: { id: initiativeId, status: { in: [...PUBLIC_STATUSES] }, ...PUBLIC_INITIATIVE_WHERE, organization: PUBLIC_ORGANIZATION_WHERE },
    select: {
      id: true,
      title: true,
      format: true,
      status: true,
      // Sello «Causa solidaria revisada por KORUM» (Sprint 5.18a3): solo si KORUM la aprobó de forma expresa.
      exemptApprovedAt: true,
      raisedCents: true,
      goalCents: true,
      ticketsSold: true,
      ticketsHeld: true,
      ticketMax: true,
      ticketSubtype: true,
      voucherTargetCount: true,
      closesAt: true,
      rewardEnabled: true,
      rewardText: true,
      targetFamiliesPerCourse: true,
      updatedAt: true,
      courses: { select: { groupName: true, familiesCount: true } },
      coverFile: PUBLIC_FILE,
      organization: { select: { name: true, brandPrimary: true, brandSecondary: true, challengesEnabled: true, logoFile: PUBLIC_FILE } }
    }
  });
  if (!initiative) throw new ResourceNotFoundError('Iniciativa');
  const { logoFile, challengesEnabled, ...organization } = initiative.organization;
  const { coverFile, ...rest } = initiative;
  const [shown] = await withoutSuspendedSeal(db, [{ ...rest, rewardEnabled: effectiveRewardEnabled(rest.rewardEnabled, challengesEnabled), coverFileId: publicFileId(coverFile), organization: { ...organization, logoFileId: publicFileId(logoFile) } }]);
  return shown!;
}

/**
 * Barra de impacto de la portada: lo sumado en el curso vigente entre familias y comercios amigos, y cuántas mejoras se han logrado en total.
 * Son agregados de la entidad, nunca de una persona o un curso.
 */
export async function getPublicImpact(db: KorumPrismaClient, slug: string, now: Date = new Date()) {
  const where = { organization: { slug, ...PUBLIC_ORGANIZATION_WHERE }, status: { in: [...PUBLIC_STATUSES] }, ...PUBLIC_INITIATIVE_WHERE };
  const academicYear = academicYearFor(now);
  const [raised, achievements] = await Promise.all([
    db.initiative.aggregate({ where: { ...where, academicYear }, _sum: { raisedCents: true } }),
    db.initiative.count({ where: { organization: where.organization, status: { in: ['GOAL_REACHED', 'CLOSED'] }, ...PUBLIC_INITIATIVE_WHERE } })
  ]);
  // La barra de impacto suma lo mismo que las fichas (decisión del promotor, 2026-11-12): solo dinero real. La bonificación del Auto-Impulso no suma a lo
  // recaudado (Sprint 5.21, decisión 240); la ficha dice, sin importe, que la plataforma ayudó (`isSelfBoostShown`).
  return { academicYear, raisedCents: raised._sum.raisedCents ?? 0, achievementsCount: achievements };
}

/**
 * ¿La ficha dice que la plataforma KORUM ayudó a conseguir la meta? Siempre que KORUM la completó (Sprint 5.21, decisión 236), sin importe: con la bonificación
 * del Auto-Impulso aplicada al cerrar (`selfBoostCents`, que solo queda puesta mientras la campaña está conseguida).
 */
export async function isSelfBoostShown(db: KorumPrismaClient, initiativeId: number): Promise<boolean> {
  const initiative = await db.initiative.findUnique({ where: { id: initiativeId }, select: { selfBoostCents: true } });
  return (initiative?.selfBoostCents ?? 0) > 0;
}

/**
 * Datos internos de la pizarra de una iniciativa pública, **solo para que el servidor derive hechos públicos** (el desglose de 4 líneas que la
 * entidad decide enseñar y el sello «0 % de comisión»). Nunca se reenvían tal cual al navegador ni se mezclan con `listPublicInitiatives`, que
 * devuelve únicamente campos públicos (Regla 01 §4, `tenant-isolation.spec.ts`). Se piden siempre junto a la entidad.
 */
export async function listPricingFacts(db: KorumPrismaClient, slug: string, initiativeIds: readonly number[]) {
  if (initiativeIds.length === 0) return [];
  return db.initiative.findMany({
    where: { id: { in: [...initiativeIds] }, status: { in: [...PUBLIC_STATUSES] }, ...PUBLIC_INITIATIVE_WHERE, organization: { slug, ...PUBLIC_ORGANIZATION_WHERE } },
    // Con la reserva adicional del proyecto (Sprint 5.17b): de ella se derivan la quinta línea del desglose y lo que lleva de comisión y pasarela.
    select: { id: true, costMatCents: true, costInstCents: true, contingencyBps: true, bracketFeeCents: true, maintFeeCents: true, quotaReservedAt: true, bracketRateAppliedBps: true, absorbsGatewayCostByKorum: true, gatewayVatOnTop: true, gatewayFeeCents: true, overGoalCents: true, overGoalGatewayCents: true }
  });
}

/** Lo que decide si una entidad se indexa (`publicIndexing` y KYB verificado). Aparte de la vista pública: el estado del KYB no es público. */
export async function getIndexingFacts(db: KorumPrismaClient, slug: string) {
  const facts = await db.organization.findFirst({ where: { slug, ...PUBLIC_ORGANIZATION_WHERE }, select: { publicIndexing: true, kybStatus: true } });
  if (!facts) throw new ResourceNotFoundError('Entidad');
  return facts;
}

/** Entidades que pueden indexarse (portada pública): no archivadas, con KYB verificado y que no han desactivado `publicIndexing`. */
const INDEXABLE_ORGANIZATION = { ...PUBLIC_ORGANIZATION_WHERE, publicIndexing: true, kybStatus: 'VERIFIED' } as const;

/** Portadas para el sitemap: nunca entra una entidad que desactiva `publicIndexing` (QA-SEO03). */
export async function listIndexableOrganizations(db: KorumPrismaClient) {
  return db.organization.findMany({ where: INDEXABLE_ORGANIZATION, select: { slug: true, updatedAt: true }, orderBy: { slug: 'asc' }, take: PUBLIC_DIRECTORY_LIMIT });
}

/** Iniciativas públicas de entidades indexables, para el sitemap (`FUNDRAISING`, `GOAL_REACHED` y `CLOSED`). */
export async function listIndexableInitiatives(db: KorumPrismaClient) {
  return db.initiative.findMany({
    where: { status: { in: [...PUBLIC_STATUSES] }, ...PUBLIC_INITIATIVE_WHERE, organization: INDEXABLE_ORGANIZATION },
    select: { id: true, status: true, updatedAt: true, organization: { select: { slug: true } } },
    orderBy: { id: 'asc' },
    take: SITEMAP_INITIATIVES_LIMIT
  });
}

/**
 * El código de recomendación que el portal de una entidad lleva en su enlace al alta (Sprint 5.25c, R-25). Sin código si la entidad no se puede enseñar, está
 * suspendida entera (por el motivo que sea) o se va de KORUM (decisión 251): entonces la invitación sale sin él.
 */
export async function getPublicReferralCode(db: KorumPrismaClient, slug: string): Promise<string | null> {
  const organization = await db.organization.findFirst({ where: { slug, ...PUBLIC_ORGANIZATION_WHERE, ...NOT_LEAVING_WHERE, AND: { suspensions: { none: { liftedAt: null, initiativeId: null } } } }, select: { referralCode: true } });
  return organization?.referralCode ?? null;
}

/** Tope del directorio que se carga para el buscador de la portada: con más entidades que esto hará falta un índice de búsqueda. */
export const PUBLIC_DIRECTORY_LIMIT = 2000;
/** Un sitemap admite 50.000 URL; cada iniciativa ocupa hasta 6 (ficha y, si es un logro, su página, en tres idiomas). Con más hará falta `generateSitemaps`. */
export const SITEMAP_INITIATIVES_LIMIT = 6_000;

/**
 * Directorio público para el buscador de la portada (Entorno 0): solo nombre, enlace, tipo y provincia de las entidades no archivadas que
 * aceptan aparecer en buscadores (`publicIndexing`). Una entidad que lo desactiva no se lista, aunque su enlace directo siga funcionando.
 */
export async function listPublicDirectory(db: KorumPrismaClient) {
  return db.organization.findMany({
    // Solo entidades verificadas (KYB): un alta recién hecha, sin comprobar, no puede aparecer como «AMPA CEIP Cervantes» (auditoría del 3.2, I2).
    where: INDEXABLE_ORGANIZATION,
    select: { slug: true, name: true, vertical: true, province: true, city: true, postalCode: true },
    orderBy: [{ name: 'asc' }, { slug: 'asc' }],
    take: PUBLIC_DIRECTORY_LIMIT
  });
}

/**
 * Pase de entrada para su dueño, desde el enlace del email (`/[orgSlug]/entrada/[passUuid]?sig=…`). Se busca siempre junto a la entidad de la
 * URL: un pase de otra entidad responde igual que uno inexistente. No devuelve el email de quien compró ni el contenido del QR: el QR lo
 * compone la página solo después de comprobar la firma de visualización.
 */
export async function getPassForView(db: KorumPrismaClient, slug: string, passUuid: string) {
  return db.ticketPass.findFirst({
    where: { uuid: passUuid, initiative: { organization: { slug, archivedAt: null } } },
    select: {
      uuid: true,
      serialCode: true,
      /** Evento o vales (Sprint 5.14b): un pase de vales enseña su saldo y su validez en lugar de la fecha y el lugar. */
      subtype: true,
      quantity: true,
      checkedInCount: true,
      revokedAt: true,
      initiative: {
        select: {
          id: true,
          title: true,
          ticketVenue: true,
          closesAt: true,
          voucherValidUntil: true,
          /** Venta de vales cancelada por la entidad (Sprint 5.14c): sus vales ya no se gastan y responde ella. */
          voucherCancelledAt: true,
          payout: { select: { status: true, approvedAt: true } },
          organization: { select: { name: true } }
        }
      }
    }
  });
}
