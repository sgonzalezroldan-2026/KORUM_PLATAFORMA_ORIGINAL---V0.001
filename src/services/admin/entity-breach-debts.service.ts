import { invalidRuleFields } from '@/core/admin/global-rules';
import { breachAmountAllowed, breachDebtLines, breachDebtSchema, breachKindFor, exemptMisuseCapCents, imposedForCapCents } from '@/core/finance/entity-breach-debt-rules';
import { debtReference } from '@/core/finance/entity-debt-rules';
import { postJournal } from '@/core/finance/ledger.service';
import { bracketConfigFor, type BracketConfig } from '@/core/finance/tco.service';
import { assertVerifiedSuperadmin, revalidateActor, type VerifiedSuperadminActor } from '@/core/security/verified-actor';
import type { EntityBreachKind, EntityBreachReason, InitiativeFormat, InitiativeStatus } from '@/generated/prisma/enums';
import { inTransaction, type Db } from '@/lib/db';
import type { RequestMeta } from '@/repositories/tenant-guard';
import { writeAudit } from '@/services/audit/audit.service';
import { createEntityDebtInTx } from '@/services/debts/entity-debts';
import { issueEntityBreachInvoiceInTx } from '@/services/invoicing/entity-breach-invoice';
import type { InvoicingContext } from '@/services/payments/sponsor-fee-invoice';
import { auditWho } from './global-rules.service';

/**
 * Deuda por incumplimiento que pone el Super-Admin (Sprint 5.20c3, decisiones 196, 213 y 214; condiciones para entidades §6.1 y §7.6). Desde la ficha 360º de
 * la entidad, con el segundo factor reciente, un motivo de la lista, la cifra y una explicación que recibe la entidad (sin datos personales). El tipo sale del
 * motivo (`breachKindFor`, decisión 214). Nace con su asiento (`ENTITY_BREACH_DEBT`), su factura si es una comisión, su aviso y su auditoría, y después sigue
 * el camino de las demás deudas: plazo, recordatorios, cobro de las liquidaciones, bloqueo, pago desde el panel y los ajustes de «Deudas» (rebajarla o dejar de
 * reclamarla; nunca subirla). Las reglas, en `src/core/finance/entity-breach-debt-rules.ts`.
 *
 * - **Siempre de una iniciativa de la entidad que ya no recauda** (no en el Estudio ni recaudando): el incumplimiento se ve después.
 * - **Campaña al 0 % con el dinero en otro destino: la comisión que correspondía.** Solo una campaña que declaró su destino (`exemptPurposeType`) y ya se
 *   liquidó (`CLOSED`), y como mucho su comisión con las tarifas de hoy sobre lo recaudado menos lo que KORUM le sigue reclamando tras un contracargo de esa
 *   campaña (N80), menos lo ya puesto por ella (decisión 213). Se calcula con la fila de la iniciativa bloqueada: dos Super-Admin a la vez no pasan del tope.
 * - **Otro incumplimiento: una penalización** por los costes y daños que la explicación justifica, sin tope en el código (más allá de `BREACH_MAX_CENTS`).
 */

export type BreachDebtRejection = 'INVALID' | 'NOT_FOUND' | 'ARCHIVED' | 'NOT_ELIGIBLE' | 'NOT_EXEMPT' | 'OVER_CAP' | 'STALE';

export class BreachDebtError extends Error {
  constructor(
    readonly reason: BreachDebtRejection,
    readonly fields: string[] = []
  ) {
    super(`No se puede poner la deuda: ${reason}.`);
    this.name = 'BreachDebtError';
  }
}

/** Una iniciativa en el Estudio o recaudando no admite una deuda por incumplimiento: aún no ha pasado nada que reclamar. */
const NOT_ELIGIBLE_STATUSES: readonly InitiativeStatus[] = ['BUDGETING', 'FUNDRAISING'];
/** La campaña al 0 % con el dinero en otro destino: ya liquidada, porque el dinero salió hacia la entidad. */
const EXEMPT_MISUSE_STATUS: InitiativeStatus = 'CLOSED';
/** Cuántas iniciativas enseña el formulario: las más recientes. */
const CANDIDATES_LIMIT = 60;
/**
 * Las campañas al 0 % ya cerradas van todas, aunque sean antiguas: son las que llegan desde «Liquidaciones al 0 %» y son pocas (como mucho 3 por curso, decisión
 * 166). El tope solo protege la página.
 */
const EXEMPT_CANDIDATES_LIMIT = 300;
const CANDIDATE_SELECT = { id: true, title: true, status: true, format: true, raisedCents: true, exemptPurposeType: true } as const;

const BRACKET_SELECT = { bracketMode: true, t1MaxCents: true, t2MaxCents: true, t1Bps: true, t2Bps: true, t3Bps: true } as const;
const ORG_BRACKET_SELECT = { customRules: true, t1Bps: true, t2Bps: true, t3Bps: true } as const;

/** Los tramos que tiene hoy la entidad: los suyos, si los tiene, o los del motor de reglas (decisión 213). */
async function bracketOf(db: Db, organization: { customRules: boolean; t1Bps: number; t2Bps: number; t3Bps: number }): Promise<BracketConfig> {
  const global = await db.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' }, select: BRACKET_SELECT });
  return bracketConfigFor(global, organization);
}

/**
 * Bloquea la fila de la iniciativa sin cambiar su `updatedAt` (N80): la purga de las lecturas de la portería y la lista de la portería la leen, y una deuda no
 * cambia nada de la iniciativa. Escribe la misma fecha que tiene (Prisma solo pone la hora si no se le da una); si otra transacción la cambió entre la lectura y
 * el bloqueo, la condición ya no se cumple y se vuelve a leer. Devuelve `false` si la iniciativa no es de la entidad.
 */
async function lockInitiativeRow(tx: Db, initiativeId: number, organizationId: string): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const current = await tx.initiative.findFirst({ where: { id: initiativeId, organizationId }, select: { updatedAt: true } });
    if (!current) return false;
    const { count } = await tx.initiative.updateMany({ where: { id: initiativeId, organizationId, updatedAt: current.updatedAt }, data: { updatedAt: current.updatedAt } });
    if (count === 1) return true;
  }
  throw new BreachDebtError('STALE');
}

/**
 * Lo que KORUM sigue reclamando a la entidad tras un contracargo de cada campaña (N80, decisión 213 precisada por el promotor el 2026-12-08): lo reclamado al
 * cerrar el caso (la deuda que nació entonces) menos lo que el Super-Admin ya rebajó o dejó de reclamar desde «Deudas», salvo que una revisión le diera la
 * razón a la entidad (Sprint 5.20c3c). Eso la entidad ya lo devuelve, así que no cuenta para el tope; lo pagado sí sigue reclamado (KORUM lo cobró).
 * Desde el Sprint 5.20c3d (decisión 225) la deuda lleva también la comisión de PAYCOMET con su IVA, que no es dinero de la campaña: no cuenta, y lo rebajado o
 * dejado de reclamar se le quita primero a ella (como la rebaja, que perdona primero la comisión).
 */
async function standingClaimsByInitiative(db: Db, initiativeIds: readonly number[]): Promise<Map<number, number>> {
  if (initiativeIds.length === 0) return new Map();
  const debts = await db.entityDebt.findMany({
    where: { initiativeId: { in: [...initiativeIds] }, origin: 'CHARGEBACK_CLAIM', chargebackCase: { OR: [{ review: null }, { review: { outcome: 'UPHELD' } }] } },
    select: {
      initiativeId: true,
      originalCents: true,
      chargebackCase: { select: { claimFeeCents: true, claimFeeVatCents: true } },
      movements: { where: { kind: { in: ['FORGIVEN', 'WRITTEN_OFF'] } }, select: { amountCents: true } }
    }
  });
  const claimed = new Map<number, number>();
  for (const debt of debts) {
    const dropped = debt.movements.reduce((sum, movement) => sum + movement.amountCents, 0);
    const feeCents = (debt.chargebackCase?.claimFeeCents ?? 0) + (debt.chargebackCase?.claimFeeVatCents ?? 0);
    const moneyCents = Math.max(0, debt.originalCents - feeCents);
    claimed.set(debt.initiativeId, (claimed.get(debt.initiativeId) ?? 0) + Math.max(0, moneyCents - Math.max(0, dropped - feeCents)));
  }
  return claimed;
}

/** Lo ya puesto por una campaña al 0 % por ese motivo, menos lo perdonado (lo que se deja de reclamar sí cuenta), por iniciativa. */
async function imposedByInitiative(db: Db, initiativeIds: readonly number[]): Promise<Map<number, number>> {
  if (initiativeIds.length === 0) return new Map();
  const debts = await db.entityDebt.findMany({
    where: { initiativeId: { in: [...initiativeIds] }, origin: 'BREACH', breachReason: 'EXEMPT_PURPOSE_MISUSE' },
    select: { initiativeId: true, originalCents: true, movements: { where: { kind: 'FORGIVEN' }, select: { amountCents: true } } }
  });
  const grouped = new Map<number, { originalCents: number; forgivenCents: number }[]>();
  for (const debt of debts) {
    const list = grouped.get(debt.initiativeId) ?? [];
    list.push({ originalCents: debt.originalCents, forgivenCents: debt.movements.reduce((sum, movement) => sum + movement.amountCents, 0) });
    grouped.set(debt.initiativeId, list);
  }
  return new Map([...grouped].map(([id, list]) => [id, imposedForCapCents(list)]));
}

export interface BreachCandidate {
  initiativeId: number;
  title: string;
  status: InitiativeStatus;
  format: InitiativeFormat;
  raisedCents: number;
  /** Cuántas deudas por incumplimiento tiene ya: el formulario lo manda (`knownDebts`) para que un reintento no ponga otra igual. */
  breachDebts: number;
  /** Una campaña al 0 % ya liquidada: admite el motivo «dinero en otro destino», con su tope. */
  exemptMisuse: { commissionCents: number; imposedCents: number; capCents: number } | null;
}

/** Las iniciativas de la entidad en las que se puede poner una deuda por incumplimiento, de la más reciente a la más antigua, con el tope de las de al 0 %. */
export async function loadBreachCandidates(db: Db, organizationId: string): Promise<BreachCandidate[]> {
  const organization = await db.organization.findUnique({ where: { id: organizationId }, select: ORG_BRACKET_SELECT });
  if (!organization) return [];
  const recent = await db.initiative.findMany({ where: { organizationId, status: { notIn: [...NOT_ELIGIBLE_STATUSES] } }, orderBy: { id: 'desc' }, take: CANDIDATES_LIMIT, select: CANDIDATE_SELECT });
  const olderExempt = await db.initiative.findMany({
    where: { organizationId, status: EXEMPT_MISUSE_STATUS, exemptPurposeType: { not: null }, id: { notIn: recent.map((initiative) => initiative.id) } },
    orderBy: { id: 'desc' },
    take: EXEMPT_CANDIDATES_LIMIT,
    select: CANDIDATE_SELECT
  });
  const initiatives = [...recent, ...olderExempt].sort((left, right) => right.id - left.id);
  const exempt = initiatives.filter((initiative) => initiative.exemptPurposeType !== null && initiative.status === EXEMPT_MISUSE_STATUS);
  const bracket = exempt.length > 0 ? await bracketOf(db, organization) : null;
  const exemptIds = exempt.map((initiative) => initiative.id);
  const imposed = await imposedByInitiative(db, exemptIds);
  const claimed = await standingClaimsByInitiative(db, exemptIds);
  const counts = await db.entityDebt.groupBy({ by: ['initiativeId'], where: { initiativeId: { in: initiatives.map((initiative) => initiative.id) }, origin: 'BREACH' }, _count: { _all: true } });
  const breachDebts = new Map(counts.map((row) => [row.initiativeId, row._count._all]));
  return initiatives.map((initiative) => {
    const misuse = bracket && initiative.exemptPurposeType !== null && initiative.status === EXEMPT_MISUSE_STATUS;
    const alreadyImposedCents = imposed.get(initiative.id) ?? 0;
    return {
      initiativeId: initiative.id,
      title: initiative.title,
      status: initiative.status,
      format: initiative.format,
      raisedCents: initiative.raisedCents,
      breachDebts: breachDebts.get(initiative.id) ?? 0,
      exemptMisuse: misuse
        ? { ...exemptMisuseCapCents({ raisedCents: initiative.raisedCents, claimedCents: claimed.get(initiative.id) ?? 0, bracket, alreadyImposedCents }), imposedCents: alreadyImposedCents }
        : null
    };
  });
}

export interface BreachDebtOutcome {
  debtId: number;
  reference: string;
  amountCents: number;
  kind: EntityBreachKind;
  reason: EntityBreachReason;
  invoice: 'ISSUED' | 'PENDING' | 'NONE';
}

/**
 * Pone la deuda. `invoicing`: el emisor de las facturas, leído antes de abrir la transacción (necesita otra conexión); sin él, la comisión nace igual y su factura
 * queda pendiente (`INVOICE_PENDING`), que la tarea `INVOICE_SUBMIT` reintenta.
 */
export async function imposeBreachDebt(
  db: Db,
  actor: VerifiedSuperadminActor,
  organizationId: string,
  raw: unknown,
  now: Date = new Date(),
  meta?: RequestMeta,
  options: { invoicing?: InvoicingContext | undefined } = {}
): Promise<BreachDebtOutcome> {
  assertVerifiedSuperadmin(actor, 'debt.breach', now);
  const parsed = breachDebtSchema.safeParse(raw);
  if (!parsed.success) throw new BreachDebtError('INVALID', invalidRuleFields(parsed.error));
  const input = parsed.data;
  // Cada motivo, su tipo (decisión 214): no lo elige nadie, sale del motivo.
  const kind = breachKindFor(input.reason);
  return inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'debt.breach', now);
    // Orden único de bloqueos (Sprint 5.11b, P18.7): la iniciativa antes que la entidad, como la liquidación que se envía, el dinero de una suspensión y el cierre
    // de la tarea diaria (que bloquea todas las iniciativas de la entidad antes que su fila). Con la iniciativa bloqueada antes de leer lo ya puesto, dos deudas a
    // la vez por la misma campaña no pasan juntas del tope; sin cambiar su fecha (N80).
    if (!(await lockInitiativeRow(tx, input.initiativeId, organizationId))) {
      if ((await tx.organization.count({ where: { id: organizationId } })) === 0) throw new BreachDebtError('NOT_FOUND');
      throw new BreachDebtError('NOT_FOUND', ['initiativeId']);
    }
    // Después, la de la entidad, con el mismo bloqueo que el cierre: o el cierre espera a esta deuda y la ve, o esta espera al cierre y lo ve aquí (sin el error
    // sin traducir del trigger `EntityDebt_open_entity`).
    const { count: open } = await tx.organization.updateMany({ where: { id: organizationId, archivedAt: null }, data: { updatedAt: now } });
    // Una entidad cerrada ya no tiene liquidaciones de las que descontar ni panel desde el que pagar: lo que deba se reclama fuera de la plataforma.
    if (open === 0) throw new BreachDebtError((await tx.organization.count({ where: { id: organizationId } })) === 0 ? 'NOT_FOUND' : 'ARCHIVED');
    const organization = await tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: ORG_BRACKET_SELECT });
    const initiative = await tx.initiative.findUniqueOrThrow({ where: { id: input.initiativeId }, select: { id: true, title: true, status: true, raisedCents: true, exemptPurposeType: true } });
    if (NOT_ELIGIBLE_STATUSES.includes(initiative.status)) throw new BreachDebtError('NOT_ELIGIBLE', ['initiativeId']);
    // Con la iniciativa bloqueada: si ya tiene otra deuda que quien la pone no veía (otro Super-Admin, o el reintento de un envío que sí llegó), no se pone dos veces.
    if ((await tx.entityDebt.count({ where: { initiativeId: initiative.id, origin: 'BREACH' } })) !== input.knownDebts) throw new BreachDebtError('STALE');

    let capCents: number | null = null;
    if (input.reason === 'EXEMPT_PURPOSE_MISUSE') {
      if (initiative.exemptPurposeType === null || initiative.status !== EXEMPT_MISUSE_STATUS) throw new BreachDebtError('NOT_EXEMPT', ['reason']);
      const imposed = await imposedByInitiative(tx, [initiative.id]);
      const claimed = await standingClaimsByInitiative(tx, [initiative.id]);
      capCents = exemptMisuseCapCents({
        raisedCents: initiative.raisedCents,
        claimedCents: claimed.get(initiative.id) ?? 0,
        bracket: await bracketOf(tx, organization),
        alreadyImposedCents: imposed.get(initiative.id) ?? 0
      }).capCents;
    }
    if (!breachAmountAllowed(input.reason, input.amountCents, capCents)) throw new BreachDebtError('OVER_CAP', ['amountCents']);

    const { journal, created } = await postJournal(tx, {
      idempotencyKey: `entity-debt:breach:${initiative.id}:${now.getTime()}`,
      kind: 'ENTITY_BREACH_DEBT',
      description: `${kind === 'COMMISSION' ? 'Comisión que correspondía' : 'Penalización'} por incumplimiento · «${initiative.title}»`,
      organizationId,
      initiativeId: initiative.id,
      occurredAt: now,
      createdById: actor.userId,
      lines: breachDebtLines({ kind, organizationId, amountCents: input.amountCents })
    });
    // Dos deudas por la misma campaña en el mismo milisegundo compartirían la clave: la segunda no reutiliza el asiento de la primera.
    if (!created) throw new BreachDebtError('STALE');
    const debt = await createEntityDebtInTx(
      tx,
      {
        organizationId,
        initiativeId: initiative.id,
        origin: 'BREACH',
        sourceId: journal.id,
        amountCents: input.amountCents,
        breach: { kind, reason: input.reason, explanation: input.explanation, capCents }
      },
      now
    );
    if (!debt) throw new BreachDebtError('INVALID', ['amountCents']);
    const reference = debtReference(debt.id);
    const invoice =
      kind === 'COMMISSION'
        ? await issueEntityBreachInvoiceInTx(tx, { debtId: debt.id, reference, organizationId, initiativeTitle: initiative.title, amountCents: input.amountCents, invoicing: options.invoicing }, now)
        : 'NONE';
    await writeAudit(tx, {
      ...auditWho(actor, meta),
      organizationId,
      action: 'entity_debt.breach_imposed',
      targetType: 'EntityDebt',
      targetId: String(debt.id),
      metadata: { initiativeId: initiative.id, reason: input.reason, kind, amountCents: input.amountCents, capCents, journalId: journal.id, invoice, explanation: input.explanation }
    });
    return { debtId: debt.id, reference, amountCents: input.amountCents, kind, reason: input.reason, invoice };
  });
}
