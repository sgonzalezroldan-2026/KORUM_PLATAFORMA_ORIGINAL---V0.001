import { debtStage, dueDebtNotice, governingDebt, type DebtNotice } from '@/core/finance/entity-debt-rules';
import { raiseAlert, resolveAlertsNotIn } from '@/core/jobs/ops-alerts';
import { inTransaction, type Db } from '@/lib/db';
import { reportError } from '@/lib/error-reporting';
import { queueDebtNotice } from './debt-notices';

/**
 * Repaso diario de las deudas de la entidad con KORUM (Sprint 5.20c, decisión 190), dentro de `ENTITY_LIFECYCLE`:
 *
 * - **Avisos:** a cada deuda viva le toca, como mucho, un aviso al día: el último que ya ha llegado (a los 15 días del primero, 7 días y 1 día antes del plazo,
 *   al vencer y en el cobro entero). Cada aviso sale una sola vez (su clave), así que repasarlas todas cada día no repite nada. El del cobro entero solo sale cuando
 *   la entidad está de verdad en esa etapa, que decide su deuda más antigua (decisión 191): mientras no, una deuda más nueva se queda en el de vencida.
 * - **Alerta del cobro entero:** una entidad cuya deuda más antigua ya se cobra entera (60 días desde el aviso, o lo que diga el motor de reglas) abre en la
 *   consola la alerta `ENTITY_DEBT_FULL_COLLECTION`, para que el Super-Admin la llame; se cierra sola cuando deja de estarlo (pagada, rebajada o con el plazo
 *   ampliado).
 *
 * El bloqueo de publicar no necesita la tarea: se mira en el momento de publicar (`hasOverdueDebt`).
 */

export interface DebtSweepResult {
  notices: number;
  fullCollectionAlerts: number;
  errors: number;
}

const ALERT_PREFIX = 'ENTITY_DEBT_FULL_COLLECTION:';

/** El aviso que toca a una deuda, sin anunciar el cobro entero mientras la deuda más antigua de la entidad no esté en esa etapa (decisión 191). */
async function noticeFor(
  tx: Db,
  debt: { id: number; organizationId: string; noticeAt: Date; originalDueAt: Date; originalFullCollectionAt: Date; dueAt: Date },
  now: Date
): Promise<DebtNotice> {
  const notice = dueDebtNotice(debt, now);
  if (notice.kind !== 'FULL') return notice;
  const oldest = await tx.entityDebt.findFirst({ where: { organizationId: debt.organizationId, settledAt: null }, orderBy: [{ noticeAt: 'asc' }, { id: 'asc' }], select: { noticeAt: true, originalDueAt: true, originalFullCollectionAt: true, dueAt: true } });
  if (!oldest || debtStage(oldest, now) === 'FULL') return notice;
  return { kind: 'OVERDUE', key: notice.key.replace(':full:', ':overdue:') };
}

export async function runDebtSweep(db: Db, now: Date, batchSize: number): Promise<DebtSweepResult> {
  const result: DebtSweepResult = { notices: 0, fullCollectionAlerts: 0, errors: 0 };
  const full = new Map<string, { debts: number; outstandingCents: number }>();
  // La etapa de cobro de cada entidad la decide su deuda viva más antigua (decisión 191).
  const live = await db.entityDebt.findMany({ where: { settledAt: null }, select: { id: true, organizationId: true, outstandingCents: true, noticeAt: true, originalDueAt: true, originalFullCollectionAt: true, dueAt: true } });
  for (const organizationId of new Set(live.map((debt) => debt.organizationId))) {
    const own = live.filter((debt) => debt.organizationId === organizationId);
    const oldest = governingDebt(own);
    if (oldest && debtStage(oldest, now) === 'FULL') full.set(organizationId, { debts: own.length, outstandingCents: own.reduce((sum, debt) => sum + debt.outstandingCents, 0) });
  }
  let cursor = 0;
  for (;;) {
    const debts = await db.entityDebt.findMany({
      where: { settledAt: null, id: { gt: cursor } },
      orderBy: { id: 'asc' },
      take: Math.max(1, batchSize),
      select: { id: true, organizationId: true, initiativeId: true, origin: true }
    });
    if (debts.length === 0) break;
    for (const debt of debts) {
      cursor = debt.id;
      try {
        // Con la deuda bloqueada: una liquidación que la está cobrando a la vez espera, y el aviso dice lo que queda de verdad (o no sale si ya está pagada).
        result.notices += await inTransaction(db, async (tx) => {
          const { count } = await tx.entityDebt.updateMany({ where: { id: debt.id, settledAt: null }, data: { updatedAt: now } });
          if (count === 0) return 0;
          const fresh = await tx.entityDebt.findUniqueOrThrow({ where: { id: debt.id }, select: { outstandingCents: true, noticeAt: true, originalDueAt: true, originalFullCollectionAt: true, dueAt: true, publishBlockLiftedAt: true } });
          const notice = await noticeFor(tx, { id: debt.id, organizationId: debt.organizationId, ...fresh }, now);
          const written = await queueDebtNotice(tx, { ...debt, ...fresh }, notice);
          return written > 0 ? 1 : 0;
        });
      } catch (error) {
        result.errors += 1;
        reportError(error, { stage: 'debt-sweep', debtId: debt.id });
      }
    }
    if (debts.length < batchSize) break;
  }

  const active: string[] = [];
  for (const [organizationId, summary] of full) {
    const dedupeKey = `${ALERT_PREFIX}${organizationId}`;
    active.push(dedupeKey);
    await raiseAlert(db, { type: 'ENTITY_DEBT_FULL_COLLECTION', severity: 'WARNING', dedupeKey, organizationId, targetType: 'Organization', targetId: organizationId, detail: { debts: summary.debts, outstandingCents: summary.outstandingCents } }, now);
  }
  result.fullCollectionAlerts = active.length;
  await resolveAlertsNotIn(db, 'ENTITY_DEBT_FULL_COLLECTION', active, now, ALERT_PREFIX);
  return result;
}
