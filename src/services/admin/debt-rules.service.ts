import { z } from 'zod';
import { explanationSchema } from '@/core/finance/chargeback-review-rules';
import { debtRulesSchema, debtRulesStricter, type DebtRules } from '@/core/finance/entity-debt-rules';
import { assertVerifiedSuperadmin, revalidateActor, type VerifiedSuperadminActor } from '@/core/security/verified-actor';
import { inTransaction, type Db } from '@/lib/db';
import type { RequestMeta } from '@/repositories/tenant-guard';
import { writeAudit } from '@/services/audit/audit.service';
import { queueGlobalDebtRulesNotice } from '@/services/debts/debt-notices';
import { GlobalRulesRejectedError, auditWho } from './global-rules.service';

/**
 * Umbrales de las deudas de las entidades en el motor de reglas (Sprint 5.20c, decisión 191), con la forma de los demás módulos del 5.20a3: Super-Admin
 * verificado, la fila bloqueada antes de leerla, sin pisar lo que otra persona guardó mientras tanto (`STALE`) y el antes y el después en la auditoría.
 * **No es una tarifa:** no mueve la fecha de «vigentes desde». Pero si algún umbral queda **más exigente** (decisión 210, Sprint 5.20c2b), el Super-Admin escribe el
 * motivo (sin datos personales) y quienes firman en cada entidad que sigue los generales, y su email general, reciben los valores de antes y de ahora con ese
 * motivo (`debt.rulesChanged`, como los umbrales propios de la decisión 209). Las entidades con umbrales propios no lo reciben: no les cambia nada. Si solo
 * mejoran, no hay email y el motivo es opcional (queda en la auditoría si se escribe).
 *
 * El plazo y el día del cobro entero valen para las deudas que nazcan desde que se guarda (cada una guarda los suyos, `originalDueAt` y
 * `originalFullCollectionAt`, decisión 199); el importe pequeño y los porcentajes valen al momento para todas, en la siguiente liquidación y en el siguiente
 * repaso diario. Los propios de cada entidad llegan en el Sprint 5.20c2b.
 */

export const debtRulesInputSchema = z.object({ rules: debtRulesSchema, expected: z.object(debtRulesSchema.shape).strict(), explanation: explanationSchema.optional() }).strict();

const COLUMN: Readonly<Record<keyof DebtRules, 'debtTermDays' | 'debtFullCollectionDays' | 'debtSmallCents' | 'debtInTermBps' | 'debtOverdueBps'>> = Object.freeze({
  termDays: 'debtTermDays',
  fullCollectionDays: 'debtFullCollectionDays',
  smallCents: 'debtSmallCents',
  inTermBps: 'debtInTermBps',
  overdueBps: 'debtOverdueBps'
});
const KEYS = Object.keys(COLUMN) as (keyof DebtRules)[];

/** Guarda los umbrales. Devuelve si cambió algo. */
export async function saveDebtRules(db: Db, actor: VerifiedSuperadminActor, raw: unknown, now: Date = new Date(), meta?: RequestMeta): Promise<boolean> {
  assertVerifiedSuperadmin(actor, 'rules.debt_rules_update', now);
  const parsed = debtRulesInputSchema.safeParse(raw);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.flatMap((issue) => (issue.path[0] === 'rules' && typeof issue.path[1] === 'string' ? [issue.path[1]] : issue.path[0] === 'explanation' ? ['explanation'] : [])))];
    throw new GlobalRulesRejectedError('INVALID', fields.length > 0 ? fields : [...KEYS]);
  }
  const { rules, expected, explanation } = parsed.data;
  return inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'rules.debt_rules_update', now);
    await tx.globalConfig.updateMany({ where: { id: 'GLOBAL' }, data: { updatedAt: now } });
    const row = await tx.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' }, select: { debtTermDays: true, debtFullCollectionDays: true, debtSmallCents: true, debtInTermBps: true, debtOverdueBps: true } });
    const before = Object.fromEntries(KEYS.map((key) => [key, row[COLUMN[key]]])) as unknown as DebtRules;
    if (KEYS.some((key) => before[key] !== expected[key])) throw new GlobalRulesRejectedError('STALE');
    const changed = KEYS.filter((key) => before[key] !== rules[key]);
    if (changed.length === 0) return false;
    // Endurecer los generales llega por email a las entidades que los siguen (decisión 210): sin motivo no se guarda.
    const stricter = debtRulesStricter(before, rules);
    const reason = stricter.length === 0 ? null : explanation;
    if (reason === undefined) throw new GlobalRulesRejectedError('INVALID', ['explanation']);
    await tx.globalConfig.update({ where: { id: 'GLOBAL' }, data: Object.fromEntries(KEYS.map((key) => [COLUMN[key], rules[key]])) });
    const changes = Object.fromEntries(changed.map((key) => [key, { from: before[key], to: rules[key] }]));
    const notice = reason === null ? { organizations: 0, queued: 0 } : await queueGlobalDebtRulesNotice(tx, { before, after: rules, stricter, explanation: reason }, now);
    await writeAudit(tx, {
      ...auditWho(actor, meta),
      action: 'rules.debt_rules_updated',
      targetType: 'GlobalConfig',
      targetId: 'GLOBAL',
      metadata: { changes, stricter, explanation: explanation ?? null, organizationsNotified: notice.organizations, emailsQueued: notice.queued }
    });
    return true;
  });
}
