import type { Prisma } from '@/generated/prisma/client';
import type { Db } from '@/lib/db';

/**
 * Situación de una entidad (Sprint 5.10d): su suspensión activa y su baja abierta. Solo lecturas, sin auditoría ni guardias: lo usan la guardia de cada operación
 * (`authorizeTenant`), los servicios que mueven dinero y las consultas públicas. Vive aparte de `tenant-guard.ts` para que ninguno de ellos dependa del otro.
 */

export interface BlockingSuspension {
  id: number;
  reason: string;
  initiativeId: number | null;
  createdAt: Date;
}

/** La suspensión que impide actuar sobre la entidad o sobre esa campaña (la de toda la entidad cuenta siempre). */
export async function findBlockingSuspension(db: Db, organizationId: string, initiativeId: number | null = null): Promise<BlockingSuspension | null> {
  return db.organizationSuspension.findFirst({
    where: { organizationId, liftedAt: null, OR: [{ initiativeId: null }, ...(initiativeId === null ? [] : [{ initiativeId }])] },
    orderBy: { initiativeId: { sort: 'asc', nulls: 'first' } },
    select: { id: true, reason: true, initiativeId: true, createdAt: true }
  });
}

/**
 * ¿Ha dejado KORUM liquidar el dinero de esta campaña pese a la suspensión? Lo decide el Super-Admin (`RELEASE`, decisión 97); y, en una venta de vales cuyo
 * dinero se devolvió, lo gastado se liquida a la entidad (decisión 69).
 */
export async function suspensionReleasesPayout(db: Db, suspensionId: number, initiativeId: number): Promise<boolean> {
  const decision = await db.suspensionFundsDecision.findUnique({ where: { suspensionId_initiativeId: { suspensionId, initiativeId } }, select: { choice: true, initiative: { select: { ticketSubtype: true } } } });
  if (!decision) return false;
  return decision.choice === 'RELEASE' || decision.initiative.ticketSubtype === 'VOUCHER';
}

/** La suspensión que impide liquidar esa campaña (ninguna si no la hay o si KORUM ha dejado liquidarla). */
export async function findPayoutBlockingSuspension(db: Db, organizationId: string, initiativeId: number): Promise<BlockingSuspension | null> {
  const blocking = await findBlockingSuspension(db, organizationId, initiativeId);
  if (!blocking) return null;
  // Puede haber dos (la de toda la entidad y la de la campaña): cada una tiene que haberla liberado. Una suspensión posterior a la liberación vuelve a pararla (S1).
  const all = await db.organizationSuspension.findMany({ where: { organizationId, liftedAt: null, OR: [{ initiativeId: null }, { initiativeId }] }, orderBy: { id: 'asc' }, select: { id: true, reason: true, initiativeId: true, createdAt: true } });
  for (const suspension of all) if (!(await suspensionReleasesPayout(db, suspension.id, initiativeId))) return suspension;
  return null;
}

/**
 * La suspensión que impide mover el Fondo de actividades (decisión 100): solo la de toda la entidad (el Fondo no es de ninguna campaña), y no si el Super-Admin ha dejado
 * que la entidad lo liquide.
 */
export async function findFundBlockingSuspension(db: Db, organizationId: string): Promise<BlockingSuspension | null> {
  return db.organizationSuspension.findFirst({ where: { organizationId, initiativeId: null, liftedAt: null, fundRelease: { is: null } }, select: { id: true, reason: true, initiativeId: true, createdAt: true } });
}

/** Por el identificador de la campaña (la entidad sale de ella): para los servicios que solo conocen la iniciativa. */
export async function findBlockingSuspensionForInitiative(db: Db, initiativeId: number): Promise<BlockingSuspension | null> {
  const initiative = await db.initiative.findUnique({ where: { id: initiativeId }, select: { organizationId: true } });
  return initiative ? findBlockingSuspension(db, initiative.organizationId, initiativeId) : null;
}

/**
 * Filtros públicos (decisión 96): una entidad sale de la vista pública cuando está cerrada (`archivedAt`) o suspendida por un motivo que oculta la página; una
 * campaña, cuando lo está ella o su entidad. Se usan en todo lo que ve o paga una familia o un comercio.
 */
export const PUBLIC_ORGANIZATION_WHERE = {
  archivedAt: null,
  suspensions: { none: { liftedAt: null, initiativeId: null, hidesPublic: true } }
} satisfies Prisma.OrganizationWhereInput;

/**
 * Campañas, de entre `initiativeIds`, que tienen una suspensión activa, propia o de su entidad (aunque no oculte la ficha). El sello «Causa solidaria revisada
 * por KORUM» no se enseña en ellas: ni en el portal ni en el cartel (auditoría antifraude del 5.18a3, H6).
 */
export async function suspendedInitiativeIds(db: Db, initiativeIds: readonly number[]): Promise<Set<number>> {
  if (initiativeIds.length === 0) return new Set();
  const rows = await db.initiative.findMany({
    where: { id: { in: [...initiativeIds] }, OR: [{ suspensions: { some: { liftedAt: null } } }, { organization: { suspensions: { some: { liftedAt: null, initiativeId: null } } } }] },
    select: { id: true }
  });
  return new Set(rows.map((row) => row.id));
}

export const PUBLIC_INITIATIVE_WHERE = {
  suspensions: { none: { liftedAt: null, hidesPublic: true } }
} satisfies Prisma.InitiativeWhereInput;

/** Entidad sin una baja abierta: los cobros que solo meterían dinero nuevo en su bolsa (un patrocinio nuevo, una renovación) no se admiten mientras se va (auditoría financiera del 5.10d, H6). */
export const NOT_LEAVING_WHERE = { exits: { none: { status: { in: ['NOTICE', 'WINDING_DOWN', 'DOWNLOAD_WINDOW'] } } } } satisfies Prisma.OrganizationWhereInput;

/** ¿Puede una familia o un comercio ver y pagar esta campaña? (entidad no cerrada, ni ella ni su entidad ocultas por una suspensión). */
export async function initiativeIsPublic(db: Db, initiativeId: number): Promise<boolean> {
  const found = await db.initiative.count({ where: { id: initiativeId, ...PUBLIC_INITIATIVE_WHERE, organization: PUBLIC_ORGANIZATION_WHERE } });
  return found > 0;
}

/** Baja abierta (una por entidad): mientras exista no se publica nada nuevo. */
export async function findOpenExit(db: Db, organizationId: string) {
  return db.organizationExit.findFirst({
    where: { organizationId, status: { in: ['NOTICE', 'WINDING_DOWN', 'DOWNLOAD_WINDOW'] } },
    select: { id: true, status: true, origin: true, requestedAt: true, closureEffectiveAt: true, downloadStartsAt: true, downloadEndsAt: true }
  });
}
