import { DEFAULT_DEBT_RULES, debtDueAt, debtFullCollectionBaseAt, type DebtCollection, type DebtRules, type OutstandingDebt } from '@/core/finance/entity-debt-rules';
import type { DebtCollectionInput } from '@/core/payouts/campaign-payout-rules';
import type { EntityDebtOrigin } from '@/generated/prisma/enums';
import type { Db } from '@/lib/db';
import { queueDebtNotice } from './debt-notices';

/**
 * Las deudas de la entidad con KORUM en la base (Sprint 5.20c, decisiones 190 a 194): sus umbrales, las vivas de una entidad, su nacimiento y lo que se
 * descuenta de una liquidación. Las cuentas, en `src/core/finance/entity-debt-rules.ts`.
 */

export async function loadDebtRules(db: Db): Promise<DebtRules> {
  const config = await db.globalConfig.findUnique({
    where: { id: 'GLOBAL' },
    select: { debtTermDays: true, debtFullCollectionDays: true, debtSmallCents: true, debtInTermBps: true, debtOverdueBps: true }
  });
  if (!config) return DEFAULT_DEBT_RULES;
  return { termDays: config.debtTermDays, fullCollectionDays: config.debtFullCollectionDays, smallCents: config.debtSmallCents, inTermBps: config.debtInTermBps, overdueBps: config.debtOverdueBps };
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
 * Lo que necesitan las cifras de una liquidación para descontar las deudas: las vivas, los umbrales, el momento y si la entidad pidió «descontad toda la deuda»
 * (decisión 202).
 */
export async function debtInputFor(db: Db, organizationId: string, now: Date): Promise<DebtCollectionInput> {
  const [debts, rules, organization] = await Promise.all([
    outstandingDebtsOf(db, organizationId),
    loadDebtRules(db),
    db.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { debtFullDeductionAt: true } })
  ]);
  return { debts, rules, now, fullDeduction: organization.debtFullDeductionAt !== null };
}

export interface DebtBirth {
  organizationId: string;
  initiativeId: number;
  origin: EntityDebtOrigin;
  /** El cargo (Sprint 5.20b2) o el caso de contracargo (Sprint 5.19b) de donde sale. */
  sourceId: number;
  amountCents: number;
}

/**
 * Nace una deuda (decisión 190): su fila con el aviso de hoy y el plazo de los umbrales, el aviso a quienes firman y al email general de la entidad y su
 * auditoría, en la transacción de quien la crea (el cargo por las devoluciones o el cierre de un contracargo reclamado a la entidad). Sin importe no hay deuda.
 */
export async function createEntityDebtInTx(tx: Db, birth: DebtBirth, now: Date): Promise<{ id: number } | null> {
  if (birth.amountCents <= 0) return null;
  const rules = await loadDebtRules(tx);
  const dueAt = debtDueAt(now, rules);
  // El día del cobro entero se fija al nacer, con el motor de reglas de hoy (decisión 199); nunca antes del plazo. Si el motor lo pusiera en el plazo o antes
  // (sus reglas no lo dejan), un milisegundo después: el mismo día, así que `fullCollectionAt` lo deja en el plazo y no un día más tarde.
  const fullBase = debtFullCollectionBaseAt(now, rules);
  const originalFullCollectionAt = fullBase.getTime() > dueAt.getTime() ? fullBase : new Date(dueAt.getTime() + 1);
  const source = birth.origin === 'REFUND_CHARGE' ? { entityRefundChargeId: birth.sourceId } : { chargebackCaseId: birth.sourceId };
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
    { kind: 'CREATED', key: `debt:${debt.id}:created` }
  );
  await tx.auditLog.create({
    data: {
      actorType: 'SYSTEM',
      organizationId: birth.organizationId,
      action: 'entity_debt.created',
      targetType: 'EntityDebt',
      targetId: String(debt.id),
      metadataJson: { origin: birth.origin, sourceId: birth.sourceId, initiativeId: birth.initiativeId, amountCents: birth.amountCents, dueAt: dueAt.toISOString() }
    }
  });
  return { id: debt.id };
}

/**
 * Lo que una liquidación aprobada descuenta de cada deuda (decisión 191): un movimiento por deuda, con el asiento de la aprobación, que la base suma para
 * bajar lo pendiente (y no deja pasar de lo que la liquidación dice que descuenta).
 */
export async function recordPayoutCollectionsInTx(tx: Db, input: { organizationId: string; payoutId: number; journalId: number; collection: DebtCollection }): Promise<void> {
  if (input.collection.allocations.length === 0) return;
  await tx.entityDebtMovement.createMany({
    data: input.collection.allocations.map((allocation) => ({
      debtId: allocation.debtId,
      organizationId: input.organizationId,
      kind: 'PAYOUT_COLLECTION' as const,
      amountCents: allocation.cents,
      journalId: input.journalId,
      payoutId: input.payoutId
    }))
  });
}
