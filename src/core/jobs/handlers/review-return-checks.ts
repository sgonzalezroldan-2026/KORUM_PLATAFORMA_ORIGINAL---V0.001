import { chargebackReference } from '@/core/finance/chargeback-review-rules';
import { reviewPendingCents, reviewReturnAlertKey, reviewReturnDueDate, reviewReturnSeverity } from '@/core/finance/chargeback-case-review-rules';
import { getBalancesByOrganization } from '@/core/finance/ledger-balances';
import { isRootDb, type Db } from '@/lib/db';
import { raiseAlert, resolveAlertsNotIn } from '../ops-alerts';

/**
 * Conciliación diaria de lo que KORUM debe a las entidades tras revisar un contracargo a su favor (Sprint 5.20c3c, N35; Regla 02 §3). Por entidad, lo que el
 * libro mayor dice que les debe (`ORG_REVIEW_RETURNS_PAYABLE`: lo que pagaron de cada deuda revisada, menos lo que su banco les devolvió de esos pagos y lo ya
 * transferido) tiene que ser lo que falta transferir según sus revisiones. Una diferencia abre la alerta crítica `RECONCILIATION_MISMATCH` de esa entidad; cuadrada,
 * se cierra. Además mantiene una alerta `CHARGEBACK_REVIEW_RETURN_PENDING` por cada transferencia que sigue sin hacerse (la reabre si alguien la cerró sin
 * hacerla) y cierra las que ya no hacen falta. Desde el Sprint 5.20c3d (decisión 227), cada una con su fecha límite (10 días hábiles desde la revisión) y crítica
 * cuando quedan 2 días hábiles o menos.
 */

const PREFIX = 'RECONCILIATION_MISMATCH:REVIEW_RETURNS:';
const PENDING_PREFIX = 'CHARGEBACK_REVIEW_RETURN_PENDING:review:';

/** Las dos lecturas del mismo instante: una revisión o una transferencia entre una y otra darían una falsa alerta crítica. */
async function readSnapshot(db: Db) {
  const read = async (tx: Db) => {
    const balances = await getBalancesByOrganization(tx, ['ORG_REVIEW_RETURNS_PAYABLE']);
    const reviews = await tx.chargebackCaseReview.findMany({
      where: { outcome: 'IN_FAVOR', returnCents: { gt: 0 } },
      select: { id: true, caseId: true, debtId: true, organizationId: true, returnCents: true, returnOffsetCents: true, returnedAt: true, reviewedAt: true }
    });
    return { balances, reviews };
  };
  return isRootDb(db) ? db.$transaction((tx) => read(tx as unknown as Db), { isolationLevel: 'RepeatableRead', maxWait: 10_000, timeout: 30_000 }) : read(db);
}

export async function checkReviewReturns(db: Db, now: Date): Promise<number> {
  const { balances, reviews } = await readSnapshot(db);
  const owed = new Map<string, number>();
  const pendingKeys: string[] = [];
  for (const review of reviews) {
    const pendingCents = reviewPendingCents(review);
    owed.set(review.organizationId, (owed.get(review.organizationId) ?? 0) + pendingCents);
    if (pendingCents === 0) continue;
    pendingKeys.push(reviewReturnAlertKey(review.id));
    await raiseAlert(
      db,
      {
        type: 'CHARGEBACK_REVIEW_RETURN_PENDING',
        severity: reviewReturnSeverity(review.reviewedAt, now),
        dedupeKey: reviewReturnAlertKey(review.id),
        organizationId: review.organizationId,
        targetType: 'ChargebackCaseReview',
        targetId: String(review.id),
        detail: { reviewId: review.id, caseId: review.caseId, reference: chargebackReference(review.caseId), debtId: review.debtId, returnCents: review.returnCents, pendingCents, dueDate: reviewReturnDueDate(review.reviewedAt) }
      },
      now
    );
  }
  await resolveAlertsNotIn(db, 'CHARGEBACK_REVIEW_RETURN_PENDING', pendingKeys, now, PENDING_PREFIX);
  const wrong: string[] = [];
  for (const organizationId of new Set([...balances.keys(), ...owed.keys()])) {
    const ledgerCents = (balances.get(organizationId) ?? []).find((row) => row.account === 'ORG_REVIEW_RETURNS_PAYABLE')?.balanceCents ?? 0;
    const reviewsCents = owed.get(organizationId) ?? 0;
    if (ledgerCents === reviewsCents) continue;
    wrong.push(`${PREFIX}${organizationId}`);
    await raiseAlert(
      db,
      {
        type: 'RECONCILIATION_MISMATCH',
        severity: 'CRITICAL',
        dedupeKey: `${PREFIX}${organizationId}`,
        organizationId,
        targetType: 'Organization',
        targetId: organizationId,
        detail: { kind: 'REVIEW_RETURN_MISMATCH', ledgerCents, reviewsPendingCents: reviewsCents }
      },
      now
    );
  }
  await resolveAlertsNotIn(db, 'RECONCILIATION_MISMATCH', wrong, now, PREFIX);
  return wrong.length;
}
