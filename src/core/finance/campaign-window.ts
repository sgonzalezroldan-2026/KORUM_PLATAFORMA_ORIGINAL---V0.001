import { inTransaction, type Db } from '@/lib/db';
import { reserveInitiativeQuotas } from './quota-reservation';
import { recordStatusChange } from '@/services/audit/status-change-audit';
import { hasOverdueDebt } from '@/services/debts/entity-debts';

/**
 * Ventana de 90 días de Paycomet y duración de las campañas (Regla 02 §4): solo se puede repartir un cobro durante los 90 días
 * siguientes a ese cobro, así que las campañas duran como máximo `maxCampaignDays` (60 por defecto, nunca más de 75).
 */

export const SPLIT_WINDOW_DAYS = 90;
export const SPLIT_WINDOW_WARNING_DAYS = 15;
export const MAX_CAMPAIGN_DAYS_LIMIT = 75;
const DAY_MS = 86_400_000;

export class CampaignDurationError extends Error {
  readonly maxDays: number;
  readonly requestedDays: number;

  constructor(requestedDays: number, maxDays: number) {
    super(`La campaña duraría ${requestedDays} días y el máximo son ${maxDays}: elige una fecha de cierre anterior.`);
    this.name = 'CampaignDurationError';
    this.requestedDays = requestedDays;
    this.maxDays = maxDays;
  }
}

export class InitiativeNotPublishableError extends Error {
  constructor(initiativeId: number, reason: string) {
    super(`La iniciativa ${initiativeId} no se puede publicar: ${reason}.`);
    this.name = 'InitiativeNotPublishableError';
  }
}

/** La meta de la campaña ya no es la que aceptó quien publica: alguien la cambió entre medias. No se publica una cifra distinta de la aceptada. */
export class PublishGoalChangedError extends Error {
  constructor(initiativeId: number) {
    super(`La meta de la iniciativa ${initiativeId} ha cambiado mientras se publicaba.`);
    this.name = 'PublishGoalChangedError';
  }
}

/** La entidad tiene una deuda con KORUM vencida (Sprint 5.20c, decisión 192): no publica nada nuevo hasta pagarla, o hasta que KORUM amplíe el plazo o la desbloquee. */
export class EntityDebtOverdueError extends Error {
  constructor(initiativeId: number) {
    super(`La iniciativa ${initiativeId} no se puede publicar: la entidad tiene una deuda vencida con KORUM.`);
    this.name = 'EntityDebtOverdueError';
  }
}

export class SplitWindowExpiredError extends Error {
  readonly missingCents: number;

  constructor(missingCents: number) {
    super(`Faltan ${missingCents} céntimos por repartir: los cobros de esta iniciativa que siguen dentro de la ventana de ${SPLIT_WINDOW_DAYS} días de Paycomet no alcanzan.`);
    this.name = 'SplitWindowExpiredError';
    this.missingCents = missingCents;
  }
}

/** Días de campaña contados desde la publicación, redondeando hacia arriba: un día empezado cuenta entero. */
export function campaignDays(publishedAt: Date, closesAt: Date): number {
  return Math.ceil((closesAt.getTime() - publishedAt.getTime()) / DAY_MS);
}

/** Lanza si la campaña dura más de lo permitido. El límite de 75 días no se puede subir ni desde el motor de reglas. */
export function assertCampaignDuration(publishedAt: Date, closesAt: Date, maxCampaignDays: number): void {
  const maxDays = Math.min(maxCampaignDays, MAX_CAMPAIGN_DAYS_LIMIT);
  const requestedDays = campaignDays(publishedAt, closesAt);
  if (requestedDays > maxDays) throw new CampaignDurationError(requestedDays, maxDays);
}

/** Estado de la ventana del primer cobro de una iniciativa sin liquidar (lo usa la tarea `SPLIT_WINDOW_GUARD`). */
export function evaluateSplitWindow(firstPayinAt: Date, now: Date): { daysElapsed: number; daysLeft: number; shouldWarn: boolean; expired: boolean } {
  const daysElapsed = Math.floor((now.getTime() - firstPayinAt.getTime()) / DAY_MS);
  const daysLeft = SPLIT_WINDOW_DAYS - daysElapsed;
  return { daysElapsed, daysLeft, shouldWarn: daysLeft <= SPLIT_WINDOW_WARNING_DAYS, expired: now.getTime() - firstPayinAt.getTime() > SPLIT_WINDOW_DAYS * DAY_MS };
}

export interface SplitCandidate {
  contributionId: number;
  totalChargedCents: number;
  chargedAt: Date;
}

export interface PlannedSplit {
  contributionId: number;
  amountCents: number;
}

/**
 * Reparte el neto de una liquidación entre los cobros de la iniciativa, porque Paycomet reparte cobro a cobro y cada uno con su propia
 * ventana. Empieza por los más antiguos, que son los primeros en caducar. Lanza si lo que queda dentro de la ventana no alcanza.
 */
export function planPayoutSplits(candidates: readonly SplitCandidate[], netCents: number, now: Date): PlannedSplit[] {
  const usable = candidates
    .filter((candidate) => candidate.totalChargedCents > 0 && (now.getTime() - candidate.chargedAt.getTime()) / DAY_MS <= SPLIT_WINDOW_DAYS)
    .sort((a, b) => a.chargedAt.getTime() - b.chargedAt.getTime() || a.contributionId - b.contributionId);
  const splits: PlannedSplit[] = [];
  let missing = netCents;
  for (const candidate of usable) {
    if (missing === 0) break;
    const amountCents = Math.min(candidate.totalChargedCents, missing);
    splits.push({ contributionId: candidate.contributionId, amountCents });
    missing -= amountCents;
  }
  if (missing > 0) throw new SplitWindowExpiredError(missing);
  return splits;
}

/**
 * Publica una campaña: comprueba la duración, reserva sus cupos y la pasa a `FUNDRAISING`, todo o nada. Repetirla no hace nada.
 * Con `expectedGoalCents` (el Estudio manda la meta que aceptó quien publica) la fila se bloquea **antes** de leer nada y solo si sigue valiendo esa meta: un
 * guardado a la vez espera su turno y ya no puede cambiar presupuesto ni cupos entre la comprobación y la reserva.
 */
export async function publishInitiative(db: Db, initiativeId: number, now: Date = new Date(), options: { expectedGoalCents?: number; actorUserId?: string } = {}): Promise<{ published: boolean }> {
  return inTransaction(db, async (tx) => {
    if (options.expectedGoalCents !== undefined) {
      const locked = await tx.initiative.updateMany({ where: { id: initiativeId, status: 'BUDGETING', goalCents: options.expectedGoalCents }, data: { updatedAt: now } });
      if (locked.count === 0) {
        const current = await tx.initiative.findUnique({ where: { id: initiativeId }, select: { status: true } });
        if (current?.status === 'BUDGETING') throw new PublishGoalChangedError(initiativeId);
      }
    }
    const initiative = await tx.initiative.findUniqueOrThrow({
      where: { id: initiativeId },
      select: { organizationId: true, status: true, closesAt: true, goalCents: true, stage: true, organization: { select: { kybStatus: true } } }
    });
    if (initiative.status === 'FUNDRAISING') return { published: false };
    if (initiative.status !== 'BUDGETING') throw new InitiativeNotPublishableError(initiativeId, `está en estado ${initiative.status}`);
    // Una campaña cobra dinero de familias: sin meta no hay qué cobrar (una idea convertida nace con meta 0), sin curso beneficiario no se sabe a quién
    // sirve y sin los documentos del titular verificados el dinero no se podría liquidar después (PRD §4, `BUDGETING ──publicar (KYB verificado)──► FUNDRAISING`).
    if (initiative.goalCents <= 0) throw new InitiativeNotPublishableError(initiativeId, 'no tiene meta: falta el presupuesto');
    if (initiative.stage.trim() === '') throw new InitiativeNotPublishableError(initiativeId, 'falta indicar a quién beneficia');
    if (initiative.organization.kybStatus !== 'VERIFIED') throw new InitiativeNotPublishableError(initiativeId, 'los documentos del titular aún no están verificados');
    if (initiative.closesAt.getTime() <= now.getTime()) throw new InitiativeNotPublishableError(initiativeId, 'su fecha de cierre ya ha pasado');
    const config = await tx.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' }, select: { maxCampaignDays: true } });
    assertCampaignDuration(now, initiative.closesAt, config.maxCampaignDays);

    await reserveInitiativeQuotas(tx, initiativeId, now);
    // Reservar los cupos ha bloqueado la fila de la entidad: una baja o una suspensión que se confirmen a la vez ya se ven aquí (Sprint 5.10d). Con la baja pedida (o un
    // cierre anunciado por KORUM) no se publica nada nuevo (condiciones §15.1), ni con la entidad o la campaña suspendidas (§15.2).
    const leaving = await tx.organizationExit.count({ where: { organizationId: initiative.organizationId, status: { in: ['NOTICE', 'WINDING_DOWN', 'DOWNLOAD_WINDOW'] } } });
    if (leaving > 0) throw new InitiativeNotPublishableError(initiativeId, 'la entidad ha pedido la baja');
    const suspended = await tx.organizationSuspension.count({ where: { organizationId: initiative.organizationId, liftedAt: null, OR: [{ initiativeId: null }, { initiativeId }] } });
    if (suspended > 0) throw new InitiativeNotPublishableError(initiativeId, 'la entidad o la campaña están suspendidas');
    // Ni con una deuda con KORUM vencida y sin desbloquear (Sprint 5.20c, decisión 192). También cuando se publica sola una campaña al 0 % tras su revisión.
    if (await hasOverdueDebt(tx, initiative.organizationId, now)) throw new EntityDebtOverdueError(initiativeId);
    // Una taquilla o venta de vales sale con sus Gastos de gestión digital guardados (Sprint 5.18, decisión 87): el Estudio los escribió con lo aceptado y, si llega sin
    // ellos por otro camino, la base de datos los toma de la entidad en este mismo cambio de estado (`Initiative_digital_fee_locked`) y ya no deja cambiarlos.
    const { count } = await tx.initiative.updateMany({ where: { id: initiativeId, status: 'BUDGETING' }, data: { status: 'FUNDRAISING', stepIndex: 4 } });
    if (count === 0) throw new InitiativeNotPublishableError(initiativeId, 'ha cambiado de estado mientras se publicaba');
    await recordStatusChange(tx, { initiativeId, organizationId: initiative.organizationId, from: 'BUDGETING', to: 'FUNDRAISING', reason: 'PUBLISHED', actorUserId: options.actorUserId });
    return { published: true };
  });
}
