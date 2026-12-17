import { OPEN_EXIT_STATUSES } from '@/core/entity/standing-rules';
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

/** Suspendida entera (una suspensión de toda la entidad sin levantar, por el motivo que sea): una baja pedida por ella espera y no hace aportaciones (decisión 104). */
export async function hasEntityWideSuspension(db: Db, organizationId: string): Promise<boolean> {
  return (await db.organizationSuspension.count({ where: { organizationId, initiativeId: null, liftedAt: null } })) > 0;
}

/**
 * ¿Tiene la entidad una suspensión de toda ella por una deuda vencida? Mientras dure, cada liquidación suya (de campaña o del Fondo, firmada o automática)
 * descuenta primero toda la deuda que quepa, como si hubiera pedido «Descontad toda la deuda» (decisión 207).
 */
export async function hasDebtSuspension(db: Db, organizationId: string): Promise<boolean> {
  return (await db.organizationSuspension.count({ where: { organizationId, initiativeId: null, reason: 'OVERDUE_DEBT', liftedAt: null } })) > 0;
}

/**
 * ¿Es solo una deuda vencida lo que hoy impide liquidar (decisión 207)? Todas las suspensiones activas que alcanzan a esa liquidación y no la han liberado son de
 * toda la entidad por `OVERDUE_DEBT`, y KORUM no ha anunciado su cierre (con el cierre anunciado, pagar la deuda no levantaría la suspensión). Entonces la entidad
 * puede pedir y firmar la liquidación, y la aprobación solo deja salir dinero hacia ella si esa misma liquidación salda la deuda y la suspensión se levanta.
 * Además tiene que quedar **alguna deuda vencida sin saldar** (el mismo criterio con el que se levanta la suspensión, `afterDebtsPaidInTx`): si ya no queda
 * ninguna (KORUM amplió su plazo o la rebajó), pagar no levantaría nada, la suspensión la levanta KORUM (condiciones §15.2) y vale lo de siempre: no se liquida
 * y el día 78 se devuelve.
 * `scope`: la campaña (con sus suspensiones y las de la entidad) o el Fondo de actividades (solo las de toda la entidad).
 * Una campaña al 0 % (la que declaró su destino) nunca paga deudas (decisión 211): pagar con ella no saldaría nada, así que con la entidad suspendida, también
 * solo por una deuda vencida, queda parada como con cualquier suspensión (la libera el Super-Admin o, sin decisión, se devuelve el día 78).
 */
export async function suspendedOnlyForDebt(db: Db, organizationId: string, scope: { initiativeId: number } | 'FUND', now: Date = new Date()): Promise<boolean> {
  const where = scope === 'FUND' ? { organizationId, liftedAt: null, initiativeId: null, fundRelease: { is: null } } : { organizationId, liftedAt: null, OR: [{ initiativeId: null }, { initiativeId: scope.initiativeId }] };
  const active = await db.organizationSuspension.findMany({ where, orderBy: { id: 'asc' }, select: { id: true, reason: true, initiativeId: true } });
  if (active.length === 0) return false;
  if (scope !== 'FUND') {
    const initiative = await db.initiative.findUnique({ where: { id: scope.initiativeId }, select: { exemptPurposeType: true } });
    if (initiative === null || initiative.exemptPurposeType !== null) return false;
  }
  for (const suspension of active) {
    if (suspension.reason === 'OVERDUE_DEBT' && suspension.initiativeId === null) continue;
    // Otra suspensión cuenta solo si no ha liberado esta campaña (decisión 97); en el Fondo ya vienen solo las que no lo han liberado (decisión 100).
    if (scope !== 'FUND' && (await suspensionReleasesPayout(db, suspension.id, scope.initiativeId))) continue;
    return false;
  }
  const closure = await db.organizationExit.findFirst({ where: { organizationId, origin: 'KORUM_CLOSURE', status: { in: [...OPEN_EXIT_STATUSES] } }, select: { id: true } });
  if (closure !== null) return false;
  return hasUnsettledOverdueDebt(db, organizationId, now);
}

/**
 * Si a la entidad le queda alguna deuda vencida sin saldar: el criterio de la suspensión por deuda (ponerla, levantarla al pagar y liquidar solo por ella,
 * decisiones 206 y 207). No es el bloqueo de publicar (`hasOverdueDebt`), que además descarta las deudas cuyo bloqueo levantó el Super-Admin.
 */
export async function hasUnsettledOverdueDebt(db: Db, organizationId: string, now: Date): Promise<boolean> {
  return (await db.entityDebt.count({ where: { organizationId, settledAt: null, dueAt: { lt: now } } })) > 0;
}

/**
 * La suspensión que impide **pedir o firmar** la liquidación de esa campaña: la de `findPayoutBlockingSuspension`, salvo que sea solo por una deuda vencida
 * (decisión 207). Para enviar el dinero vale siempre la estricta, que comprueba el propio envío: lo aprobado no sale hacia una entidad suspendida.
 */
export async function findPayoutRequestBlockingSuspension(db: Db, organizationId: string, initiativeId: number, now: Date = new Date()): Promise<BlockingSuspension | null> {
  const blocking = await findPayoutBlockingSuspension(db, organizationId, initiativeId);
  if (!blocking) return null;
  return (await suspendedOnlyForDebt(db, organizationId, { initiativeId }, now)) ? null : blocking;
}

/** Lo mismo para pedir o firmar la liquidación del Fondo de actividades (decisión 207). */
export async function findFundRequestBlockingSuspension(db: Db, organizationId: string, now: Date = new Date()): Promise<BlockingSuspension | null> {
  const blocking = await findFundBlockingSuspension(db, organizationId);
  if (!blocking) return null;
  return (await suspendedOnlyForDebt(db, organizationId, 'FUND', now)) ? null : blocking;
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

/**
 * Entidades a las que se puede escribir un recordatorio (Sprint 5.25d, decisión del promotor): ni cerradas, ni suspendidas enteras, ni con una baja o un cierre
 * abiertos, ni con una deuda vencida (no pueden publicar, así que invitarlas a hacerlo sería un error).
 */
export const remindableOrganizationWhere = (now: Date) =>
  ({
    archivedAt: null,
    suspensions: { none: { liftedAt: null, initiativeId: null } },
    exits: { none: { status: { in: [...OPEN_EXIT_STATUSES] } } },
    entityDebts: { none: { settledAt: null, dueAt: { lt: now } } }
  }) satisfies Prisma.OrganizationWhereInput;

/** Baja abierta (una por entidad): mientras exista no se publica nada nuevo. */
export async function findOpenExit(db: Db, organizationId: string) {
  return db.organizationExit.findFirst({
    where: { organizationId, status: { in: ['NOTICE', 'WINDING_DOWN', 'DOWNLOAD_WINDOW'] } },
    select: { id: true, status: true, origin: true, requestedAt: true, closureEffectiveAt: true, downloadStartsAt: true, downloadEndsAt: true }
  });
}
