import { EXIT_WAITING_ALERT_DAYS, exitBalanceIsClear, exitNeedsAcknowledgement } from '@/core/entity/standing-rules';
import { raiseAlert, resolveAlertsNotIn } from '@/core/jobs/ops-alerts';
import type { Db } from '@/lib/db';
import { reportError } from '@/lib/error-reporting';
import { entityHasPendingMoney, loadExitBalance } from './exit-balance';

const DAY_MS = 86_400_000;
const PAGE = 200;

/** Lo más reciente de varias fechas (las que existan). */
const latest = (...dates: Array<Date | null | undefined>): Date | null =>
  dates.reduce<Date | null>((max, date) => (date && (max === null || date > max) ? date : max), null);

/**
 * Alerta `EXIT_WAITING` (Sprint 5.20c3c, N89), para que una baja no espere sin que nadie lo vea. Mira las bajas que ya no tienen nada en marcha («baja operativa»)
 * y las que ya pasaron sus 30 días de descarga, y abre la alerta (aviso, no crítica) en las que llevan más de `EXIT_WAITING_ALERT_DAYS` días esperando **sin una
 * deuda ni un contracargo que lo explique**: un pago de deuda que no termina de confirmarse o de devolverse, un cargo de devoluciones que no nace o, en «baja
 * operativa», algo que sigue en marcha o dinero que no se mueve.
 *
 * - Con deuda o contracargos abiertos, la espera es la regla (decisión 216) y se ve en «Deudas» y en «Contracargos»: no avisa.
 * - Una baja pedida por la entidad y suspendida entera espera a que KORUM levante la suspensión (decisión 104): lo decide el Super-Admin y no avisa.
 * - Pasados los 30 días, el dinero que vuelve a entrar ya abre su alerta crítica (`ESCROW_LEFTOVER`, al intentar cerrar): no se repite aquí.
 *
 * Desde cuándo espera: lo último entre que quedó en «baja operativa» (o el final de sus 30 días), la última deuda saldada y el último contracargo cerrado. Se cierra
 * sola cuando deja de esperar. Solo lee y cada baja va aislada: un fallo deja su alerta como estaba y cuenta en `errors`.
 */
export async function flagWaitingExits(db: Db, now: Date): Promise<{ open: number; errors: number }> {
  const keys: string[] = [];
  let raised = 0;
  let errors = 0;
  let afterId = 0;
  for (;;) {
    const page = await db.organizationExit.findMany({
      where: { id: { gt: afterId }, OR: [{ status: 'WINDING_DOWN', operationalAt: { not: null } }, { status: 'DOWNLOAD_WINDOW', downloadEndsAt: { lte: now } }] },
      orderBy: { id: 'asc' },
      take: PAGE,
      select: { id: true, organizationId: true, origin: true, status: true, operationalAt: true, downloadEndsAt: true }
    });
    for (const exit of page) {
      const key = `EXIT_WAITING:${exit.id}`;
      try {
        const reasons = await waitingReasons(db, exit, now);
        if (reasons === null) continue;
        const [settled, resolved] = await Promise.all([
          db.entityDebt.aggregate({ where: { organizationId: exit.organizationId, settledAt: { not: null } }, _max: { settledAt: true } }),
          db.chargebackCase.aggregate({ where: { organizationId: exit.organizationId, resolvedAt: { not: null } }, _max: { resolvedAt: true } })
        ]);
        const since = latest(exit.status === 'WINDING_DOWN' ? exit.operationalAt : exit.downloadEndsAt, settled._max.settledAt, resolved._max.resolvedAt);
        if (since === null || now.getTime() - since.getTime() < EXIT_WAITING_ALERT_DAYS * DAY_MS) continue;
        keys.push(key);
        await raiseAlert(
          db,
          { type: 'EXIT_WAITING', severity: 'WARNING', dedupeKey: key, organizationId: exit.organizationId, targetType: 'OrganizationExit', targetId: String(exit.id), detail: { exitId: exit.id, status: exit.status, waitingSince: since.toISOString(), ...reasons } },
          now
        );
        raised += 1;
      } catch (error) {
        // Sin saber si sigue esperando, su alerta se queda como estaba.
        keys.push(key);
        errors += 1;
        reportError(error, { stage: 'entity-lifecycle-exit-waiting', exitId: exit.id });
      }
    }
    const last = page.at(-1);
    if (page.length < PAGE || !last) break;
    afterId = last.id;
  }
  await resolveAlertsNotIn(db, 'EXIT_WAITING', keys, now);
  // Las que fallaron conservan su alerta, pero no se cuentan como abiertas.
  return { open: raised, errors };
}

/** Lo que la hace esperar sin deuda ni contracargos, o `null` si no espera por eso (o la espera ya se ve en otra parte). */
async function waitingReasons(
  db: Db,
  exit: { organizationId: string; origin: 'ENTITY' | 'KORUM_CLOSURE'; status: string },
  now: Date
): Promise<{ paymentsInFlight: number; chargesPending: number; pendingMoney: boolean } | null> {
  const balance = await loadExitBalance(db, exit.organizationId, now);
  if (exitNeedsAcknowledgement(balance)) return null;
  if (exit.origin === 'ENTITY' && (await db.organizationSuspension.count({ where: { organizationId: exit.organizationId, initiativeId: null, liftedAt: null } })) > 0) return null;
  if (!exitBalanceIsClear(balance)) return { paymentsInFlight: balance.paymentsInFlight, chargesPending: balance.chargesPending, pendingMoney: false };
  if (exit.status !== 'WINDING_DOWN') return null;
  return (await entityHasPendingMoney(db, exit.organizationId, now)) ? { paymentsInFlight: 0, chargesPending: 0, pendingMoney: true } : null;
}
