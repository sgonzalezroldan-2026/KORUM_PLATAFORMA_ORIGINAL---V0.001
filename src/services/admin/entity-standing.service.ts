import {
  announceClosureSchema,
  blockedCopySchema,
  cancelClosureSchema,
  closureEffectiveAt,
  fundsDecisionSchema,
  fundReleaseSchema,
  liftSuspensionSchema,
  parseCorrectionDeadline,
  reasonFitsScope,
  shortNoticeFits,
  suspendSchema,
  suspensionHidesPublic
} from '@/core/entity/standing-rules';
import { resolveAlertsNotIn } from '@/core/jobs/ops-alerts';
import { assertVerifiedSuperadmin, revalidateActor, type VerifiedSuperadminActor } from '@/core/security/verified-actor';
import { inTransaction, isUniqueViolation, type Db } from '@/lib/db';
import { hasUnsettledOverdueDebt } from '@/repositories/entity-standing';
import { korumSupportEmail, queueStandingNotice } from '@/services/entity/standing-notices';
import { resumeSponsorDeadlines } from '@/services/sponsors/sponsor-deadline-resume';
import { coveringSuspensionIds, isReleasable, recordFundsDecision, refundSuspendedInitiativeInTx, REFUNDABLE_SUSPENDED_STATUSES, SETTLING_PAYOUT_STATUSES, staleReleaseWhere, SuspendedFundsError, undecidedUnder } from '@/services/entity/suspended-funds';

/**
 * Suspensión y cierre de una entidad por el Super-Admin, desde su ficha 360º (Sprint 5.10d, decisiones 56, 96, 97 y 99; condiciones para entidades §15.2). Todo
 * exige el Super-Admin verificado (TOTP de hace menos de 10 minutos), deja su anotación en la auditoría y avisa en el momento a quienes firman y al email general.
 *
 * - **Suspender** la entidad entera o una de sus campañas, con un motivo de la lista cerrada y los hechos. El motivo decide si la página deja de verse y de cobrar.
 * - **Levantar** la suspensión: todo vuelve a funcionar como antes; si había un cierre anunciado por esa suspensión, se anula.
 * - **Dinero de una campaña suspendida** cerca de los 90 días: devolverlo o dejar que la entidad lo liquide (con sus firmas y solo a su cuenta verificada).
 * - **Anunciar el cierre** de una entidad suspendida cuya causa no se corrige (30 días de aviso, salvo las tres excepciones) y **anularlo**.
 * - **Abrir la copia bloqueada** de una entidad cerrada, solo para una reclamación o una autoridad (contrato de encargo §14.5): vale 24 horas y queda anotada.
 */

export type StandingRejection =
  | 'INVALID'
  | 'NOT_FOUND'
  | 'ENTITY_CLOSED'
  | 'INITIATIVE_NOT_LIVE'
  | 'ALREADY_SUSPENDED'
  | 'NO_OVERDUE_DEBT'
  | 'NOT_SUSPENDED'
  | 'ALREADY_DECIDED'
  | 'NOT_IN_SCOPE'
  | 'NOT_REFUNDABLE'
  | 'NOT_RELEASABLE'
  | 'NO_FUND'
  | 'ALREADY_RELEASED'
  | 'ALREADY_SETTLED'
  | 'EXIT_OPEN'
  | 'SHORT_NOTICE_NOT_ALLOWED'
  | 'NO_CLOSURE'
  | 'NOT_CLOSED';

export class StandingRejectedError extends Error {
  constructor(
    readonly reason: StandingRejection,
    readonly fields: string[] = []
  ) {
    super(`No se puede cambiar la situación de la entidad: ${reason}.`);
    this.name = 'StandingRejectedError';
  }
}

const TERMINAL = new Set(['CLOSED', 'REFUNDED', 'CANCELLED']);

function parse<T>(schema: { safeParse: (value: unknown) => { success: true; data: T } | { success: false; error: { issues: Array<{ path: PropertyKey[] }> } } }, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new StandingRejectedError('INVALID', [...new Set(parsed.error.issues.map((issue) => String(issue.path[0] ?? '')))].filter(Boolean));
  return parsed.data;
}

const audit = (tx: Db, actor: VerifiedSuperadminActor, organizationId: string, action: string, targetType: string, targetId: string, metadata: Record<string, string | number | boolean | null>) =>
  tx.auditLog.create({ data: { actorType: 'USER', actorUserId: actor.userId, organizationId, action, targetType, targetId, metadataJson: metadata } });

/** Bloquea la fila de la entidad: dos decisiones a la vez sobre la misma entidad esperan su turno. */
async function lockOrganization(tx: Db, organizationId: string, now: Date) {
  const { count } = await tx.organization.updateMany({ where: { id: organizationId }, data: { updatedAt: now } });
  if (count === 0) throw new StandingRejectedError('NOT_FOUND');
  return tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { id: true, archivedAt: true } });
}

export interface StandingResult {
  outbox: number[];
  detail?: string;
}

export async function suspendEntity(db: Db, actor: VerifiedSuperadminActor, raw: unknown, now: Date = new Date()): Promise<StandingResult> {
  assertVerifiedSuperadmin(actor, 'organization.suspend', now);
  const input = parse(suspendSchema, raw);
  if (!reasonFitsScope(input.reason, input.initiativeId === undefined)) throw new StandingRejectedError('INVALID', ['initiativeId']);
  const deadline = parseCorrectionDeadline(input.correctionDeadline, now);
  if (deadline === 'INVALID') throw new StandingRejectedError('INVALID', ['correctionDeadline']);
  const supportEmail = await korumSupportEmail(db);
  try {
    return await inTransaction(db, async (tx) => {
      await revalidateActor(tx, actor, 'organization.suspend', now);
      const organization = await lockOrganization(tx, input.organizationId, now);
      if (organization.archivedAt) throw new StandingRejectedError('ENTITY_CLOSED');
      // Por una deuda vencida solo si la hay (decisión 207): una suspensión así sin nada vencido no se levantaría al pagar ni dejaría liquidar.
      if (input.reason === 'OVERDUE_DEBT' && !(await hasUnsettledOverdueDebt(tx, input.organizationId, now))) {
        throw new StandingRejectedError('NO_OVERDUE_DEBT', ['reason']);
      }
      let initiativeTitle: string | undefined;
      if (input.initiativeId !== undefined) {
        const initiative = await tx.initiative.findFirst({ where: { id: input.initiativeId, organizationId: input.organizationId }, select: { status: true, title: true } });
        if (!initiative) throw new StandingRejectedError('NOT_FOUND', ['initiativeId']);
        if (TERMINAL.has(initiative.status)) throw new StandingRejectedError('INITIATIVE_NOT_LIVE', ['initiativeId']);
        initiativeTitle = initiative.title;
      }
      const hidesPublic = suspensionHidesPublic(input.reason);
      const suspension = await tx.organizationSuspension.create({
        data: { organizationId: input.organizationId, initiativeId: input.initiativeId ?? null, reason: input.reason, facts: input.facts, hidesPublic, correctionDeadline: deadline, createdById: actor.userId, createdAt: now },
        select: { id: true }
      });
      // Los hechos no van al registro de auditoría (texto libre): se guardan en la suspensión, que no se borra.
      await audit(tx, actor, input.organizationId, 'organization.suspended', 'OrganizationSuspension', String(suspension.id), {
        suspensionId: suspension.id,
        reason: input.reason,
        scope: input.initiativeId === undefined ? 'ENTITY' : 'INITIATIVE',
        initiativeId: input.initiativeId ?? null,
        hidesPublic,
        correctionDeadline: deadline ? deadline.toISOString() : null
      });
      const outbox = await queueStandingNotice(tx, input.organizationId, `suspended:${suspension.id}`, {
        stage: 'SUSPENDED',
        occurredAt: now,
        initiativeTitle,
        reason: input.reason,
        facts: input.facts,
        correctionDeadline: deadline ?? undefined,
        supportEmail
      });
      return { outbox, detail: String(suspension.id) };
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new StandingRejectedError('ALREADY_SUSPENDED');
    throw error;
  }
}

export async function liftSuspension(db: Db, actor: VerifiedSuperadminActor, raw: unknown, now: Date = new Date()): Promise<StandingResult> {
  assertVerifiedSuperadmin(actor, 'organization.suspension_lift', now);
  const input = parse(liftSuspensionSchema, raw);
  return inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'organization.suspension_lift', now);
    const suspension = await tx.organizationSuspension.findUnique({ where: { id: input.suspensionId }, select: LIFT_SELECT });
    if (!suspension) throw new StandingRejectedError('NOT_FOUND');
    await lockOrganization(tx, suspension.organizationId, now);
    return liftSuspensionInTx(tx, suspension, { kind: 'USER', userId: actor.userId, note: input.note || null }, now);
  });
}

const LIFT_SELECT = { id: true, organizationId: true, initiativeId: true, liftedAt: true, createdAt: true, initiative: { select: { title: true } } } as const;

/** Quién levanta una suspensión: el Super-Admin, o la plataforma sola cuando la entidad paga toda su deuda vencida (decisión 206). */
export type SuspensionLifter = { kind: 'USER'; userId: string; note: string | null } | { kind: 'DEBT_PAID' };

/**
 * Levanta una suspensión, con la fila de la entidad ya bloqueada por quien llama: el plazo de los comercios vuelve a correr, el cierre que se anunció por ella se
 * anula, se cierran las alertas del dinero suspendido y se avisa a quienes firman. La base solo deja levantarla una vez, y sola solo una por deuda vencida.
 */
export async function liftSuspensionInTx(
  tx: Db,
  suspension: { id: number; organizationId: string; initiativeId: number | null; createdAt: Date; initiative: { title: string } | null },
  lifter: SuspensionLifter,
  now: Date
): Promise<StandingResult> {
  const lifted = lifter.kind === 'USER' ? { liftedAt: now, liftedById: lifter.userId, liftNote: lifter.note } : { liftedAt: now, liftedByDebtPayment: true };
  const { count } = await tx.organizationSuspension.updateMany({ where: { id: suspension.id, liftedAt: null }, data: lifted });
  if (count !== 1) throw new StandingRejectedError('NOT_SUSPENDED');
  const record = (action: string, targetType: string, targetId: string, metadata: Record<string, string | number | boolean | null>) =>
    tx.auditLog.create({
      data: { ...(lifter.kind === 'USER' ? { actorType: 'USER' as const, actorUserId: lifter.userId } : { actorType: 'SYSTEM' as const }), organizationId: suspension.organizationId, action, targetType, targetId, metadataJson: metadata }
    });
  // El plazo de los comercios en publicidad estaba parado (decisión 119): vuelve a correr, con al menos 7 días.
  const sponsorsResumed = await resumeSponsorDeadlines(tx, suspension.organizationId, suspension.initiativeId, now, suspension.createdAt);
  await record('organization.suspension_lifted', 'OrganizationSuspension', String(suspension.id), {
    suspensionId: suspension.id,
    scope: suspension.initiativeId === null ? 'ENTITY' : 'INITIATIVE',
    initiativeId: suspension.initiativeId,
    sponsorsResumed,
    ...(lifter.kind === 'DEBT_PAID' ? { byDebtPayment: true } : {})
  });
  // Si la causa se corrige, el cierre que se anunció por ella ya no tiene motivo: se anula a la vez (el panel vuelve a funcionar como antes). La plataforma sola
  // no anula un cierre: con uno anunciado o en curso, quien paga su deuda no ve levantada la suspensión sin el Super-Admin (`afterDebtsPaidInTx` no la levanta).
  let closureCancelled = false;
  if (suspension.initiativeId === null && lifter.kind === 'USER') {
    const closure = await tx.organizationExit.findFirst({ where: { organizationId: suspension.organizationId, origin: 'KORUM_CLOSURE', status: { in: ['NOTICE', 'WINDING_DOWN'] } }, select: { id: true } });
    if (closure) {
      await tx.organizationExit.update({ where: { id: closure.id }, data: { status: 'CANCELLED', cancelledAt: now, cancelledById: lifter.userId } });
      await record('organization.closure_cancelled', 'OrganizationExit', String(closure.id), { exitId: closure.id, withSuspensionLift: true });
      closureCancelled = true;
    }
  }
  await resolveAlertsNotIn(tx, 'SUSPENDED_FUNDS_WINDOW', await openFundsAlertKeys(tx), now);
  const outbox = await queueStandingNotice(tx, suspension.organizationId, `lifted:${suspension.id}`, {
    stage: 'LIFTED',
    occurredAt: now,
    initiativeTitle: suspension.initiative?.title,
    liftedBy: lifter.kind === 'DEBT_PAID' ? 'DEBT_PAYMENT' : undefined
  });
  return { outbox, ...(closureCancelled ? { detail: 'CLOSURE_CANCELLED' } : {}) };
}

/** Claves de las alertas de dinero suspendido que siguen teniendo sentido (suspensión activa y sin decidir): las demás se resuelven. */
export async function openFundsAlertKeys(tx: Db): Promise<string[]> {
  const alerts = await tx.opsAlert.findMany({ where: { type: 'SUSPENDED_FUNDS_WINDOW', status: 'OPEN' }, select: { dedupeKey: true } });
  const keep: string[] = [];
  for (const alert of alerts) {
    const [, suspensionId, target] = alert.dedupeKey.split(':');
    const id = Number(suspensionId);
    // `fund`: el Fondo de actividades de la entidad (decisión 100); si no, una campaña sin decidir o con una liberación que ya no sirve (R1).
    const live =
      target === 'fund'
        ? await tx.organizationSuspension.count({ where: { id, liftedAt: null, fundRelease: { is: null } } })
        : (await tx.organizationSuspension.count({ where: { id, liftedAt: null } })) > 0 &&
            (await tx.initiative.count({ where: { id: Number(target), OR: [undecidedUnder([id]), staleReleaseWhere([id])] } })) > 0
          ? 1
          : 0;
    if (live > 0) keep.push(alert.dedupeKey);
  }
  return keep;
}

export async function decideSuspendedFunds(db: Db, actor: VerifiedSuperadminActor, raw: unknown, now: Date = new Date()): Promise<StandingResult> {
  assertVerifiedSuperadmin(actor, 'organization.suspension_funds', now);
  const input = parse(fundsDecisionSchema, raw);
  try {
    return await inTransaction(db, async (tx) => {
      await revalidateActor(tx, actor, 'organization.suspension_funds', now);
      const found = await tx.organizationSuspension.findUnique({ where: { id: input.suspensionId }, select: { organizationId: true } });
      if (!found) throw new StandingRejectedError('NOT_FOUND');
      // La campaña, bloqueada antes de leerla: un cobro o un contracargo a la vez no cambian lo que se decide (auditorías del 5.10d, N-1). Va antes que la entidad,
      // como en toda operación de dinero que bloquea las dos (Sprint 5.11b, P18 (10) (b)): con el orden contrario, una liquidación a la vez abortaba una de las dos.
      await tx.initiative.updateMany({ where: { id: input.initiativeId, organizationId: found.organizationId }, data: { ticketsHeld: { increment: 0 } } });
      // La entidad, antes de leer la suspensión: un levantamiento que se confirme a la vez ya se ve aquí (auditoría financiera del 5.10d, H4).
      await lockOrganization(tx, found.organizationId, now);
      const suspension = await tx.organizationSuspension.findUniqueOrThrow({ where: { id: input.suspensionId }, select: { id: true, organizationId: true, initiativeId: true, liftedAt: true } });
      if (suspension.liftedAt) throw new StandingRejectedError('NOT_SUSPENDED');
      const initiative = await tx.initiative.findFirst({
        where: { id: input.initiativeId, organizationId: suspension.organizationId },
        select: { id: true, title: true, format: true, status: true, payout: { select: { status: true, destinationType: true } } }
      });
      if (!initiative || (suspension.initiativeId !== null && suspension.initiativeId !== initiative.id)) throw new StandingRejectedError('NOT_IN_SCOPE');
      const payoutPending = !initiative.payout || initiative.payout.status === 'PENDING_DOUBLE_CHECK';
      const payoutSettling = initiative.payout !== null && (SETTLING_PAYOUT_STATUSES as readonly string[]).includes(initiative.payout.status);
      if (input.choice === 'REFUND') {
        if (!payoutPending) throw new StandingRejectedError('ALREADY_SETTLED');
        if (!(REFUNDABLE_SUSPENDED_STATUSES as readonly string[]).includes(initiative.status)) throw new StandingRejectedError('NOT_REFUNDABLE');
      } else {
        // Liberar: solo lo que de verdad llegará a liquidarse, y una liquidación ya aprobada solo si va a la cuenta de la propia entidad (H2, H3).
        const releasable = payoutSettling ? initiative.payout?.destinationType === 'ORGANIZATION' : payoutPending && isReleasable(initiative);
        if (!releasable) throw new StandingRejectedError('NOT_RELEASABLE');
      }
      // Se decide por la campaña: queda por decidir si alguna suspensión activa que la cubre (la suya o la de toda la entidad) no lo tiene decidido; una suspensión que
      // llega después de una liberación la vuelve a dejar sin decidir (S1). Una liberación que ya no sirve (un contracargo devolvió la campaña a recaudar, R1) se sustituye
      // por la devolución sin reescribir lo decidido: queda en la auditoría.
      const covering = await coveringSuspensionIds(tx, suspension.organizationId, initiative.id);
      const previous = await tx.suspensionFundsDecision.findMany({ where: { initiativeId: initiative.id, suspensionId: { in: covering } }, select: { choice: true } });
      const missing = previous.length < covering.length;
      const supersedesRelease = previous.some((row) => row.choice === 'RELEASE') && input.choice === 'REFUND' && payoutPending && !isReleasable(initiative);
      if (!missing && !supersedesRelease) throw new StandingRejectedError('ALREADY_DECIDED');
      await recordFundsDecision(tx, { organizationId: suspension.organizationId, initiativeId: initiative.id, choice: input.choice, decidedById: actor.userId, now });
      let outcome = 'RELEASED';
      if (input.choice === 'REFUND') {
        try {
          outcome = await refundSuspendedInitiativeInTx(tx, initiative.id, actor.userId, now);
        } catch (error) {
          if (error instanceof SuspendedFundsError) throw new StandingRejectedError(error.reason);
          throw error;
        }
      }
      await audit(tx, actor, suspension.organizationId, 'organization.suspension_funds_decided', 'Initiative', String(initiative.id), {
        suspensionId: suspension.id,
        initiativeId: initiative.id,
        choice: input.choice,
        outcome,
        automatic: false,
        supersedesRelease
      });
      await resolveAlertsNotIn(tx, 'SUSPENDED_FUNDS_WINDOW', await openFundsAlertKeys(tx), now);
      const outbox = await queueStandingNotice(tx, suspension.organizationId, `funds:${suspension.id}:${initiative.id}`, {
        stage: input.choice === 'REFUND' ? 'FUNDS_REFUND' : 'FUNDS_RELEASE',
        occurredAt: now,
        initiativeTitle: initiative.title
      });
      return { outbox, detail: outcome };
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new StandingRejectedError('ALREADY_DECIDED');
    throw error;
  }
}

/**
 * Dejar que una entidad suspendida liquide su Fondo de actividades (decisión 100): con sus firmas y solo a su cuenta verificada, como siempre. Sin esta decisión no
 * pasa nada automático: el dinero de un comercio no se devuelve y no se entrega a una entidad sospechosa sin que alguien lo decida (la alerta sigue abierta).
 */
export async function releaseSuspendedFund(db: Db, actor: VerifiedSuperadminActor, raw: unknown, now: Date = new Date()): Promise<StandingResult> {
  assertVerifiedSuperadmin(actor, 'organization.suspension_fund_release', now);
  const input = parse(fundReleaseSchema, raw);
  try {
    return await inTransaction(db, async (tx) => {
      await revalidateActor(tx, actor, 'organization.suspension_fund_release', now);
      const found = await tx.organizationSuspension.findUnique({ where: { id: input.suspensionId }, select: { organizationId: true } });
      if (!found) throw new StandingRejectedError('NOT_FOUND');
      await lockOrganization(tx, found.organizationId, now);
      const suspension = await tx.organizationSuspension.findUniqueOrThrow({ where: { id: input.suspensionId }, select: { id: true, organizationId: true, initiativeId: true, liftedAt: true } });
      if (suspension.liftedAt) throw new StandingRejectedError('NOT_SUSPENDED');
      if (suspension.initiativeId !== null) throw new StandingRejectedError('NO_FUND');
      await tx.suspensionFundRelease.create({ data: { suspensionId: suspension.id, decidedById: actor.userId, decidedAt: now } });
      await audit(tx, actor, suspension.organizationId, 'organization.suspension_fund_released', 'OrganizationSuspension', String(suspension.id), { suspensionId: suspension.id });
      await resolveAlertsNotIn(tx, 'SUSPENDED_FUNDS_WINDOW', await openFundsAlertKeys(tx), now);
      const outbox = await queueStandingNotice(tx, suspension.organizationId, `fund-release:${suspension.id}`, { stage: 'FUND_RELEASE', occurredAt: now });
      return { outbox };
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new StandingRejectedError('ALREADY_RELEASED');
    throw error;
  }
}

export async function announceClosure(db: Db, actor: VerifiedSuperadminActor, raw: unknown, now: Date = new Date()): Promise<StandingResult> {
  assertVerifiedSuperadmin(actor, 'organization.closure_announce', now);
  const input = parse(announceClosureSchema, raw);
  const supportEmail = await korumSupportEmail(db);
  try {
    return await inTransaction(db, async (tx) => {
      await revalidateActor(tx, actor, 'organization.closure_announce', now);
      const organization = await lockOrganization(tx, input.organizationId, now);
      if (organization.archivedAt) throw new StandingRejectedError('ENTITY_CLOSED');
      // Solo tras una suspensión de toda la entidad cuya causa no se corrige (condiciones §15.2, «Cierre»).
      const suspension = await tx.organizationSuspension.findFirst({ where: { organizationId: input.organizationId, initiativeId: null, liftedAt: null }, select: { id: true, reason: true } });
      if (!suspension) throw new StandingRejectedError('NOT_SUSPENDED');
      const shortNotice = input.shortNotice ?? null;
      if (shortNotice && !shortNoticeFits(suspension.reason, shortNotice)) throw new StandingRejectedError('SHORT_NOTICE_NOT_ALLOWED', ['shortNotice']);
      const effectiveAt = closureEffectiveAt(now, shortNotice);
      const exit = await tx.organizationExit.create({
        data: {
          organizationId: input.organizationId,
          origin: 'KORUM_CLOSURE',
          status: shortNotice ? 'WINDING_DOWN' : 'NOTICE',
          requestedById: actor.userId,
          requestedAt: now,
          closureReason: suspension.reason,
          closureShortNotice: shortNotice,
          closureEffectiveAt: effectiveAt
        },
        select: { id: true }
      });
      await audit(tx, actor, input.organizationId, 'organization.closure_announced', 'OrganizationExit', String(exit.id), {
        exitId: exit.id,
        suspensionId: suspension.id,
        reason: suspension.reason,
        shortNotice,
        effectiveAt: effectiveAt.toISOString()
      });
      const outbox = await queueStandingNotice(tx, input.organizationId, `closure:${exit.id}`, { stage: 'CLOSURE_ANNOUNCED', occurredAt: now, reason: suspension.reason, effectiveAt, shortNotice: shortNotice ?? undefined, supportEmail });
      return { outbox, detail: String(exit.id) };
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new StandingRejectedError('EXIT_OPEN');
    throw error;
  }
}

export async function cancelClosure(db: Db, actor: VerifiedSuperadminActor, raw: unknown, now: Date = new Date()): Promise<StandingResult> {
  assertVerifiedSuperadmin(actor, 'organization.closure_cancel', now);
  const input = parse(cancelClosureSchema, raw);
  return inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'organization.closure_cancel', now);
    await lockOrganization(tx, input.organizationId, now);
    const closure = await tx.organizationExit.findFirst({ where: { organizationId: input.organizationId, origin: 'KORUM_CLOSURE', status: { in: ['NOTICE', 'WINDING_DOWN'] } }, select: { id: true } });
    if (!closure) throw new StandingRejectedError('NO_CLOSURE');
    await tx.organizationExit.update({ where: { id: closure.id }, data: { status: 'CANCELLED', cancelledAt: now, cancelledById: actor.userId } });
    await audit(tx, actor, input.organizationId, 'organization.closure_cancelled', 'OrganizationExit', String(closure.id), { exitId: closure.id, withSuspensionLift: false });
    const outbox = await queueStandingNotice(tx, input.organizationId, `closure-cancelled:${closure.id}`, { stage: 'CLOSURE_CANCELLED', occurredAt: now });
    return { outbox };
  });
}

/** Abre durante 24 horas la copia bloqueada de una entidad cerrada para quien lo pide, con el motivo (reclamación o autoridad) y su referencia. */
export async function openBlockedCopy(db: Db, actor: VerifiedSuperadminActor, raw: unknown, now: Date = new Date()): Promise<StandingResult> {
  assertVerifiedSuperadmin(actor, 'organization.blocked_copy_open', now);
  const input = parse(blockedCopySchema, raw);
  return inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'organization.blocked_copy_open', now);
    const organization = await lockOrganization(tx, input.organizationId, now);
    if (!organization.archivedAt) throw new StandingRejectedError('NOT_CLOSED');
    await audit(tx, actor, input.organizationId, 'organization.blocked_copy_opened', 'Organization', input.organizationId, { purpose: input.purpose, reference: input.reference });
    return { outbox: [] };
  });
}
