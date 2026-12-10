import { tariffNoticeChanges } from '@/core/admin/tariff-notice';
import { noticeEntityTariffChange } from './tariff-notice.service';
import { findBlockingSuspension } from '@/repositories/entity-standing';
import { armRejection, disarmRejection, fixHasEffect, missingToGoal, planNegativeReturnFix, selfBoostCapCents, SelfBoostNotAllowedError, type NegativeReturnFixPlan } from '@/core/finance/self-boost';
import { assertVerifiedSuperadmin, revalidateActor, type VerifiedSuperadminActor } from '@/core/security/verified-actor';
import { inTransaction, type Db } from '@/lib/db';
import { loadBiSnapshot } from './bi-snapshot';

/**
 * Acciones del pop-up ejecutivo de una iniciativa (Sprints 5.2 y 5.21): armar o desarmar el Auto-Impulso y corregir tarifas. Exigen el Super-Admin verificado
 * (TOTP de hace menos de 10 minutos) y se repiten sin efecto si ya no proceden.
 */

export interface SelfBoostArmResult {
  initiativeId: number;
  armed: boolean;
  /** Tope de la bonificación de la campaña (decisión 81) y lo que falta ahora: la pantalla los enseña al confirmar. */
  capCents: number;
  gapCents: number;
}

const ARM_SELECT = {
  organizationId: true,
  format: true,
  status: true,
  closesAt: true,
  goalCents: true,
  raisedCents: true,
  bracketFeeCents: true,
  gatewayFeeCents: true,
  gatewayVatOnTop: true,
  absorbsGatewayCostByKorum: true,
  selfBoostArmedAt: true,
  organization: { select: { archivedAt: true } }
} as const;

/** Bloquea la fila de la campaña antes de leerla: un cobro, la tarea de vencimiento o este mismo botón a la vez se ordenan. */
async function lockForBoost(tx: Db, initiativeId: number) {
  await tx.initiative.updateMany({ where: { id: initiativeId }, data: { ticketsHeld: { increment: 0 } } });
  const initiative = await tx.initiative.findUnique({ where: { id: initiativeId }, select: ARM_SELECT });
  if (!initiative) throw new SelfBoostNotAllowedError(initiativeId, 'NOT_FOUND', 'no existe');
  return initiative;
}

/**
 * Arma el Auto-Impulso de una campaña con presupuesto que recauda (Sprint 5.21, decisión 239): **en silencio**, sin aviso a nadie ni nada en la ficha ni en el
 * panel de la entidad, para no frenar las aportaciones. No mueve dinero: al cerrar la campaña en su fecha, la tarea de vencimiento mira lo que falta y, si cabe en
 * el tope (decisión 81), la completa con la bonificación comercial de KORUM sobre su comisión. Como el tope impide que KORUM pierda dinero con PAYCOMET, no
 * hace falta aceptar ninguna pérdida (desaparece «aceptando la pérdida»). Una campaña con 🚨 se corrige por sus precios: no se arma. Ni en una entidad
 * archivada o suspendida, ni en una campaña suspendida.
 */
export async function armSelfBoost(db: Db, actor: VerifiedSuperadminActor, initiativeId: number, now: Date = new Date()): Promise<SelfBoostArmResult> {
  assertVerifiedSuperadmin(actor, 'selfboost.arm', now);
  // El 🚨 sale del BI, que lee mucho: fuera de la transacción, como la tabla. Lo demás se comprueba dentro, con la fila bloqueada.
  const biRow = (await loadBiSnapshot(db, {})).initiatives.find((row) => row.id === initiativeId);
  if (biRow?.isNegativeReturnAlert) throw new SelfBoostNotAllowedError(initiativeId, 'NEGATIVE_RETURN', 'tiene retorno negativo y se corrige por sus precios');
  return inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'selfboost.arm', now);
    const initiative = await lockForBoost(tx, initiativeId);
    if (initiative.organization.archivedAt !== null) throw new SelfBoostNotAllowedError(initiativeId, 'ORG_ARCHIVED', 'la entidad está archivada');
    const rejection = armRejection(initiative, now);
    if (rejection !== null) throw new SelfBoostNotAllowedError(initiativeId, rejection, rejection);
    if (await findBlockingSuspension(tx, initiative.organizationId, initiativeId)) throw new SelfBoostNotAllowedError(initiativeId, 'SUSPENDED', 'la entidad o la campaña están suspendidas');
    const { count } = await tx.initiative.updateMany({ where: { id: initiativeId, status: 'FUNDRAISING', selfBoostArmedAt: null }, data: { selfBoostArmedAt: now, selfBoostArmedById: actor.userId } });
    if (count !== 1) throw new SelfBoostNotAllowedError(initiativeId, 'ALREADY_ARMED', 'ya está armado');
    const capCents = selfBoostCapCents(initiative);
    const gapCents = missingToGoal(initiative.goalCents, initiative.raisedCents);
    await tx.auditLog.create({
      data: { actorType: 'USER', actorUserId: actor.userId, organizationId: initiative.organizationId, action: 'selfboost.armed', targetType: 'Initiative', targetId: String(initiativeId), metadataJson: { capCents, gapCents } }
    });
    return { initiativeId, armed: true, capCents, gapCents };
  });
}

/** Desarma el Auto-Impulso mientras la campaña recaude (hasta que la tarea de vencimiento la cierra). También en silencio. */
export async function disarmSelfBoost(db: Db, actor: VerifiedSuperadminActor, initiativeId: number, now: Date = new Date()): Promise<SelfBoostArmResult> {
  assertVerifiedSuperadmin(actor, 'selfboost.disarm', now);
  return inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'selfboost.disarm', now);
    const initiative = await lockForBoost(tx, initiativeId);
    const rejection = disarmRejection(initiative, now);
    if (rejection !== null) throw new SelfBoostNotAllowedError(initiativeId, rejection, rejection);
    const { count } = await tx.initiative.updateMany({ where: { id: initiativeId, status: 'FUNDRAISING', selfBoostArmedAt: { not: null } }, data: { selfBoostArmedAt: null, selfBoostArmedById: null } });
    if (count !== 1) throw new SelfBoostNotAllowedError(initiativeId, 'NOT_ARMED', 'no está armado');
    const capCents = selfBoostCapCents(initiative);
    const gapCents = missingToGoal(initiative.goalCents, initiative.raisedCents);
    await tx.auditLog.create({
      data: { actorType: 'USER', actorUserId: actor.userId, organizationId: initiative.organizationId, action: 'selfboost.disarmed', targetType: 'Initiative', targetId: String(initiativeId), metadataJson: { capCents, gapCents } }
    });
    return { initiativeId, armed: false, capCents, gapCents };
  });
}

export class TariffFixNotNeededError extends Error {
  constructor(readonly initiativeId: number) {
    super(`La iniciativa ${initiativeId} no tiene tarifas que corregir sin tocar lo ya prometido.`);
    this.name = 'TariffFixNotNeededError';
  }
}

/** Qué cambiaría el botón para esta iniciativa, sin cambiar nada (lo usa la ficha para ofrecerlo o explicar por qué no). */
export async function previewNegativeReturnFix(db: Db, initiativeId: number): Promise<NegativeReturnFixPlan | null> {
  const initiative = await db.initiative.findUnique({
    where: { id: initiativeId },
    select: {
      status: true,
      absorbsGatewayCostByKorum: true,
      ticketSubtype: true,
      format: true,
      organizationId: true,
      organization: { select: { customRules: true, fullIntegrityCheckCents: true, ticketFeeFixedCents: true, ticketFeeBps: true, voucherFeeFixedCents: true, voucherFeeBps: true } }
    }
  });
  if (!initiative) return null;
  const global = await db.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' }, select: { fullIntegrityCheckCents: true, ticketFeeFixedCents: true, ticketFeeBps: true, voucherFeeFixedCents: true, voucherFeeBps: true } });
  return planNegativeReturnFix(initiative, initiative.organization, global);
}

/**
 * Corrige el retorno negativo en 1 clic, solo con lo que no se había prometido (decisión del promotor, 2026-11-11): sube a los valores globales las
 * tarifas propias de la entidad que están por debajo (para sus próximas campañas).
 * Una campaña ya publicada no se toca. Lo que cambia queda en la auditoría con su antes y su después.
 */
export async function fixNegativeReturnTariff(db: Db, actor: VerifiedSuperadminActor, initiativeId: number, now: Date = new Date()): Promise<NegativeReturnFixPlan> {
  assertVerifiedSuperadmin(actor, 'tariff.fix_negative_return', now);
  // Solo una iniciativa con retorno negativo (🚨) cuyo negativo NO se explica por lo ya gastado (Auto-Impulso, contracargos) ni por lo que KORUM asume a propósito
  // de la pasarela (la cuota de IVA, decisión 165, y la pasarela cubierta, decisión 174) tiene algo que corregir: subir las tarifas no arregla ninguna de las dos cosas, y la pantalla tampoco ofrece el botón en ese
  // caso (auditoría financiera del 5.2, H1).
  const row = (await loadBiSnapshot(db, {})).initiatives.find((candidate) => candidate.id === initiativeId);
  if (!row?.tariffFixApplies) throw new TariffFixNotNeededError(initiativeId);
  return inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'tariff.fix_negative_return', now);
    const initiative = await tx.initiative.findUnique({ where: { id: initiativeId }, select: { organizationId: true } });
    if (!initiative) throw new TariffFixNotNeededError(initiativeId);
    // Las dos filas se bloquean antes de decidir, en el mismo orden que el resto (iniciativa y luego entidad).
    await tx.initiative.updateMany({ where: { id: initiativeId }, data: { updatedAt: now } });
    await tx.organization.updateMany({ where: { id: initiative.organizationId }, data: { updatedAt: now } });
    const plan = await previewNegativeReturnFix(tx, initiativeId);
    if (!plan || !fixHasEffect(plan)) throw new TariffFixNotNeededError(initiativeId);
    const before = await tx.organization.findUniqueOrThrow({ where: { id: initiative.organizationId }, select: { fullIntegrityCheckCents: true, ticketFeeFixedCents: true, ticketFeeBps: true, voucherFeeFixedCents: true, voucherFeeBps: true } });
    if (Object.keys(plan.organization).length > 0) await tx.organization.update({ where: { id: initiative.organizationId }, data: plan.organization });
    // Es un cambio de las tarifas propias de la entidad (decisión 145, Sprint 5.18): queda su fecha y le llega el aviso, como desde la ficha 360º.
    const emailsQueued = await noticeEntityTariffChange(tx, initiative.organizationId, tariffNoticeChanges(before, { ...before, ...plan.organization }), now);
    await tx.auditLog.create({
      data: {
        actorType: 'USER',
        actorUserId: actor.userId,
        organizationId: initiative.organizationId,
        action: 'tariff.negative_return_fixed',
        targetType: 'Initiative',
        targetId: String(initiativeId),
        metadataJson: { organizationBefore: before, organizationChanges: plan.organization, publishedLeftUntouched: plan.publishedLeftUntouched, emailsQueued }
      }
    });
    return plan;
  });
}
