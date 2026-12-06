import { exitIsCancellable, type ExitBalance, type SuspensionReason } from '@/core/entity/standing-rules';
import { SIGNER_ROLES } from '@/core/security/double-check-evaluation';
import type { Db } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { authorizeTenant, type SessionActor } from '@/repositories/tenant-guard';
import { loadExitBalance, zeroBalanceCertificateAvailable } from './exit-balance';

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
  /** «Baja operativa» (decisión 216): ya terminó lo que estaba en marcha, pero espera a que la entidad no deba nada ni tenga contracargos abiertos. */
  operational: boolean;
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
  /**
   * Lo que la entidad tiene pendiente con KORUM (Sprint 5.20c3b, decisiones 197 y 216): con una baja abierta, siempre; sin ella, solo si se pide (`withBalance`,
   * la sección «Dejar KORUM» de los ajustes, que lo enseña antes de pedirla). `null` si no se ha leído.
   */
  balance: ExitBalance | null;
  /** Con una baja abierta y nada pendiente ni en marcha, se puede descargar el certificado de saldo cero (decisión 217): la misma regla que su ruta. */
  certificateAvailable: boolean;
}

export async function loadEntityStandingView(db: Db, organizationId: string, now: Date = new Date(), options: { withBalance?: boolean } = {}): Promise<EntityStandingView> {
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
      select: { id: true, origin: true, status: true, requestedAt: true, closureReason: true, closureShortNotice: true, closureEffectiveAt: true, downloadEndsAt: true, operationalAt: true }
    }),
    db.entityDebt.count({ where: { organizationId, settledAt: null, dueAt: { lt: now } } })
  ]);
  const balance = exit !== null || options.withBalance === true ? await loadExitBalance(db, organizationId, now) : null;
  const certificateAvailable = exit !== null && balance !== null && (await zeroBalanceCertificateAvailable(db, organizationId, now, balance));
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
          id: exit.id,
          origin: exit.origin,
          status: exit.status as ExitView['status'],
          requestedAt: exit.requestedAt,
          closureReason: exit.closureReason,
          closureShortNotice: exit.closureShortNotice,
          closureEffectiveAt: exit.closureEffectiveAt,
          downloadEndsAt: exit.downloadEndsAt,
          cancellable: exit.origin === 'ENTITY' && exitIsCancellable(exit.status),
          operational: exit.status === 'WINDING_DOWN' && exit.operationalAt !== null
        }
      : null,
    hasOverdueDebt: overdueDebts > 0,
    balance,
    certificateAvailable
  };
}

/** Para el panel: solo quien firma por la entidad (o el Super-Admin, con su registro), con la guardia de siempre. */
export async function loadEntityStandingForPanel(db: KorumPrismaClient, actor: SessionActor, organizationId: string, options: { withBalance?: boolean } = {}): Promise<EntityStandingView> {
  await authorizeTenant(db, actor, organizationId, { roles: SIGNER_ROLES, action: 'entity.standing_view', targetType: 'Organization', targetId: organizationId });
  return loadEntityStandingView(db, organizationId, new Date(), options);
}
