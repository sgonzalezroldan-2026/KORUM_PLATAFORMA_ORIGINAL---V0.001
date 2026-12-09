import { daysSince, exitBalanceIsClear, SUSPENDED_FUNDS_AUTO_REFUND_DAY, type SuspensionReason } from '@/core/entity/standing-rules';
import { naturalBalance } from '@/core/finance/ledger-accounts';
import type { Db } from '@/lib/db';
import { loadEntityStandingView } from '@/services/entity/standing-view';
import { isReleasable, REFUNDABLE_SUSPENDED_STATUSES, SETTLING_PAYOUT_STATUSES, staleReleaseWhere, undecidedUnder } from '@/services/entity/suspended-funds';
import { payoutHasLeft } from '@/core/payouts/payout-status';

/**
 * Bloque «Suspensión y cierre» de la ficha 360º (Sprint 5.10d): la suspensión activa (de la entidad y de cada campaña), el dinero de lo suspendido que aún se puede
 * devolver o dejar liquidar (decisión 97, con lo que de verdad se puede hacer en cada campaña), el Fondo de actividades (decisión 100), la baja o el cierre en curso y
 * las campañas vivas entre las que elegir. Fechas en ISO: la página las pinta.
 */

export interface PendingFundsRow {
  initiativeId: number;
  title: string;
  status: string;
  daysSinceFirstCharge: number | null;
  /** Qué se puede decidir: devolver (con la liquidación sin aprobar) y liberar (solo lo que llegará a liquidarse, o una liquidación ya aprobada a la entidad). */
  canRefund: boolean;
  canRelease: boolean;
  /** La plataforma lo devolverá sola en la próxima ejecución de la tarea diaria si nadie decide antes (día 78 del primer cobro). */
  autoRefundDue: boolean;
}

export interface OrgStandingView {
  suspensions: Array<{
    id: number;
    reason: SuspensionReason;
    facts: string;
    hidesPublic: boolean;
    correctionDeadline: string | null;
    createdAt: string;
    initiative: { id: number; title: string } | null;
    pendingFunds: PendingFundsRow[];
    decisions: Array<{ initiativeId: number; choice: 'REFUND' | 'RELEASE'; automatic: boolean; decidedAt: string }>;
    /** Solo en la de toda la entidad: lo que hay en su Fondo de actividades y si ya se dejó liquidarlo. */
    fund: { cents: number; released: boolean } | null;
  }>;
  exit: {
    id: number;
    origin: 'ENTITY' | 'KORUM_CLOSURE';
    status: string;
    requestedAt: string;
    closureEffectiveAt: string | null;
    downloadEndsAt: string | null;
    closureShortNotice: string | null;
    /** «Baja operativa» (Sprint 5.20c3b, decisión 216): ya no queda nada en marcha, pero la entidad aún debe algo o tiene contracargos abiertos. */
    operational: boolean;
    /**
     * En los 30 días de descarga ha nacido algo pendiente (una deuda, un contracargo que se le puede reclamar, un pago de deuda que se mueve, un cargo por nacer) o
     * ha vuelto a quedar dinero por mover: el cierre espera, sin plazo, a que quede a 0.
     */
    held: boolean;
    /** A 0 y sin nada en marcha, lo mismo que mira la tarea diaria (y el certificado de saldo cero): en «baja operativa», los 30 días empiezan en su próxima pasada. */
    clear: boolean;
    /** Lo que la entidad debe a KORUM y sus contracargos abiertos que se le pueden reclamar: la baja no termina hasta que los dos sean 0. */
    debtCents: number;
    openCases: number;
    /**
     * Por qué espera cuando no es una deuda ni un contracargo (Sprint 5.20c3c, N89): pagos de deuda que aún se confirman o se devuelven, cargos de devoluciones
     * por nacer y, ya a 0, algo en marcha o dinero por mover a nombre de la entidad. Si sigue así más de 7 días, la alerta `EXIT_WAITING`.
     */
    paymentsInFlight: number;
    chargesPending: number;
    pendingMoney: boolean;
  } | null;
  liveInitiatives: Array<{ id: number; title: string; status: string }>;
  /** Cerrada (`archivedAt`): solo queda abrir su copia bloqueada para una reclamación, una autoridad o la propia entidad. */
  closedAt: string | null;
}

async function activityFundCents(db: Db, organizationId: string): Promise<number> {
  const sums = await db.escrowLedgerEntry.groupBy({ by: ['direction'], where: { account: 'ORG_ACTIVITY_FUND', organizationId }, _sum: { amountCents: true } });
  const debit = sums.find((row) => row.direction === 'DEBIT')?._sum.amountCents ?? 0;
  const credit = sums.find((row) => row.direction === 'CREDIT')?._sum.amountCents ?? 0;
  return naturalBalance('ORG_ACTIVITY_FUND', debit, credit);
}

export async function loadOrgStanding(db: Db, organizationId: string, now: Date = new Date()): Promise<OrgStandingView> {
  const [standing, live, organization, releases] = await Promise.all([
    loadEntityStandingView(db, organizationId, now),
    db.initiative.findMany({ where: { organizationId, status: { notIn: ['CLOSED', 'REFUNDED', 'CANCELLED'] } }, orderBy: { id: 'asc' }, take: 200, select: { id: true, title: true, status: true } }),
    db.organization.findUnique({ where: { id: organizationId }, select: { archivedAt: true } }),
    db.suspensionFundRelease.findMany({ where: { suspension: { organizationId, liftedAt: null } }, select: { suspensionId: true } })
  ]);
  const released = new Set(releases.map((row) => row.suspensionId));
  const entityId = standing.suspensions.find((suspension) => suspension.initiative === null)?.id ?? null;
  const ownSuspended = new Set(standing.suspensions.flatMap((suspension) => (suspension.initiative ? [suspension.initiative.id] : [])));
  const suspensions = await Promise.all(
    standing.suspensions.map(async (suspension) => {
      // La tarjeta de una campaña mira lo que falta por decidir con su suspensión y con la de toda la entidad; la decisión se escribe en las dos (S1).
      const ids = suspension.initiative && entityId !== null ? [suspension.id, entityId] : [suspension.id];
      const pending = await db.initiative.findMany({
        where: {
          organizationId,
          // La tarjeta de la entidad no repite las campañas que tienen su propia suspensión: se deciden en la suya (una sola vez para las dos).
          ...(suspension.initiative ? { id: suspension.initiative.id } : { suspensions: { none: { liftedAt: null } } }),
          OR: [
            {
              ...undecidedUnder(ids),
              AND: { OR: [
                { status: { in: [...REFUNDABLE_SUSPENDED_STATUSES] }, payout: { is: null } },
                { status: { in: [...REFUNDABLE_SUSPENDED_STATUSES] }, payout: { is: { status: 'PENDING_DOUBLE_CHECK' } } },
                { payout: { is: { status: { in: [...SETTLING_PAYOUT_STATUSES] } } } }
              ] }
            },
            // Liberada pero reabierta por un contracargo: solo queda devolverla (R1).
            staleReleaseWhere(ids)
          ]
        },
        orderBy: { id: 'asc' },
        take: 100,
        select: { id: true, title: true, format: true, status: true, firstPayinAt: true, payout: { select: { status: true, destinationType: true } } }
      });
      const rows: PendingFundsRow[] = pending.map((row) => {
        const settling = payoutHasLeft(row.payout?.status);
        const days = row.firstPayinAt ? daysSince(row.firstPayinAt, now) : null;
        return {
          initiativeId: row.id,
          title: row.title,
          status: row.status,
          daysSinceFirstCharge: days,
          canRefund: !settling,
          canRelease: settling ? row.payout?.destinationType === 'ORGANIZATION' : isReleasable(row),
          autoRefundDue: !settling && days !== null && days >= SUSPENDED_FUNDS_AUTO_REFUND_DAY
        };
      });
      return {
        id: suspension.id,
        reason: suspension.reason,
        facts: suspension.facts,
        hidesPublic: suspension.hidesPublic,
        correctionDeadline: suspension.correctionDeadline?.toISOString() ?? null,
        createdAt: suspension.createdAt.toISOString(),
        initiative: suspension.initiative,
        pendingFunds: rows,
        // Lo decidido sobre una campaña con su propia suspensión se enseña en su tarjeta, no también en la de la entidad.
        decisions: suspension.fundsDecisions.filter((decision) => suspension.initiative !== null || !ownSuspended.has(decision.initiativeId)).map((decision) => ({ initiativeId: decision.initiativeId, choice: decision.choice, automatic: decision.automatic, decidedAt: decision.decidedAt.toISOString() })),
        fund: suspension.initiative ? null : { cents: await activityFundCents(db, organizationId), released: released.has(suspension.id) }
      };
    })
  );
  const exit = standing.exit;
  return {
    suspensions,
    exit: exit
      ? {
          id: exit.id,
          origin: exit.origin,
          status: exit.status,
          requestedAt: exit.requestedAt.toISOString(),
          closureEffectiveAt: exit.closureEffectiveAt?.toISOString() ?? null,
          downloadEndsAt: exit.downloadEndsAt?.toISOString() ?? null,
          closureShortNotice: exit.closureShortNotice,
          operational: exit.operational,
          held: exit.status === 'DOWNLOAD_WINDOW' && ((standing.balance !== null && !exitBalanceIsClear(standing.balance)) || standing.pendingMoney),
          clear: standing.certificateAvailable,
          debtCents: standing.balance?.debtCents ?? 0,
          openCases: standing.balance?.openCases ?? 0,
          paymentsInFlight: standing.balance?.paymentsInFlight ?? 0,
          chargesPending: standing.balance?.chargesPending ?? 0,
          pendingMoney: standing.pendingMoney
        }
      : null,
    liveInitiatives: live,
    closedAt: organization?.archivedAt?.toISOString() ?? null
  };
}
