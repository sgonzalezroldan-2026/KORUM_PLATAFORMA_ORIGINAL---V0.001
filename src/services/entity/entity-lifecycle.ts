import { addDays, daysSince, EXIT_DOWNLOAD_DAYS, exitBalanceIsClear, exitNeedsAcknowledgement, SUSPENDED_FUNDS_ALERT_DAY, SUSPENDED_FUNDS_AUTO_REFUND_DAY } from '@/core/entity/standing-rules';
import { raiseAlert, resolveAlertsNotIn } from '@/core/jobs/ops-alerts';
import { inTransaction, isUniqueViolation, type Db } from '@/lib/db';
import { hasEntityWideSuspension, suspendedOnlyForDebt } from '@/repositories/entity-standing';
import { reportError } from '@/lib/error-reporting';
import { anonymizeEntityContent, closeOrganizationInTx } from './entity-closure';
import { entityHasPendingMoney, loadExitBalance } from './exit-balance';
import { flagWaitingExits } from './exit-waiting';
import { runDebtSweep } from '@/services/debts/debt-sweep';
import { queueStandingNotice } from './standing-notices';
import { recordFundsDecision, REFUNDABLE_SUSPENDED_STATUSES, refundSuspendedInitiativeInTx, SETTLING_PAYOUT_STATUSES, staleReleaseWhere, SuspendedFundsError, undecidedUnder } from './suspended-funds';
import { payoutHasLeft } from '@/core/payouts/payout-status';

/**
 * Tarea diaria `ENTITY_LIFECYCLE` (Sprint 5.10d). Cada paso y cada entidad, aislados (un fallo en una no para a las demás):
 *
 * 1. **Bajas:** el aviso de un cierre por KORUM que ya venció pasa a terminar lo que estaba en marcha; una baja sin nada en marcha ni dinero por mover abre sus
 *    30 días de descarga (con aviso); y una cuyos 30 días han pasado se cierra, con aviso. Una baja que pidió la propia entidad **no avanza mientras esté
 *    suspendida entera** (decisión 104: «lo que esté en marcha sigue parado hasta que se aclare»); un cierre decidido por KORUM, sí. Con deuda con KORUM o con
 *    contracargos abiertos que se le pueden reclamar, la baja (también un cierre de KORUM) queda en «baja operativa» y no abre los 30 días ni se cierra hasta
 *    quedar a 0 (Sprint 5.20c3b, decisiones 197 y 216); suspendida solo por una deuda vencida, también llega a la baja operativa, porque sus liquidaciones siguen
 *    (decisión 207), pero los 30 días esperan a que no quede ninguna suspensión.
 * 2. **Dinero de lo suspendido** (decisiones 97 y 100): una campaña suspendida con cobros de hace 75 días o más y sin decidir abre la alerta crítica
 *    `SUSPENDED_FUNDS_WINDOW`; el día 78 la plataforma devuelve sola lo aportado, antes del día 81, que es hasta cuando se supone que se puede devolver. Una liquidación
 *    ya aprobada y el Fondo de actividades solo avisan: su dinero no se devuelve, lo libera (o no) el Super-Admin. **Suspendida solo por una deuda vencida**
 *    (decisión 207, Sprint 5.20c2b), una campaña conseguida no se devuelve sola: la liquidación (o la entrega automática del día 85) descuenta antes toda la
 *    deuda que quepa y solo entrega a la entidad si eso levanta la suspensión. La alerta se abre igual y lo dice; con el Fondo, lo mismo.
 */

const DAY_MS = 86_400_000;

const systemAudit = (tx: Db, organizationId: string, action: string, targetType: string, targetId: string, metadata: Record<string, string | number | boolean | null>) =>
  tx.auditLog.create({ data: { actorType: 'SYSTEM', organizationId, action, targetType, targetId, metadataJson: metadata } });

/** La fila de la entidad, bloqueada: una decisión del Super-Admin o un levantamiento simultáneos esperan su turno (auditoría financiera del 5.10d, H4 y H11). */
const lockOrganization = (tx: Db, organizationId: string, now: Date) => tx.organization.updateMany({ where: { id: organizationId }, data: { updatedAt: now } });

/**
 * Bloquea todas las iniciativas de la entidad, por orden de `id`, sin cambiar su `updatedAt` (N80): escribe la fecha que ya tienen, y si otra transacción la
 * cambió entre la lectura y el bloqueo, la condición ya no se cumple y se vuelve a leer esa fila.
 */
async function lockInitiativesInOrder(tx: Db, organizationId: string): Promise<void> {
  const rows = await tx.initiative.findMany({ where: { organizationId }, select: { id: true }, orderBy: { id: 'asc' } });
  for (const { id } of rows) {
    for (let attempt = 0; ; attempt += 1) {
      const current = await tx.initiative.findUnique({ where: { id }, select: { updatedAt: true } });
      if (!current) break;
      const { count } = await tx.initiative.updateMany({ where: { id, updatedAt: current.updatedAt }, data: { updatedAt: current.updatedAt } });
      if (count === 1) break;
      if (attempt >= 2) throw new Error(`No se ha podido bloquear la iniciativa ${id}: cambia sin parar`);
    }
  }
}

/**
 * Suspendida entera por algo que no es una deuda vencida. Suspendida solo por la deuda (decisión 207), sus liquidaciones siguen y lo que queda en marcha termina:
 * su baja puede quedar en «baja operativa» y avisarse (decisión 216). Abrir los 30 días o cerrarla sigue esperando a que no quede ninguna suspensión.
 */
const suspendedBeyondDebt = async (db: Db, organizationId: string) =>
  (await db.organizationSuspension.count({ where: { organizationId, initiativeId: null, liftedAt: null, reason: { not: 'OVERDUE_DEBT' } } })) > 0;

export interface LifecycleResult {
  noticesEnded: number;
  /** Bajas que han quedado en «baja operativa»: nada en marcha, pero con deuda o contracargos abiertos (Sprint 5.20c3b, decisión 216). */
  operational: number;
  downloadWindows: number;
  /** Avisos de deudas escritos y entidades con la alerta del cobro entero abierta (Sprint 5.20c). */
  debtNotices: number;
  debtAlerts: number;
  closed: number;
  /** Bajas que llevan más de 7 días esperando sin deuda ni contracargos que lo expliquen, con su alerta `EXIT_WAITING` abierta (Sprint 5.20c3c, N89). */
  exitWaiting: number;
  fundAlerts: number;
  autoRefunds: number;
  errors: number;
  outbox: number[];
}

export async function advanceEntityExits(db: Db, now: Date, limit: number, result: LifecycleResult): Promise<void> {
  // 1a. Aviso de cierre vencido.
  const noticed = await db.organizationExit.findMany({ where: { status: 'NOTICE', closureEffectiveAt: { lte: now } }, take: limit, select: { id: true, organizationId: true } });
  for (const exit of noticed) {
    await guarded(result, async () =>
      inTransaction(db, async (tx) => {
        await lockOrganization(tx, exit.organizationId, now);
        const { count } = await tx.organizationExit.updateMany({ where: { id: exit.id, status: 'NOTICE' }, data: { status: 'WINDING_DOWN' } });
        if (count === 1) {
          await systemAudit(tx, exit.organizationId, 'organization.closure_effective', 'OrganizationExit', String(exit.id), { exitId: exit.id });
          result.noticesEnded += 1;
        }
      })
    );
  }

  // 1b. Termina lo que estaba en marcha: empiezan los 30 días de descarga. Si la entidad aún debe algo a KORUM o tiene contracargos abiertos, queda antes en «baja
  // operativa» (decisiones 197 y 216, también en un cierre de KORUM): se anota y se avisa una vez, y la baja espera, sin plazo máximo, a que quede a 0.
  const winding = (afterId: number) =>
    db.organizationExit.findMany({ where: { status: 'WINDING_DOWN', id: { gt: afterId } }, orderBy: { id: 'asc' }, take: limit, select: { id: true, organizationId: true, origin: true, operationalAt: true } });
  await everyPage(winding, limit, async (exit) => {
    const before = result.operational + result.downloadWindows;
    await guarded(result, async () => {
      // Una baja que ya está en «baja operativa» y sigue sin quedar a 0 se salta con solo leer lo pendiente: puede esperar meses y se mira cada día.
      if (exit.operationalAt !== null && !exitBalanceIsClear(await loadExitBalance(db, exit.organizationId, now))) return;
      if (exit.origin === 'ENTITY' && (await suspendedBeyondDebt(db, exit.organizationId))) return;
      if (await entityHasPendingMoney(db, exit.organizationId, now)) return;
      await inTransaction(db, async (tx) => {
        await lockOrganization(tx, exit.organizationId, now);
        if (exit.origin === 'ENTITY' && (await suspendedBeyondDebt(tx, exit.organizationId))) return;
        if (await entityHasPendingMoney(tx, exit.organizationId, now)) return;
        const balance = await loadExitBalance(tx, exit.organizationId, now);
        if (!exitBalanceIsClear(balance)) {
          // Solo un pago a KORUM desde el panel que aún se mueve (su aviso puede llegar en minutos, o falta devolver lo que sobró): se espera sin avisar de nada.
          if (!exitNeedsAcknowledgement(balance)) return;
          const { count } = await tx.organizationExit.updateMany({ where: { id: exit.id, status: 'WINDING_DOWN', operationalAt: null }, data: { operationalAt: now } });
          if (count !== 1) return;
          await systemAudit(tx, exit.organizationId, 'organization.exit_operational', 'OrganizationExit', String(exit.id), { exitId: exit.id, debtCents: balance.debtCents, openCases: balance.openCases });
          result.outbox.push(
            ...(await queueStandingNotice(tx, exit.organizationId, `operational:${exit.id}`, { stage: 'EXIT_OPERATIONAL', occurredAt: now, debtCents: String(balance.debtCents), openCases: String(balance.openCases) }))
          );
          result.operational += 1;
          return;
        }
        // Sin nada pendiente, los 30 días no empiezan con la entidad aún suspendida (decisión 104): una suspensión por deuda se levanta sola al pagarla.
        if (exit.origin === 'ENTITY' && (await hasEntityWideSuspension(tx, exit.organizationId))) return;
        const endsAt = addDays(now, EXIT_DOWNLOAD_DAYS);
        const { count } = await tx.organizationExit.updateMany({ where: { id: exit.id, status: 'WINDING_DOWN' }, data: { status: 'DOWNLOAD_WINDOW', downloadStartsAt: now, downloadEndsAt: endsAt } });
        if (count !== 1) return;
        await systemAudit(tx, exit.organizationId, 'organization.exit_download_started', 'OrganizationExit', String(exit.id), { exitId: exit.id, downloadEndsAt: endsAt.toISOString() });
        result.outbox.push(...(await queueStandingNotice(tx, exit.organizationId, `download:${exit.id}`, { stage: 'DOWNLOAD_WINDOW', occurredAt: now, downloadEndsAt: endsAt })));
        result.downloadWindows += 1;
      });
    });
    return result.operational + result.downloadWindows > before;
  });

  // 1c. Pasados los 30 días: limpieza por lotes y cierre del acceso. Si falla, alerta para el Super-Admin (no se queda solo en el registro de errores).
  const due = (afterId: number) =>
    db.organizationExit.findMany({ where: { status: 'DOWNLOAD_WINDOW', downloadEndsAt: { lte: now }, id: { gt: afterId } }, orderBy: { id: 'asc' }, take: limit, select: { id: true, organizationId: true, origin: true } });
  await everyPage(due, limit, async (exit) => {
    try {
      // Con la fila de la entidad bloqueada en cada lote: una suspensión que llegue a la vez se ve antes de borrar nada, que no tiene vuelta atrás (decisión 104).
      // Tampoco se limpia ni se cierra si en los 30 días ha nacido una deuda o se ha abierto un contracargo que se le puede reclamar (decisión 216), ni con dinero
      // que haya vuelto a entrar (un cobro tardío), que revisa el Super-Admin: espera, con el panel abierto.
      const blocked = async (tx: Db) => {
        // Orden único de bloqueos (Sprint 5.11b, P18.7): sus iniciativas antes que la entidad, como la liquidación y la deuda por incumplimiento; el cierre las
        // cambia todas después. Sin tocar su fecha (N80): una baja que espera no aplaza la purga de la portería.
        await lockInitiativesInOrder(tx, exit.organizationId);
        await lockOrganization(tx, exit.organizationId, now);
        if (exit.origin === 'ENTITY' && (await hasEntityWideSuspension(tx, exit.organizationId))) return true;
        if (!exitBalanceIsClear(await loadExitBalance(tx, exit.organizationId, now))) return true;
        if (await entityHasPendingMoney(tx, exit.organizationId, now)) {
          await raiseAlert(tx, { type: 'ESCROW_LEFTOVER', severity: 'CRITICAL', dedupeKey: `ENTITY_EXIT_MONEY:${exit.id}`, organizationId: exit.organizationId, targetType: 'OrganizationExit', targetId: String(exit.id), detail: { exitId: exit.id } }, now);
          return true;
        }
        return false;
      };
      // Ideas y firmas, por lotes (en una entidad grande no caben en una sola transacción: auditoría de seguridad del 5.10d, M5); el último lote y el cierre, en la
      // misma transacción (N90). Es idempotente y ya tocaba: han pasado los 30 días.
      const outcome = await anonymizeEntityContent(db, exit.organizationId, blocked, async (tx) => {
        const { count } = await tx.organizationExit.updateMany({ where: { id: exit.id, status: 'DOWNLOAD_WINDOW' }, data: { status: 'CLOSED', closedAt: now } });
        if (count !== 1) return false;
        // El aviso sale antes de dar de baja los cargos y de vaciar el email general: llega a quienes firmaban.
        result.outbox.push(...(await queueStandingNotice(tx, exit.organizationId, `closed:${exit.id}`, { stage: 'CLOSED', occurredAt: now })));
        const summary = await closeOrganizationInTx(tx, exit.organizationId, now);
        await systemAudit(tx, exit.organizationId, 'organization.exit_closed', 'OrganizationExit', String(exit.id), { exitId: exit.id, ...summary });
        return true;
      });
      // Parada antes de limpiar nada: sigue esperando y no cuenta como avance.
      if (outcome.stopped && outcome.ideas + outcome.signatures === 0) return false;
      const closed = outcome.finished === true;
      if (closed) result.closed += 1;
      return true;
    } catch (error) {
      result.errors += 1;
      reportError(error, { stage: 'entity-lifecycle-close', exitId: exit.id });
      await raiseAlert(db, { type: 'JOB_FAILED', severity: 'CRITICAL', dedupeKey: `ENTITY_CLOSE:${exit.id}`, organizationId: exit.organizationId, targetType: 'OrganizationExit', targetId: String(exit.id), detail: { exitId: exit.id, error: error instanceof Error ? error.name : 'Error' } }, now).catch(() => undefined);
      return true;
    }
  });
}

/**
 * Las bajas de una fase, por páginas de `limit` (Sprint 5.20c3b): una baja operativa, o una cuyo cierre espera a que la entidad quede a 0, puede seguir semanas o
 * meses en su fase (decisión 216, sin plazo máximo), y leer solo las `limit` primeras dejaría sin mirar nunca a las que vienen detrás. Las que esperan se saltan
 * y se sigue leyendo; las que avanzan (`work` devuelve `true`) cuentan, y con `limit` de ellas la pasada para: el resto, en la siguiente.
 */
export async function everyPage<T extends { id: number }>(read: (afterId: number) => Promise<T[]>, limit: number, work: (exit: T) => Promise<boolean>): Promise<void> {
  let afterId = 0;
  let advanced = 0;
  for (;;) {
    const page = await read(afterId);
    for (const exit of page) {
      if (await work(exit)) advanced += 1;
      if (advanced >= limit) return;
    }
    const last = page.at(-1);
    if (page.length < limit || !last) return;
    afterId = last.id;
  }
}

export async function guardSuspendedFunds(db: Db, now: Date, limit: number, result: LifecycleResult): Promise<void> {
  const alertFrom = new Date(now.getTime() - SUSPENDED_FUNDS_ALERT_DAY * DAY_MS);
  const suspensions = await db.organizationSuspension.findMany({ where: { liftedAt: null }, orderBy: { id: 'asc' }, select: { id: true, organizationId: true, initiativeId: true, fundRelease: { select: { id: true } } } });
  const activeKeys: string[] = [];
  const seen = new Set<number>();
  let handled = 0;
  const alert = (suspension: { id: number; organizationId: string }, key: string, targetType: string, targetId: string, detail: Record<string, string | number>) =>
    raiseAlert(db, { type: 'SUSPENDED_FUNDS_WINDOW', severity: 'CRITICAL', dedupeKey: key, organizationId: suspension.organizationId, targetType, targetId, detail: { suspensionId: suspension.id, ...detail } }, now);

  for (const suspension of suspensions) {
    const initiatives = await db.initiative.findMany({
      where: {
        organizationId: suspension.organizationId,
        ...(suspension.initiativeId === null ? {} : { id: suspension.initiativeId }),
        firstPayinAt: { not: null, lte: alertFrom },
        OR: [
          {
            ...undecidedUnder([suspension.id]),
            AND: { OR: [
              { status: { in: [...REFUNDABLE_SUSPENDED_STATUSES] }, payout: { is: null } },
              { status: { in: [...REFUNDABLE_SUSPENDED_STATUSES] }, payout: { is: { status: 'PENDING_DOUBLE_CHECK' } } },
              // Ya aprobada: su dinero está en lo debido a la entidad y solo se puede liberar; se avisa, nunca se devuelve sola (auditoría financiera del 5.10d, H3).
              { payout: { is: { status: { in: [...SETTLING_PAYOUT_STATUSES] } } } }
            ] }
          },
          // Liberada pero reabierta por un contracargo: su liberación ya no sirve y se trata como sin decidir (R1).
          staleReleaseWhere([suspension.id])
        ]
      },
      orderBy: { firstPayinAt: 'asc' },
      select: { id: true, title: true, status: true, firstPayinAt: true, payout: { select: { status: true } }, suspensionFunds: { where: { suspensionId: suspension.id }, select: { id: true } } }
    });
    for (const initiative of initiatives) {
      if (handled >= limit) break;
      // Sin decidir con la suspensión de la entidad y con la suya: se trata una vez (la devolución se escribe en las dos).
      if (seen.has(initiative.id)) continue;
      seen.add(initiative.id);
      handled += 1;
      const days = daysSince(initiative.firstPayinAt!, now);
      const dedupeKey = `SUSPENDED_FUNDS_WINDOW:${suspension.id}:${initiative.id}`;
      // La clave cuenta como activa desde ya: un fallo al devolver nunca cierra la alerta (H1). Cuando haya decisión, la consulta deja de traerla.
      activeKeys.push(dedupeKey);
      const settling = payoutHasLeft(initiative.payout?.status);
      // Conseguida y suspendida solo por una deuda vencida (decisión 207): su liquidación sigue y descuenta la deuda; nunca se devuelve sola.
      const debtOnly = !settling && initiative.status === 'GOAL_REACHED' && (await suspendedOnlyForDebt(db, suspension.organizationId, { initiativeId: initiative.id }, now));
      if (days < SUSPENDED_FUNDS_AUTO_REFUND_DAY || settling || debtOnly) {
        await alert(suspension, dedupeKey, 'Initiative', String(initiative.id), {
          initiativeId: initiative.id,
          daysSinceFirstCharge: days,
          ...(settling ? { blocked: 'ALREADY_SETTLED' } : debtOnly ? { debtOnly: 1 } : { autoRefundOn: addDays(initiative.firstPayinAt!, SUSPENDED_FUNDS_AUTO_REFUND_DAY).toISOString() })
        });
        result.fundAlerts += 1;
        continue;
      }
      // Día 78: nadie ha decidido. La plataforma devuelve sola, antes de que deje de poder hacerlo.
      await guarded(result, async () => {
        try {
          await inTransaction(db, async (tx) => {
            // Primero la campaña y después la entidad, como toda operación de dinero que bloquea las dos (Sprint 5.11b, P18 (10) (b)); ya con la entidad bloqueada se
            // comprueba que la suspensión sigue activa (un levantamiento a la vez no acaba en una devolución, H4).
            await tx.initiative.updateMany({ where: { id: initiative.id }, data: { ticketsHeld: { increment: 0 } } });
            await lockOrganization(tx, suspension.organizationId, now);
            const live = await tx.organizationSuspension.count({ where: { id: suspension.id, liftedAt: null } });
            if (live === 0) return;
            const stillPending = await tx.initiative.count({
              where: {
                id: initiative.id,
                OR: [{ ...undecidedUnder([suspension.id]), status: { in: [...REFUNDABLE_SUSPENDED_STATUSES] } }, staleReleaseWhere([suspension.id])]
              }
            });
            // Otra cosa la ha resuelto mientras tanto (un cobro que vuelve a lograr la meta, o el Super-Admin que ya decidió): no se toca.
            if (stillPending === 0) return;
            // Una liberación que ya no sirve no se reescribe (lo decidido no se cambia): la devolución queda en la auditoría como que la sustituye.
            const supersedesRelease = initiative.suspensionFunds.length > 0;
            // En cada suspensión activa que la cubre y aún no lo tiene decidido (lo ya decidido no se reescribe).
            await recordFundsDecision(tx, { organizationId: suspension.organizationId, initiativeId: initiative.id, choice: 'REFUND', decidedById: null, now });
            const outcome = await refundSuspendedInitiativeInTx(tx, initiative.id, null, now);
            await systemAudit(tx, suspension.organizationId, 'organization.suspension_funds_decided', 'Initiative', String(initiative.id), { suspensionId: suspension.id, initiativeId: initiative.id, choice: 'REFUND', outcome, automatic: true, supersedesRelease });
            result.outbox.push(...(await queueStandingNotice(tx, suspension.organizationId, `funds:${suspension.id}:${initiative.id}`, { stage: 'FUNDS_REFUND', occurredAt: now, initiativeTitle: initiative.title })));
            result.autoRefunds += 1;
          });
        } catch (error) {
          if (isUniqueViolation(error)) return;
          await alert(suspension, dedupeKey, 'Initiative', String(initiative.id), { initiativeId: initiative.id, daysSinceFirstCharge: days, blocked: error instanceof SuspendedFundsError ? error.reason : 'ERROR' });
          if (error instanceof SuspendedFundsError) return;
          throw error;
        }
      });
    }

    // El Fondo de actividades de una entidad suspendida entera (decisión 100): solo alerta. Sin decisión no pasa nada automático.
    if (suspension.initiativeId === null && !suspension.fundRelease && handled < limit) {
      const fund = await fundAtRisk(db, suspension.organizationId);
      if (fund.cents > 0 && fund.oldestChargeAt && fund.oldestChargeAt <= alertFrom) {
        handled += 1;
        const dedupeKey = `SUSPENDED_FUNDS_WINDOW:${suspension.id}:fund`;
        activeKeys.push(dedupeKey);
        const debtOnly = await suspendedOnlyForDebt(db, suspension.organizationId, 'FUND', now);
        await alert(suspension, dedupeKey, 'Organization', suspension.organizationId, { fundCents: fund.cents, daysSinceFirstCharge: daysSince(fund.oldestChargeAt, now), ...(fund.settling ? { blocked: 'ALREADY_SETTLED' } : {}), ...(debtOnly ? { debtOnly: 1 } : {}) });
        result.fundAlerts += 1;
      }
    }
  }
  if (handled < limit) await resolveAlertsNotIn(db, 'SUSPENDED_FUNDS_WINDOW', activeKeys, now);
}

/**
 * Lo que una entidad suspendida tiene parado en su Fondo de actividades y el cobro más antiguo detrás (auditoría financiera del 5.10d, R2 y R3): lo que sigue en el Fondo,
 * contado por comercio (el cobro más antiguo de un comercio que aún tiene saldo, no el de uno ya liquidado), y las liquidaciones del Fondo aprobadas antes de suspender, cuyo
 * dinero ya está en lo debido a la entidad y no sale sin liberarlo.
 */
async function fundAtRisk(db: Db, organizationId: string): Promise<{ cents: number; oldestChargeAt: Date | null; settling: boolean }> {
  const sums = await db.escrowLedgerEntry.groupBy({ by: ['sponsorId', 'direction'], where: { account: 'ORG_ACTIVITY_FUND', organizationId }, _sum: { amountCents: true } });
  const bySponsor = new Map<number, number>();
  for (const row of sums) {
    if (row.sponsorId === null) continue;
    const signed = (row.direction === 'CREDIT' ? 1 : -1) * (row._sum.amountCents ?? 0);
    bySponsor.set(row.sponsorId, (bySponsor.get(row.sponsorId) ?? 0) + signed);
  }
  const withMoney = [...bySponsor].filter(([, cents]) => cents > 0);
  const inFund = withMoney.reduce((total, [, cents]) => total + cents, 0);
  const oldestDeposit = withMoney.length > 0
    ? await db.activityFundDeposit.findFirst({ where: { organizationId, sponsorId: { in: withMoney.map(([id]) => id) } }, orderBy: { contribution: { createdAt: 'asc' } }, select: { contribution: { select: { createdAt: true } } } })
    : null;
  const settlingPayouts = await db.activityFundPayout.findMany({ where: { organizationId, status: { in: ['APPROVED', 'PROCESSING', 'FAILED'] } }, select: { amountCents: true, debtCollectedCents: true, splits: { select: { contribution: { select: { createdAt: true } } } } } });
  // Lo descontado de la deuda con KORUM ya no es de la entidad ni sale hacia ella (Sprint 5.20c2b): solo cuenta lo que falta por enviar.
  const settlingCents = settlingPayouts.reduce((total, payout) => total + payout.amountCents - payout.debtCollectedCents, 0);
  const dates = [oldestDeposit?.contribution.createdAt, ...settlingPayouts.flatMap((payout) => payout.splits.map((split) => split.contribution.createdAt))].filter((date): date is Date => date !== undefined);
  const oldestChargeAt = dates.length > 0 ? new Date(Math.min(...dates.map((date) => date.getTime()))) : null;
  return { cents: inFund + settlingCents, oldestChargeAt, settling: settlingCents > 0 };
}

async function guarded(result: LifecycleResult, work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
  } catch (error) {
    result.errors += 1;
    reportError(error, { stage: 'entity-lifecycle' });
  }
}

export async function runEntityLifecycle(db: Db, now: Date, limit: number): Promise<LifecycleResult> {
  const result: LifecycleResult = { noticesEnded: 0, operational: 0, downloadWindows: 0, debtNotices: 0, debtAlerts: 0, closed: 0, exitWaiting: 0, fundAlerts: 0, autoRefunds: 0, errors: 0, outbox: [] };
  await advanceEntityExits(db, now, limit, result);
  await guardSuspendedFunds(db, now, limit, result);
  // Deudas con KORUM (Sprint 5.20c, decisión 190): sus avisos y la alerta del cobro entero.
  const debts = await runDebtSweep(db, now, limit);
  result.debtNotices = debts.notices;
  result.debtAlerts = debts.fullCollectionAlerts;
  result.errors += debts.errors;
  // Después de todo lo anterior, para mirar cada baja ya como queda hoy (Sprint 5.20c3c, N89). Protegida como las demás etapas: un fallo no tira los emails
  // de lo ya hecho.
  await guarded(result, async () => {
    const waiting = await flagWaitingExits(db, now);
    result.exitWaiting = waiting.open;
    result.errors += waiting.errors;
  });
  return result;
}
