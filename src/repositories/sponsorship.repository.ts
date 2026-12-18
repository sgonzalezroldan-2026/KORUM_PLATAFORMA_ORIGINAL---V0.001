import { OPEN_EXIT_STATUSES } from '@/core/entity/standing-rules';
import { merchantTenure, type MerchantTenure } from '@/core/sponsors/merchant-tenure';
import type { Prisma } from '@/generated/prisma/client';
import type { Db } from '@/lib/db';
import { paymentsCloseAtFor } from '@/core/checkout/payment-cutoff';
import { NOT_LEAVING_WHERE, PUBLIC_INITIATIVE_WHERE, PUBLIC_ORGANIZATION_WHERE } from './entity-standing';
import type { KorumPrismaClient } from '@/lib/prisma';
import { ResourceNotFoundError } from './tenant-guard';

/**
 * Lecturas del patrocinio de comercios (Entorno 1, sin sesión). Como `checkout.repository.ts`, se identifican por `orgSlug` y solo ven entidades
 * no archivadas. El directorio público devuelve únicamente lo que se puede enseñar (nombre, tipo de negocio, categoría y ventaja): nunca el
 * importe, el fee, el CIF, la persona de contacto, el teléfono ni el email. Los documentos del patrocinio solo los lee quien tiene el enlace
 * firmado de su pedido.
 */

/**
 * Comercios amigos visibles: aprobados por el centro y dentro de su vigencia. También los que esperan en la bolsa a una campaña nueva (decisión del
 * promotor, 2026-11-09: siguen visibles hasta que caduca su distintivo o se les devuelve). El orden ORO > PLATA > BRONCE lo aplica quien llama.
 */
export async function listFriendlySponsors(db: KorumPrismaClient, slug: string, now: Date) {
  return db.sponsor.findMany({
    // Solo los de publicidad, una vez cada uno (las ampliaciones suman a su año, que lleva la categoría de la suma). Los que donan no tienen distintivo:
    // su agradecimiento, solo con el nombre, es `listThankedSponsors` (Sprint 5.16b, decisión 23).
    where: { status: { in: ['APPROVED', 'CREDIT_POOL'] }, mode: 'ADVERTISING', amplifiesId: null, duplicateHeldUntil: null, expiresAt: { gt: now }, organization: { slug, ...PUBLIC_ORGANIZATION_WHERE } },
    select: { id: true, name: true, sector: true, categoryLevel: true, tierRank: true, promo: true, code: true, logoFile: { select: { id: true, visibility: true, deletedAt: true } } },
    orderBy: [{ tierRank: 'desc' }, { id: 'asc' }]
  });
}

/** Campañas que un comercio puede elegir en la página de comercios (Sprint 5.16b, revisión R-42): las que recaudan un presupuesto, primero las que antes cierran. */
export const SPONSORABLE_SHOWN = 6;

export async function listSponsorableInitiatives(db: KorumPrismaClient, slug: string, now: Date) {
  return db.initiative.findMany({
    where: { status: 'FUNDRAISING', format: 'BUDGET', closesAt: { gt: paymentsCloseAtFor(now) }, ...PUBLIC_INITIATIVE_WHERE, organization: { slug, ...PUBLIC_ORGANIZATION_WHERE, ...NOT_LEAVING_WHERE } },
    orderBy: [{ closesAt: 'asc' }, { id: 'asc' }],
    take: SPONSORABLE_SHOWN,
    select: { id: true, title: true, description: true, translationsJson: true, closesAt: true }
  });
}

/** La baja pedida o el cierre anunciado (como `NOT_LEAVING_WHERE`): la página «Patrocinar el colegio» ya no se abre, así que su botón tampoco aparece (Sprint 5.22b). */
const LEAVING_SELECT = { exits: { where: { status: { in: [...OPEN_EXIT_STATUSES] } }, select: { id: true }, take: 1 } } as const satisfies Prisma.OrganizationSelect;

/** Lo que la página de comercios necesita de la entidad (Sprint 5.16b): su modo hoy, si agradece con el nombre y si emite certificado de donación. */
export async function getSponsorPageFacts(db: KorumPrismaClient, slug: string) {
  return db.organization.findFirst({ where: { slug, ...PUBLIC_ORGANIZATION_WHERE }, select: { id: true, legalForm: true, sponsorMode: true, sponsorThanksEnabled: true, sponsorTiersCents: true, ley49: true, ley49VerifiedAt: true, ...LEAVING_SELECT } });
}

/**
 * Iniciativa en la que se apoya el cobro de un comercio que patrocina a un colegio con ánimo de lucro sin campaña (Sprint 5.22b, decisión 244), como el de una
 * renovación: su último evento o venta de vales ya publicado, aunque esté cerrado. Solo es la fila que bloquean el cobro, su devolución y su contracargo; su
 * dinero nunca suma a ella (va a la bolsa del comercio y, al admitirse, al Fondo de actividades). `null` si aún no ha publicado ninguno.
 */
export async function entitySponsorshipAnchor(db: Db, organizationId: string): Promise<number | null> {
  // Antes uno que no se ha cancelado ni devuelto: el cobro bloquea su fila y la portería enseña los eventos por su última actualización, así que uno ya
  // cancelado volvería a salir en su lista. Si no hay ninguno, vale el último publicado aunque después se cancelara. Un borrador descartado queda
  // CANCELLED sin haberse publicado y no cuenta: la publicación marca `quotaReservedAt`, que queda aunque después se cancele.
  const base = { organizationId, format: 'TICKETING' as const };
  const live = await db.initiative.findFirst({ where: { ...base, status: { notIn: ['BUDGETING', 'CANCELLED', 'REFUNDING', 'REFUNDED'] } }, orderBy: { id: 'desc' }, select: { id: true } });
  if (live) return live.id;
  const published = await db.initiative.findFirst({
    where: { ...base, OR: [{ status: { in: ['REFUNDING', 'REFUNDED'] } }, { status: 'CANCELLED', quotaReservedAt: { not: null } }] },
    orderBy: { id: 'desc' },
    select: { id: true }
  });
  return published?.id ?? null;
}

/** Lo que el patrocinio de un colegio con ánimo de lucro sin campaña necesita de la entidad: lo mismo que el de una campaña, más su forma jurídica. */
export async function getEntitySponsorshipContext(db: KorumPrismaClient, slug: string) {
  const organization = await db.organization.findFirst({
    where: { slug, ...PUBLIC_ORGANIZATION_WHERE, ...NOT_LEAVING_WHERE },
    select: { id: true, name: true, legalName: true, legalForm: true, sponsorTiersCents: true, sponsorFeeBps: true, sponsorDonationFeeBps: true, sponsorMode: true, ley49: true, ley49VerifiedAt: true }
  });
  if (!organization) throw new ResourceNotFoundError('Entidad');
  return { organization, anchorId: await entitySponsorshipAnchor(db, organization.id) };
}

/**
 * Comercios que donan y a los que la entidad agradece **solo con su nombre** (Sprint 5.16b, decisión 23): solo si la entidad lo activó, durante 12 meses
 * desde cada donación (`expiresAt`), sin las devueltas. Solo el nombre y lo que hace falta para mostrarlo una vez por comercio (su huella de NIF, que no sale
 * de aquí hacia la vista); nunca el importe, el contacto ni la campaña.
 */
export async function listThankedSponsors(db: KorumPrismaClient, slug: string, now: Date) {
  const organization = { slug, sponsorThanksEnabled: true, ...PUBLIC_ORGANIZATION_WHERE };
  const [rows, hidden] = await Promise.all([
    db.sponsor.findMany({ where: { mode: 'DONATION', paidAt: { not: null }, status: { in: ['APPROVED', 'CREDIT_POOL'] }, expiresAt: { gt: now }, organization }, select: { id: true, name: true, cifHmac: true, paidAt: true } }),
    // Los que la entidad quitó del agradecimiento, aunque su donación ya haya vencido: su nombre no vuelve con una donación nueva.
    db.sponsor.findMany({ where: { mode: 'DONATION', thanksHiddenAt: { not: null }, organization }, select: { name: true, cifHmac: true } })
  ]);
  return { rows, hidden };
}

/**
 * Tiempo que un patrocinio con bolsa Matching 2x **sin pagar** sigue reservando la bolsa: el de la página de pago. Pasado ese plazo, quien abandonó
 * el pago deja de bloquearla (auditoría del Sprint 3.5: nadie puede ocupar la bolsa de una iniciativa sin pagar).
 */
export const MATCHING_POOL_HOLD_MS = 30 * 60_000;

/** `true` si la bolsa Matching 2x de la iniciativa ya está activa o reservada por un comercio que ha pagado o que está pagando ahora. */
export async function isMatchingPoolTaken(db: Db, initiativeId: number, matchingPoolTotalCents: number, now: Date): Promise<boolean> {
  if (matchingPoolTotalCents > 0) return true;
  const holders = await db.sponsor.count({
    where: { initiativeId, isMatchingPool: true, status: { in: ['PENDING', 'APPROVED'] }, OR: [{ paidAt: { not: null } }, { createdAt: { gt: new Date(now.getTime() - MATCHING_POOL_HOLD_MS) } }] }
  });
  return holders > 0;
}

/** Lo que el formulario del comercio necesita y el servidor valida: niveles, fee, si la bolsa Matching 2x está libre y quién recibe el dinero. */
export async function getSponsorshipContext(db: KorumPrismaClient, slug: string, initiativeId: number, now: Date = new Date()) {
  const initiative = await db.initiative.findFirst({
    where: { id: initiativeId, format: 'BUDGET', status: { in: ['FUNDRAISING', 'GOAL_REACHED', 'CLOSED'] }, ...PUBLIC_INITIATIVE_WHERE, organization: { slug, ...PUBLIC_ORGANIZATION_WHERE, ...NOT_LEAVING_WHERE } },
    select: {
      id: true,
      organizationId: true,
      status: true,
      closesAt: true,
      raisedCents: true,
      goalCents: true,
      matchingPoolTotalCents: true,
      organization: { select: { name: true, legalName: true, legalForm: true, sponsorTiersCents: true, sponsorFeeBps: true, sponsorDonationFeeBps: true, sponsorMode: true, ley49: true, ley49VerifiedAt: true } }
    }
  });
  if (!initiative) throw new ResourceNotFoundError('Iniciativa');
  // Una campaña que ya llegó a su meta no ofrece la bolsa Matching 2x: ya no duplicaría ninguna aportación (Sprint 5.17b, decisión 68).
  const goalMet = initiative.goalCents > 0 && initiative.raisedCents >= initiative.goalCents;
  return { ...initiative, matchingPoolTaken: goalMet || (await isMatchingPoolTaken(db, initiative.id, initiative.matchingPoolTotalCents, now)) };
}

export type SponsorshipContext = Awaited<ReturnType<typeof getSponsorshipContext>>;

/** Pedido pendiente de un patrocinio, para el simulador de pagos: importe y método, nada del comercio. */
export async function getSponsorshipResult(db: KorumPrismaClient, slug: string, initiativeId: number, order: string) {
  return db.contribution.findFirst({
    where: { paycometOrder: order, initiativeId, type: 'SPONSORSHIP', organization: { slug, archivedAt: null } },
    select: {
      status: true,
      createdAt: true,
      amountCents: true,
      totalChargedCents: true,
      paymentMethod: true,
      sponsor: { select: { name: true, categoryLevel: true, isMatchingPool: true, status: true, autoRenew: true, renewedFromId: true, reassignedCents: true, mode: true } },
      initiative: { select: { id: true, title: true, status: true, translationsJson: true, raisedCents: true, goalCents: true, totalContributions: true, organization: { select: { name: true, contentLocale: true } } } }
    }
  });
}

/** Todo lo que llevan el justificante y la factura de un patrocinio. El CIF sigue cifrado: la página lo abre en servidor para su titular. */
export async function getSponsorshipDocuments(db: KorumPrismaClient, slug: string, order: string) {
  return db.contribution.findFirst({
    // Un contracargo con la disputa ganada vuelve a ser una donación que se mantiene (N36, Sprint 5.22a): su certificado sigue.
    where: {
      paycometOrder: order,
      type: 'SPONSORSHIP',
      OR: [{ status: { in: ['COMPLETED', 'REFUND_PENDING', 'REFUNDED'] } }, { status: 'CHARGEBACK', refundedCents: 0, chargebackCase: { is: { outcome: 'WON' } } }],
      organization: { slug, archivedAt: null }
    },
    select: {
      id: true,
      organizationId: true,
      amountCents: true,
      totalChargedCents: true,
      status: true,
      createdAt: true,
      paymentMethod: true,
      organization: { select: { name: true, legalName: true, slug: true, contentLocale: true, cif: true, ley49: true, ley49VerifiedAt: true } },
      initiative: { select: { id: true, title: true } },
      sponsor: {
        select: {
          id: true,
          name: true,
          cifEnc: true,
          cifKeyVersion: true,
          categoryLevel: true,
          isMatchingPool: true,
          renewedFromId: true,
          // `null` en el patrocinio de un colegio con ánimo de lucro sin campaña (Sprint 5.22b): su destino es el Fondo de actividades, no la iniciativa del cobro.
          initiativeId: true,
          mode: true,
          amplifiesId: true,
          entityVatCents: true,
          entityInvoiceAt: true,
          amountCents: true,
          reassignedCents: true,
          feeGeneratedCents: true,
          status: true,
          expiresAt: true,
          promo: true,
          code: true,
          logoFile: { select: { id: true, visibility: true, deletedAt: true } },
          // La factura del fee y, si se devolvió el patrocinio, su rectificativa (Sprint 4.2b).
          invoices: {
            select: {
              invoiceNumber: true,
              invoiceType: true,
              issuedAt: true,
              issuerTaxId: true,
              issuerName: true,
              baseAmountCents: true,
              taxRateBps: true,
              taxAmountCents: true,
              totalAmountCents: true,
              verifactuQrUrl: true,
              verifactuStatus: true,
              concept: true,
              rectifiesInvoice: { select: { invoiceNumber: true } }
            },
            orderBy: { id: 'asc' },
            take: 2
          }
        }
      }
    }
  });
}

export type SponsorshipDocuments = NonNullable<Awaited<ReturnType<typeof getSponsorshipDocuments>>>;

/** Qué pedidos son el patrocinio de un colegio con ánimo de lucro sin campaña (Sprint 5.22b): la vuelta del pago lleva a su propia página, no a una iniciativa. */
const ENTITY_SPONSORSHIP_WHERE = { type: 'SPONSORSHIP', sponsor: { initiativeId: null, renewedFromId: null } } as const;

/** Si un pedido es el patrocinio de un colegio sin campaña (para la vuelta del pago simulado). */
export async function isEntitySponsorshipOrder(db: KorumPrismaClient, order: string): Promise<boolean> {
  return (await db.contribution.count({ where: { paycometOrder: order, ...ENTITY_SPONSORSHIP_WHERE } })) > 0;
}

/** Resultado del patrocinio de un colegio sin campaña, para quien vuelve de la página de pago con la firma de su pedido: solo el estado y el nombre del comercio. */
export async function loadEntitySponsorshipResult(db: KorumPrismaClient, slug: string, order: string) {
  return db.contribution.findFirst({
    where: { paycometOrder: order, ...ENTITY_SPONSORSHIP_WHERE, organization: { slug, archivedAt: null } },
    select: { status: true, sponsor: { select: { name: true, status: true, expiresAt: true } } }
  });
}

/**
 * «Comercio amigo desde {año} · {n}.º curso» (Sprint 5.27b, decisión 270): la antigüedad de cada comercio de publicidad de la entidad, contando la cadena de sus
 * renovaciones y su NIF. Solo de comercios en modo publicidad (en donación no hay distintivo ni antigüedad) y sin importes. Devuelve, por id del año que se ve, el año
 * del primer cobro y los cursos que lleva.
 */
export async function loadSponsorTenures(db: Db, organizationId: string, sponsorIds: readonly number[]): Promise<Map<number, MerchantTenure>> {
  const tenures = new Map<number, MerchantTenure>();
  if (sponsorIds.length === 0) return tenures;
  const rows = await db.sponsor.findMany({
    where: { organizationId, mode: 'ADVERTISING', status: { in: ['APPROVED', 'CREDIT_POOL'] }, amplifiesId: null, duplicateHeldUntil: null, paidAt: { not: null } },
    select: { id: true, cifHmac: true, renewedFromId: true, paidAt: true, expiresAt: true }
  });
  for (const row of rows) {
    if (!sponsorIds.includes(row.id)) continue;
    const tenure = merchantTenure(rows, row);
    if (tenure) tenures.set(row.id, tenure);
  }
  return tenures;
}
