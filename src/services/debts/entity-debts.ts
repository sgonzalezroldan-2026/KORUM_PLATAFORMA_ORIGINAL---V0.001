import { DEFAULT_DEBT_RULES, debtCollection, debtDueAt, debtFullCollectionBaseAt, ownDebtRules, type DebtCollection, type DebtRules, type OutstandingDebt } from '@/core/finance/entity-debt-rules';
import { OPEN_EXIT_STATUSES } from '@/core/entity/standing-rules';
import type { DebtCollectionInput } from '@/core/payouts/campaign-payout-rules';
import type { EntityBreachKind, EntityBreachReason, EntityDebtOrigin } from '@/generated/prisma/enums';
import type { Db } from '@/lib/db';
import { hasDebtSuspension } from '@/repositories/entity-standing';
import { queueDebtNotice } from './debt-notices';

/**
 * Las deudas de la entidad con KORUM en la base (Sprint 5.20c, decisiones 190 a 194): sus umbrales, las vivas de una entidad, su nacimiento y lo que se
 * descuenta de una liquidación. Las cuentas, en `src/core/finance/entity-debt-rules.ts`.
 */

const RULE_COLUMNS = { debtTermDays: true, debtFullCollectionDays: true, debtSmallCents: true, debtInTermBps: true, debtOverdueBps: true } as const;

/** Los umbrales generales, los del motor de reglas. */
export async function loadGlobalDebtRules(db: Db): Promise<DebtRules> {
  const config = await db.globalConfig.findUnique({ where: { id: 'GLOBAL' }, select: RULE_COLUMNS });
  if (!config) return DEFAULT_DEBT_RULES;
  return { termDays: config.debtTermDays, fullCollectionDays: config.debtFullCollectionDays, smallCents: config.debtSmallCents, inTermBps: config.debtInTermBps, overdueBps: config.debtOverdueBps };
}

/**
 * Los umbrales que valen para una entidad (decisiones 205 y 209): los suyos, si el Super-Admin le ha fijado unos en su ficha 360º (en bloque: los cinco o
 * ninguno), o los del motor de reglas.
 */
export async function loadDebtRules(db: Db, organizationId: string): Promise<DebtRules> {
  const own = ownDebtRules(await db.organization.findUniqueOrThrow({ where: { id: organizationId }, select: RULE_COLUMNS }));
  return own ?? loadGlobalDebtRules(db);
}

/**
 * ¿Tiene la entidad alguna deuda vencida, sin saldar y sin desbloquear? Con una sola, no publica nada nuevo ni envía campañas a la revisión al 0 % (decisión 192);
 * lo que ya está en marcha sigue y los borradores se guardan. Se levanta al pagar toda la deuda vencida, al ampliar su plazo o si el Super-Admin la desbloquea.
 */
export async function hasOverdueDebt(db: Db, organizationId: string, now: Date): Promise<boolean> {
  return (await db.entityDebt.count({ where: { organizationId, settledAt: null, publishBlockLiftedAt: null, dueAt: { lt: now } } })) > 0;
}

const OUTSTANDING_SELECT = { id: true, origin: true, outstandingCents: true, noticeAt: true, originalDueAt: true, originalFullCollectionAt: true, dueAt: true } as const;

/** Las deudas sin saldar de una entidad, de la más antigua a la más nueva. */
export async function outstandingDebtsOf(db: Db, organizationId: string): Promise<OutstandingDebt[]> {
  return db.entityDebt.findMany({ where: { organizationId, settledAt: null }, orderBy: [{ noticeAt: 'asc' }, { id: 'asc' }], select: OUTSTANDING_SELECT });
}

/**
 * Bloquea las deudas vivas de la entidad antes de leerlas, dentro de la transacción de quien aprueba una liquidación (después de bloquear la iniciativa): dos
 * liquidaciones de la misma entidad no descuentan a la vez la misma deuda; la segunda espera y, con la deuda ya bajada, sus cifras dejan de cuadrar.
 */
export async function lockOutstandingDebts(tx: Db, organizationId: string, now: Date): Promise<void> {
  await tx.entityDebt.updateMany({ where: { organizationId, settledAt: null }, data: { updatedAt: now } });
}

/**
 * Lo que necesitan las cifras de una liquidación para descontar las deudas: las vivas, los umbrales, el momento y si se descuenta toda la deuda que quepa: porque
 * la entidad lo pidió («descontad toda la deuda», decisión 202), porque está suspendida por una deuda vencida (decisión 207) o porque se va (decisión 215).
 */
export async function debtInputFor(db: Db, organizationId: string, now: Date): Promise<DebtCollectionInput> {
  // Una detrás de otra: dentro de una transacción solo hay una conexión.
  const debts = await outstandingDebtsOf(db, organizationId);
  const organization = await db.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { debtFullDeductionAt: true, ...RULE_COLUMNS } });
  const rules = ownDebtRules(organization) ?? (await loadGlobalDebtRules(db));
  // Suspendida por una deuda vencida, cada liquidación descuenta primero toda la deuda que quepa, la haya pedido o no (decisión 207). Con la suspensión aún puesta
  // pero sin ninguna deuda vencida (KORUM amplió su plazo o la rebajó), ya no es «por la deuda»: se descuenta por etapas, como siempre.
  const overdue = debts.some((debt) => debt.dueAt.getTime() < now.getTime());
  const suspendedForDebt = overdue && (await hasDebtSuspension(db, organizationId));
  // Con la baja pedida o el cierre anunciado, no habrá más liquidaciones de las que cobrarla: cada una descuenta toda la deuda que quepa (decisión 215).
  const leaving = debts.length > 0 && (await isLeaving(db, organizationId));
  return { debts, rules, now, fullDeduction: organization.debtFullDeductionAt !== null || suspendedForDebt || leaving, suspendedForDebt };
}

/** ¿Se va la entidad? Una baja pedida por ella o un cierre anunciado por KORUM, aún abiertos (decisión 215). */
export async function isLeaving(db: Db, organizationId: string): Promise<boolean> {
  return (await db.organizationExit.count({ where: { organizationId, status: { in: [...OPEN_EXIT_STATUSES] } } })) > 0;
}

/**
 * ¿Cambiaría pedir o anular la baja lo que se descuenta de una liquidación ya pedida? Solo si la entidad debe algo y hoy se descuenta por etapas (sin
 * «descontad toda la deuda» ni la suspensión por deuda vencida): entonces la baja pasa a descontarla entera y lo firmado dejaría de valer (decisión 215).
 */
export async function exitChangesDebtCollection(db: Db, organizationId: string, now: Date): Promise<boolean> {
  const debts = await outstandingDebtsOf(db, organizationId);
  if (debts.length === 0) return false;
  const organization = await db.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { debtFullDeductionAt: true } });
  if (organization.debtFullDeductionAt !== null) return false;
  const overdue = debts.some((debt) => debt.dueAt.getTime() < now.getTime());
  return !(overdue && (await hasDebtSuspension(db, organizationId)));
}

/**
 * Lo que descuenta para las deudas una liquidación del Fondo de actividades que saca `amountCents` (Sprint 5.20c2b, decisión 191 en el Fondo): con los mismos
 * umbrales, etapas y «Descontad toda la deuda» que una de campaña. En el Fondo no hay comisión de KORUM: lo que recibiría la entidad es todo lo que sale.
 */
export async function fundDebtCollection(db: Db, organizationId: string, amountCents: number, now: Date): Promise<DebtCollection & { suspendedForDebt: boolean }> {
  const input = await debtInputFor(db, organizationId, now);
  return { ...debtCollection(amountCents, input.debts, input.now, input.rules, input.fullDeduction), suspendedForDebt: input.suspendedForDebt === true };
}

/** Lo que lleva una deuda por incumplimiento que pone el Super-Admin (Sprint 5.20c3, decisiones 196 y 213), que la base guarda y no deja cambiar. */
export interface BreachBirth {
  kind: EntityBreachKind;
  reason: EntityBreachReason;
  /** La explicación que recibe la entidad (sin datos personales: se comprueba al escribirla). */
  explanation: string;
  /** El tope de una campaña al 0 % con el dinero en otro destino (decisión 213); `null` en otro incumplimiento. */
  capCents: number | null;
}

export interface DebtBirth {
  organizationId: string;
  initiativeId: number;
  origin: EntityDebtOrigin;
  /** El cargo (Sprint 5.20b2), el caso de contracargo (Sprint 5.19b) o el asiento de la deuda por incumplimiento (Sprint 5.20c3) de donde sale. */
  sourceId: number;
  amountCents: number;
  /** Solo en una deuda por incumplimiento (`origin === 'BREACH'`). */
  breach?: BreachBirth;
}

/** De dónde sale, en las columnas de la deuda (la base exige una sola, la de su origen). */
function debtSourceOf(birth: DebtBirth) {
  switch (birth.origin) {
    case 'REFUND_CHARGE':
      return { entityRefundChargeId: birth.sourceId };
    case 'CHARGEBACK_CLAIM':
      return { chargebackCaseId: birth.sourceId };
    case 'BREACH': {
      if (!birth.breach) throw new TypeError('Una deuda por incumplimiento necesita su tipo, su motivo y su explicación.');
      const { kind, reason, explanation, capCents } = birth.breach;
      return { breachJournalId: birth.sourceId, breachKind: kind, breachReason: reason, breachExplanation: explanation, breachCapCents: capCents };
    }
  }
}

/**
 * Nace una deuda (decisión 190): su fila con el aviso de hoy y el plazo de los umbrales, el aviso a quienes firman y al email general de la entidad y su
 * auditoría, en la transacción de quien la crea (el cargo por las devoluciones o el cierre de un contracargo reclamado a la entidad). Sin importe no hay deuda.
 */
export async function createEntityDebtInTx(tx: Db, birth: DebtBirth, now: Date): Promise<{ id: number } | null> {
  if (birth.amountCents <= 0) return null;
  // Con los umbrales de la entidad de hoy: su plazo y su día del cobro entero quedan fijados en la deuda (decisión 209: un cambio vale para las nuevas).
  const rules = await loadDebtRules(tx, birth.organizationId);
  const dueAt = debtDueAt(now, rules);
  // El día del cobro entero se fija al nacer, con el motor de reglas de hoy (decisión 199); nunca antes del plazo. Si el motor lo pusiera en el plazo o antes
  // (sus reglas no lo dejan), un milisegundo después: el mismo día, así que `fullCollectionAt` lo deja en el plazo y no un día más tarde.
  const fullBase = debtFullCollectionBaseAt(now, rules);
  const originalFullCollectionAt = fullBase.getTime() > dueAt.getTime() ? fullBase : new Date(dueAt.getTime() + 1);
  const source = debtSourceOf(birth);
  const debt = await tx.entityDebt.create({
    data: {
      ...source,
      organizationId: birth.organizationId,
      initiativeId: birth.initiativeId,
      origin: birth.origin,
      originalCents: birth.amountCents,
      outstandingCents: birth.amountCents,
      noticeAt: now,
      dueAt,
      // La base lo vuelve a poner igual al plazo: es el plazo con el que nace.
      originalDueAt: dueAt,
      originalFullCollectionAt,
      createdAt: now
    },
    select: { id: true, noticeAt: true, dueAt: true }
  });
  await queueDebtNotice(
    tx,
    { id: debt.id, organizationId: birth.organizationId, initiativeId: birth.initiativeId, origin: birth.origin, outstandingCents: birth.amountCents, noticeAt: debt.noticeAt, dueAt, publishBlockLiftedAt: null },
    { kind: 'CREATED', key: `debt:${debt.id}:created` },
    birth.breach ? { kind: birth.breach.kind, explanation: birth.breach.explanation } : undefined
  );
  await tx.auditLog.create({
    data: {
      actorType: 'SYSTEM',
      organizationId: birth.organizationId,
      action: 'entity_debt.created',
      targetType: 'EntityDebt',
      targetId: String(debt.id),
      metadataJson: {
        origin: birth.origin,
        sourceId: birth.sourceId,
        initiativeId: birth.initiativeId,
        amountCents: birth.amountCents,
        dueAt: dueAt.toISOString(),
        ...(birth.breach ? { breachKind: birth.breach.kind, breachReason: birth.breach.reason } : {})
      }
    }
  });
  return { id: debt.id };
}

/**
 * Lo que una liquidación aprobada descuenta de cada deuda (decisión 191): un movimiento por deuda, con el asiento de la aprobación, que la base suma para
 * bajar lo pendiente (y no deja pasar de lo que la liquidación dice que descuenta). La liquidación es de una campaña (`payoutId`) o, desde el Sprint 5.20c2b,
 * del Fondo de actividades (`fundPayoutId`).
 */
export async function recordPayoutCollectionsInTx(
  tx: Db,
  input: { organizationId: string; source: { payoutId: number } | { fundPayoutId: number }; journalId: number; collection: DebtCollection }
): Promise<void> {
  if (input.collection.allocations.length === 0) return;
  await tx.entityDebtMovement.createMany({
    data: input.collection.allocations.map((allocation) => ({
      debtId: allocation.debtId,
      organizationId: input.organizationId,
      kind: 'PAYOUT_COLLECTION' as const,
      amountCents: allocation.cents,
      journalId: input.journalId,
      ...input.source
    }))
  });
}
