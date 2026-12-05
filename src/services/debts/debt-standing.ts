import { OPEN_EXIT_STATUSES } from '@/core/entity/standing-rules';
import { lockOrganizationRow } from '@/core/finance/exemption-lots';
import type { Db } from '@/lib/db';
import { liftSuspensionInTx } from '@/services/admin/entity-standing.service';

/**
 * Lo que cambia cuando una entidad paga lo que debe (Sprint 5.20c2), desde su panel o descontado de una liquidación, en la misma transacción que el pago:
 *
 * - **«Descontad toda la deuda» (decisión 202):** sin nada pendiente, la marca se quita sola; una deuda nueva vuelve a descontarse por etapas.
 * - **Suspensión por una deuda vencida (decisión 206):** cuando este pago (o esta liquidación) baja una deuda que estaba vencida y ya no queda ninguna vencida
 *   sin pagar, la que KORUM puso por ella se levanta sola, con su aviso a quienes firman y su auditoría. Solo la de ese motivo, y no si KORUM ya ha anunciado el
 *   cierre de la entidad o el cierre está en curso (también en sus 30 días de descarga): entonces decide el Super-Admin. Un pago o una liquidación que no baja
 *   ninguna deuda vencida no la levanta: por ejemplo, si el Super-Admin amplió el plazo de la deuda vencida, la levanta él (o un pago posterior de otra deuda que
 *   ya esté vencida, si con él no queda ninguna).
 *
 * Se llama con las deudas de la entidad ya bloqueadas; la fila de la entidad se bloquea aquí, después (el mismo orden que una liquidación).
 */
export interface DebtsPaidEffects {
  fullDeductionCleared: boolean;
  liftedSuspensionIds: number[];
  /** Había una suspensión por deuda vencida que no se levantó sola porque KORUM ya anunció el cierre o lo tiene en curso. */
  suspensionKept: boolean;
}

/**
 * Sin nada pendiente, «Descontad toda la deuda» se quita sola (decisión 202). También cuando el Super-Admin rebaja o deja de reclamar lo último que se debía: la
 * marca vale hasta saldar la deuda, venga como venga, y una deuda nueva vuelve a descontarse por etapas.
 */
export async function clearFullDeductionIfSettledInTx(tx: Db, organizationId: string): Promise<boolean> {
  // Primero la fila de la entidad, la misma que bloquea quien pide la marca (`setDebtFullDeduction`): si la pide a la vez, o la ve ya saldada y no la pone, o la
  // pone antes y esta transacción, que espera aquí, la ve puesta y la quita. Nunca queda puesta sin nada que deber.
  await lockOrganizationRow(tx, organizationId);
  if ((await tx.entityDebt.count({ where: { organizationId, settledAt: null } })) > 0) return false;
  const { count } = await tx.organization.updateMany({ where: { id: organizationId, debtFullDeductionAt: { not: null } }, data: { debtFullDeductionAt: null, debtFullDeductionById: null } });
  if (count !== 1) return false;
  await tx.auditLog.create({ data: { actorType: 'SYSTEM', organizationId, action: 'entity_debt.full_deduction_cleared', targetType: 'Organization', targetId: organizationId, metadataJson: { reason: 'SETTLED' } } });
  return true;
}

/** `paidDebtIds`: las deudas que este pago o esta liquidación acaban de bajar. */
export async function afterDebtsPaidInTx(tx: Db, organizationId: string, now: Date, paidDebtIds: readonly number[]): Promise<DebtsPaidEffects> {
  const effects: DebtsPaidEffects = { fullDeductionCleared: await clearFullDeductionIfSettledInTx(tx, organizationId), liftedSuspensionIds: [], suspensionKept: false };
  // Solo se levanta porque se ha pagado lo vencido: lo que se acaba de bajar tiene que incluir una deuda vencida.
  const paidOverdue = paidDebtIds.length === 0 ? 0 : await tx.entityDebt.count({ where: { organizationId, id: { in: [...paidDebtIds] }, dueAt: { lt: now } } });
  if (paidOverdue === 0) return effects;
  const overdue = await tx.entityDebt.count({ where: { organizationId, settledAt: null, dueAt: { lt: now } } });
  if (overdue > 0) return effects;
  // La fila de la entidad ya está bloqueada (`clearFullDeductionIfSettledInTx`), antes de leer las suspensiones: si el Super-Admin levanta una a la vez, esta
  // lectura ya la ve levantada y no se intenta otra vez.
  const suspensions = await tx.organizationSuspension.findMany({
    where: { organizationId, reason: 'OVERDUE_DEBT', liftedAt: null },
    orderBy: { id: 'asc' },
    select: { id: true, organizationId: true, initiativeId: true, createdAt: true, initiative: { select: { title: true } } }
  });
  if (suspensions.length === 0) return effects;
  const closure = await tx.organizationExit.findFirst({ where: { organizationId, origin: 'KORUM_CLOSURE', status: { in: [...OPEN_EXIT_STATUSES] } }, select: { id: true } });
  if (closure) {
    effects.suspensionKept = true;
    await tx.auditLog.create({
      data: { actorType: 'SYSTEM', organizationId, action: 'entity_debt.suspension_kept', targetType: 'OrganizationExit', targetId: String(closure.id), metadataJson: { suspensionIds: suspensions.map((suspension) => suspension.id) } }
    });
    return effects;
  }
  for (const suspension of suspensions) {
    await liftSuspensionInTx(tx, suspension, { kind: 'DEBT_PAID' }, now);
    effects.liftedSuspensionIds.push(suspension.id);
  }
  return effects;
}
