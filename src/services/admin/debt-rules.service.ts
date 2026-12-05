import { z } from 'zod';
import { debtRulesSchema, type DebtRules } from '@/core/finance/entity-debt-rules';
import { assertVerifiedSuperadmin, revalidateActor, type VerifiedSuperadminActor } from '@/core/security/verified-actor';
import { inTransaction, type Db } from '@/lib/db';
import type { RequestMeta } from '@/repositories/tenant-guard';
import { writeAudit } from '@/services/audit/audit.service';
import { GlobalRulesRejectedError, auditWho } from './global-rules.service';

/**
 * Umbrales de las deudas de las entidades en el motor de reglas (Sprint 5.20c, decisión 191), con la forma de los demás módulos del 5.20a3: Super-Admin
 * verificado, la fila bloqueada antes de leerla, sin pisar lo que otra persona guardó mientras tanto (`STALE`) y el antes y el después en la auditoría.
 * **No es una tarifa:** no mueve la fecha de «vigentes desde» ni avisa a las entidades.
 *
 * El plazo y el día del cobro entero valen para las deudas que nazcan desde que se guarda (cada una guarda los suyos, `originalDueAt` y
 * `originalFullCollectionAt`, decisión 199); el importe pequeño y los porcentajes valen al momento para todas, en la siguiente liquidación y en el siguiente
 * repaso diario. Los propios de cada entidad llegan en el Sprint 5.20c2b.
 */

export const debtRulesInputSchema = z.object({ rules: debtRulesSchema, expected: z.object(debtRulesSchema.shape).strict() }).strict();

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
    const fields = [...new Set(parsed.error.issues.flatMap((issue) => (issue.path[0] === 'rules' && typeof issue.path[1] === 'string' ? [issue.path[1]] : [])))];
    throw new GlobalRulesRejectedError('INVALID', fields.length > 0 ? fields : [...KEYS]);
  }
  const { rules, expected } = parsed.data;
  return inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'rules.debt_rules_update', now);
    await tx.globalConfig.updateMany({ where: { id: 'GLOBAL' }, data: { updatedAt: now } });
    const row = await tx.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' }, select: { debtTermDays: true, debtFullCollectionDays: true, debtSmallCents: true, debtInTermBps: true, debtOverdueBps: true } });
    const before = Object.fromEntries(KEYS.map((key) => [key, row[COLUMN[key]]])) as unknown as DebtRules;
    if (KEYS.some((key) => before[key] !== expected[key])) throw new GlobalRulesRejectedError('STALE');
    const changed = KEYS.filter((key) => before[key] !== rules[key]);
    if (changed.length === 0) return false;
    await tx.globalConfig.update({ where: { id: 'GLOBAL' }, data: Object.fromEntries(KEYS.map((key) => [COLUMN[key], rules[key]])) });
    const changes = Object.fromEntries(changed.map((key) => [key, { from: before[key], to: rules[key] }]));
    await writeAudit(tx, { ...auditWho(actor, meta), action: 'rules.debt_rules_updated', targetType: 'GlobalConfig', targetId: 'GLOBAL', metadata: { changes } });
    return true;
  });
}
