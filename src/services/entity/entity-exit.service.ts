import { cancelExitSchema, exitIsCancellable, exitNeedsAcknowledgement, requestExitSchema } from '@/core/entity/standing-rules';
import { debtCollection } from '@/core/finance/entity-debt-rules';
import { SIGNER_ROLES } from '@/core/security/double-check-evaluation';
import { inTransaction, isUniqueViolation, type Db } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { TenantAccessError, type SessionActor } from '@/repositories/tenant-guard';
import { debtInputFor, exitChangesDebtCollection } from '@/services/debts/entity-debts';
import { requireSigner } from '@/services/panel/kyb.service';
import { loadExitBalance } from './exit-balance';
import { queueStandingNotice } from './standing-notices';

/**
 * Baja de la entidad desde su panel (Sprint 5.10d, decisiones 55 y 98; con deuda, Sprint 5.20c3b, decisiones 197, 215 y 216; condiciones para entidades §15.1).
 *
 * - **Pedirla** basta con una persona firmante, cualquiera de ellas, con su código de la app de verificación de hace menos de 10 minutos y marcando que entiende lo
 *   que pasa. Sin el Super-Admin. Desde ese momento no se publica nada nuevo; lo que está en marcha termina con sus reglas (la tarea `ENTITY_LIFECYCLE` abre los
 *   30 días de descarga cuando ya no queda dinero por mover). Una entidad suspendida también puede pedirla y sigue suspendida.
 * - **Con deuda o con contracargos abiertos** (decisión 197): salir no cuesta nada, pero lo que se debe no se perdona. Quien la pide marca además la casilla que
 *   reconoce lo que la entidad debe y su responsabilidad sobre los contracargos abiertos; se guarda con lo que el servidor calcula en ese momento. Desde entonces
 *   cada liquidación descuenta toda la deuda que quepa (decisión 215) y, cuando ya no queda nada en marcha, la entidad queda en «baja operativa» hasta deber 0 €
 *   y no tener contracargos abiertos (decisión 216).
 * - **Lo firmado manda:** con una liquidación pendiente de firmas que descuenta deuda por etapas, pedir o anular la baja cambiaría lo que se descuenta de ella y
 *   sus firmas dejarían de valer: se firma o se retira antes (como «Descontad toda la deuda», decisión 202).
 * - **Anularla** la puede quien la pidió o la otra persona firmante, igual que al pedirla, mientras no hayan empezado los 30 días de descarga (también en la baja
 *   operativa). Un cierre decidido por KORUM no lo anula la entidad.
 *
 * Las dos avisan por email a quienes firman y al email general de la entidad, y quedan en la auditoría.
 */

export type ExitRejection = 'REAUTH_REQUIRED' | 'INVALID' | 'ALREADY_REQUESTED' | 'NOT_FOUND' | 'TOO_LATE' | 'NOT_CANCELLABLE' | 'DEBT_NOT_ACKNOWLEDGED' | 'BALANCE_CHANGED' | 'PAYOUT_PENDING';

export class EntityExitRejectedError extends Error {
  constructor(readonly reason: ExitRejection) {
    super(`No se puede cambiar la baja de la entidad: ${reason}.`);
    this.name = 'EntityExitRejectedError';
  }
}

export interface ExitContext {
  secondFactorFresh: boolean;
  now?: Date;
}

/** El cargo de quien actúa, comprobado con la entidad ya bloqueada: una persona recién relevada ya no pide ni anula nada. */
async function lockAndCheckSigner(tx: Db, organizationId: string, userId: string, now: Date) {
  await tx.organization.updateMany({ where: { id: organizationId }, data: { updatedAt: now } });
  const seat = await tx.organizationMember.findFirst({ where: { organizationId, userId, role: { in: [...SIGNER_ROLES] } }, select: { id: true } });
  if (!seat) throw new TenantAccessError('ROLE_NOT_ALLOWED');
}

/**
 * Una liquidación pedida y pendiente de firmas que descontaría otra cosa si la baja cambia: de una campaña conseguida que paga deudas (la de una campaña al 0 %
 * nunca las paga, decisión 211) o del Fondo de actividades. Solo si lo descontado cambia de verdad: con una deuda pequeña, o ya en su cobro entero, la etapa ya
 * se la lleva entera y lo firmado sigue valiendo.
 */
async function pendingPayoutWouldChange(tx: Db, organizationId: string, now: Date): Promise<boolean> {
  if (!(await exitChangesDebtCollection(tx, organizationId, now))) return false;
  const { debts, rules } = await debtInputFor(tx, organizationId, now);
  // Lo que recibiría la entidad antes de las deudas, descontado por etapas y entero: si las dos cifras no coinciden, las firmas dejarían de valer.
  const changes = (availableCents: number) =>
    debtCollection(availableCents, debts, now, rules, false).collectedCents !== debtCollection(availableCents, debts, now, rules, true).collectedCents;
  const campaigns = await tx.escrowPayout.findMany({
    where: { organizationId, status: 'PENDING_DOUBLE_CHECK', voidedByReopenAt: null, initiative: { status: 'GOAL_REACHED', exemptPurposeType: null } },
    select: { netPaidCents: true, debtCollectedCents: true }
  });
  if (campaigns.some((payout) => changes(Math.max(0, payout.netPaidCents + payout.debtCollectedCents)))) return true;
  const funds = await tx.activityFundPayout.findMany({ where: { organizationId, status: 'PENDING_DOUBLE_CHECK' }, select: { amountCents: true } });
  return funds.some((payout) => changes(payout.amountCents));
}

export async function requestEntityExit(db: KorumPrismaClient, actor: SessionActor, organizationId: string, raw: unknown, context: ExitContext): Promise<{ outbox: number[] }> {
  const signer = await requireSigner(db, actor, organizationId, 'entity.exit_request');
  if (!context.secondFactorFresh) throw new EntityExitRejectedError('REAUTH_REQUIRED');
  const parsed = requestExitSchema.safeParse(raw);
  if (!parsed.success) throw new EntityExitRejectedError('INVALID');
  const now = context.now ?? new Date();
  try {
    return await inTransaction(db, async (tx) => {
      await lockAndCheckSigner(tx, organizationId, signer.userId, now);
      const open = await tx.organizationExit.findFirst({ where: { organizationId, status: { in: ['NOTICE', 'WINDING_DOWN', 'DOWNLOAD_WINDOW'] } }, select: { id: true } });
      if (open) throw new EntityExitRejectedError('ALREADY_REQUESTED');
      // Lo que la entidad debe y sus contracargos abiertos, con la fila de la entidad bloqueada: lo que reconoce la casilla es lo de este momento.
      const balance = await loadExitBalance(tx, organizationId, now);
      const acknowledged = exitNeedsAcknowledgement(balance);
      if (acknowledged && parsed.data.acknowledgeDebt !== true) throw new EntityExitRejectedError('DEBT_NOT_ACKNOWLEDGED');
      // Lo reconocido es lo que la persona vio: si nació otra deuda, se pagó algo o cambió un contracargo desde que abrió la página, vuelve a mirarlo.
      if (acknowledged && (parsed.data.acknowledgedDebtCents !== balance.debtCents || parsed.data.acknowledgedOpenCases !== balance.openCases)) {
        throw new EntityExitRejectedError('BALANCE_CHANGED');
      }
      if (await pendingPayoutWouldChange(tx, organizationId, now)) throw new EntityExitRejectedError('PAYOUT_PENDING');
      const exit = await tx.organizationExit.create({
        data: {
          organizationId,
          origin: 'ENTITY',
          status: 'WINDING_DOWN',
          requestedById: signer.userId,
          requestedAt: now,
          ...(acknowledged ? { debtAcknowledgedAt: now, acknowledgedDebtCents: balance.debtCents, acknowledgedOpenCases: balance.openCases } : {})
        },
        select: { id: true }
      });
      await tx.auditLog.create({
        data: {
          actorType: 'USER',
          actorUserId: signer.userId,
          organizationId,
          action: 'organization.exit_requested',
          targetType: 'OrganizationExit',
          targetId: String(exit.id),
          metadataJson: { exitId: exit.id, ...(acknowledged ? { debtAcknowledged: true, debtCents: balance.debtCents, openCases: balance.openCases } : {}) }
        }
      });
      const outbox = await queueStandingNotice(tx, organizationId, `exit:${exit.id}`, {
        stage: 'EXIT_REQUESTED',
        occurredAt: now,
        ...(acknowledged ? { debtCents: String(balance.debtCents), openCases: String(balance.openCases) } : {})
      });
      return { outbox };
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new EntityExitRejectedError('ALREADY_REQUESTED');
    throw error;
  }
}

export async function cancelEntityExit(db: KorumPrismaClient, actor: SessionActor, organizationId: string, raw: unknown, context: ExitContext): Promise<{ outbox: number[] }> {
  const signer = await requireSigner(db, actor, organizationId, 'entity.exit_cancel');
  if (!context.secondFactorFresh) throw new EntityExitRejectedError('REAUTH_REQUIRED');
  if (!cancelExitSchema.safeParse(raw).success) throw new EntityExitRejectedError('INVALID');
  const now = context.now ?? new Date();
  return inTransaction(db, async (tx) => {
    await lockAndCheckSigner(tx, organizationId, signer.userId, now);
    const open = await tx.organizationExit.findFirst({ where: { organizationId, status: { in: ['NOTICE', 'WINDING_DOWN', 'DOWNLOAD_WINDOW'] } }, select: { id: true, origin: true, status: true } });
    if (!open) throw new EntityExitRejectedError('NOT_FOUND');
    if (open.origin !== 'ENTITY') throw new EntityExitRejectedError('NOT_CANCELLABLE');
    if (!exitIsCancellable(open.status)) throw new EntityExitRejectedError('TOO_LATE');
    // Anularla devuelve el descuento por etapas: con una liquidación pendiente de firmas que hoy la descuenta entera, sus firmas dejarían de valer.
    if (await pendingPayoutWouldChange(tx, organizationId, now)) throw new EntityExitRejectedError('PAYOUT_PENDING');
    const { count } = await tx.organizationExit.updateMany({ where: { id: open.id, status: open.status }, data: { status: 'CANCELLED', cancelledAt: now, cancelledById: signer.userId } });
    if (count !== 1) throw new EntityExitRejectedError('TOO_LATE');
    await tx.auditLog.create({ data: { actorType: 'USER', actorUserId: signer.userId, organizationId, action: 'organization.exit_cancelled', targetType: 'OrganizationExit', targetId: String(open.id), metadataJson: { exitId: open.id } } });
    const outbox = await queueStandingNotice(tx, organizationId, `exit-cancelled:${open.id}`, { stage: 'EXIT_CANCELLED', occurredAt: now });
    return { outbox };
  });
}
