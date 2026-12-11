import { exitBalanceIsClear, exitIsCancellable, type ExitBalance, type SuspensionReason } from '@/core/entity/standing-rules';
import { SIGNER_ROLES } from '@/core/security/double-check-evaluation';
import type { Db } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { hasUnsettledOverdueDebt } from '@/repositories/entity-standing';
import { authorizeTenant, type SessionActor } from '@/repositories/tenant-guard';
import { entityHasPendingMoney, loadExitBalance } from './exit-balance';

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
   * la sección «Dejar KORUM» de los ajustes, que lo enseña antes de pedirla). `null` si no se ha leído: también con `skipBalance`, en una página que no lo enseña
   * (el aviso fijo del panel ya lo lee en cada página, N91).
   */
  balance: ExitBalance | null;
  /** Con una baja abierta y nada pendiente ni en marcha, se puede descargar el certificado de saldo cero (decisión 217): la misma regla que su ruta. */
  certificateAvailable: boolean;
  /**
   * Con una baja abierta y a 0 (sin deudas, contracargos, pagos de deuda que se mueven ni cargos por nacer), aún queda algo en marcha o dinero por mover a nombre
   * de la entidad (`entityHasPendingMoney`). En «baja operativa» o en los 30 días de descarga es lo que la hace esperar, y el panel y la consola lo dicen
   * (Sprint 5.20c3c, N89). Mientras lo que estaba en marcha termina, es lo normal.
   */
  pendingMoney: boolean;
}

export interface StandingViewOptions {
  /** Leer lo pendiente aunque no haya baja abierta (la sección «Dejar KORUM» de los ajustes). */
  withBalance?: boolean;
  /** No leer lo pendiente ni el certificado aunque haya baja: la página no los enseña (N91). Sin baja no cambia nada. */
  skipBalance?: boolean;
}

export async function loadEntityStandingView(db: Db, organizationId: string, now: Date = new Date(), options: StandingViewOptions = {}): Promise<EntityStandingView> {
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
    hasUnsettledOverdueDebt(db, organizationId, now)
  ]);
  const balance = options.skipBalance !== true && (exit !== null || options.withBalance === true) ? await loadExitBalance(db, organizationId, now) : null;
  // La regla de `zeroBalanceCertificateAvailable` (la de la ruta del certificado), con la baja ya leída: a 0 y sin nada en marcha ni dinero por mover.
  const clear = exit !== null && balance !== null && exitBalanceIsClear(balance);
  const pendingMoney = clear && (await entityHasPendingMoney(db, organizationId, now));
  const certificateAvailable = clear && !pendingMoney;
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
    hasOverdueDebt: overdueDebts,
    balance,
    certificateAvailable,
    pendingMoney
  };
}

/** Para el panel: solo quien firma por la entidad (o el Super-Admin, con su registro), con la guardia de siempre. */
export async function loadEntityStandingForPanel(db: KorumPrismaClient, actor: SessionActor, organizationId: string, options: StandingViewOptions = {}): Promise<EntityStandingView> {
  await authorizeTenant(db, actor, organizationId, { roles: SIGNER_ROLES, action: 'entity.standing_view', targetType: 'Organization', targetId: organizationId });
  return loadEntityStandingView(db, organizationId, new Date(), options);
}
