import { exitIsCancellable, type SuspensionReason } from '@/core/entity/standing-rules';
import { SIGNER_ROLES } from '@/core/security/double-check-evaluation';
import type { Db } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { authorizeTenant, type SessionActor } from '@/repositories/tenant-guard';

/**
 * Lo que el panel y la consola enseñan de la situación de una entidad (Sprint 5.10d): su suspensión (de toda la entidad o de alguna campaña) y su baja. Solo
 * lectura, sin datos personales: los hechos de una suspensión los escribe KORUM para la propia entidad. Quien llama ya ha pasado la guardia de esa entidad.
 */

export interface SuspensionView {
  id: number;
  reason: SuspensionReason;
  facts: string;
  hidesPublic: boolean;
  correctionDeadline: Date | null;
  createdAt: Date;
  initiative: { id: number; title: string } | null;
  fundsDecisions: Array<{ initiativeId: number; choice: 'REFUND' | 'RELEASE'; automatic: boolean; decidedAt: Date }>;
}

export interface ExitView {
  id: number;
  origin: 'ENTITY' | 'KORUM_CLOSURE';
  status: 'NOTICE' | 'WINDING_DOWN' | 'DOWNLOAD_WINDOW';
  requestedAt: Date;
  closureReason: SuspensionReason | null;
  closureShortNotice: string | null;
  closureEffectiveAt: Date | null;
  downloadEndsAt: Date | null;
  /** La entidad puede anularla (decisión 98): la pidió ella y aún no han empezado los 30 días. */
  cancellable: boolean;
}

export interface EntityStandingView {
  suspensions: SuspensionView[];
  entitySuspension: SuspensionView | null;
  exit: ExitView | null;
  /**
   * Le queda alguna deuda vencida sin pagar (Sprint 5.20c2). Solo entonces pagarla levanta sola la suspensión por deuda vencida: si el Super-Admin le amplió el
   * plazo, ya no queda nada vencido que pagar y la suspensión la levanta él (decisión 206).
   */
  hasOverdueDebt: boolean;
}

export async function loadEntityStandingView(db: Db, organizationId: string, now: Date = new Date()): Promise<EntityStandingView> {
  const [suspensions, exit, overdueDebts] = await Promise.all([
    db.organizationSuspension.findMany({
      where: { organizationId, liftedAt: null },
      orderBy: [{ initiativeId: { sort: 'asc', nulls: 'first' } }, { id: 'asc' }],
      select: {
        id: true,
        reason: true,
        facts: true,
        hidesPublic: true,
        correctionDeadline: true,
        createdAt: true,
        initiative: { select: { id: true, title: true } },
        fundsDecisions: { select: { initiativeId: true, choice: true, decidedById: true, decidedAt: true }, orderBy: { id: 'asc' } }
      }
    }),
    db.organizationExit.findFirst({
      where: { organizationId, status: { in: ['NOTICE', 'WINDING_DOWN', 'DOWNLOAD_WINDOW'] } },
      select: { id: true, origin: true, status: true, requestedAt: true, closureReason: true, closureShortNotice: true, closureEffectiveAt: true, downloadEndsAt: true }
    }),
    db.entityDebt.count({ where: { organizationId, settledAt: null, dueAt: { lt: now } } })
  ]);
  const views: SuspensionView[] = suspensions.map((row) => ({
    id: row.id,
    reason: row.reason,
    facts: row.facts,
    hidesPublic: row.hidesPublic,
    correctionDeadline: row.correctionDeadline,
    createdAt: row.createdAt,
    initiative: row.initiative,
    fundsDecisions: row.fundsDecisions.map((decision) => ({ initiativeId: decision.initiativeId, choice: decision.choice, automatic: decision.decidedById === null, decidedAt: decision.decidedAt }))
  }));
  return {
    suspensions: views,
    entitySuspension: views.find((view) => view.initiative === null) ?? null,
    exit: exit
      ? {
          ...exit,
          status: exit.status as ExitView['status'],
          cancellable: exit.origin === 'ENTITY' && exitIsCancellable(exit.status)
        }
      : null,
    hasOverdueDebt: overdueDebts > 0
  };
}

/** Para el panel: solo quien firma por la entidad (o el Super-Admin, con su registro), con la guardia de siempre. */
export async function loadEntityStandingForPanel(db: KorumPrismaClient, actor: SessionActor, organizationId: string): Promise<EntityStandingView> {
  await authorizeTenant(db, actor, organizationId, { roles: SIGNER_ROLES, action: 'entity.standing_view', targetType: 'Organization', targetId: organizationId });
  return loadEntityStandingView(db, organizationId);
}
