import { z } from 'zod';
import { explanationSchema } from '@/core/finance/chargeback-review-rules';
import { debtRulesSchema, debtRulesStricter, ownDebtRules, type DebtRules } from '@/core/finance/entity-debt-rules';
import { assertVerifiedSuperadmin, revalidateActor, type VerifiedSuperadminActor } from '@/core/security/verified-actor';
import { inTransaction, type Db } from '@/lib/db';
import type { RequestMeta } from '@/repositories/tenant-guard';
import { writeAudit } from '@/services/audit/audit.service';
import { queueDebtRulesChangedNotice } from '@/services/debts/debt-notices';
import { loadGlobalDebtRules } from '@/services/debts/entity-debts';
import { auditWho } from './global-rules.service';
import { OrgAdminRejectedError } from './org-admin.service';

/**
 * Umbrales de las deudas propios de una entidad, en su ficha 360º (Sprint 5.20c2b, decisiones 205 y 209): plazo para pagar, días hasta el cobro entero, importe
 * que se cobra entero y porcentajes de cada etapa, los cinco o ninguno (vacío, sigue los generales del motor de reglas). Pueden ser **más o menos exigentes** que
 * los generales: KORUM los fija según el riesgo de esa entidad y de sus deudas, con los criterios de las condiciones para entidades §7.6, y el Super-Admin escribe
 * el motivo (sin datos personales), que queda en la auditoría. El suelo lo ponen el esquema y la base: nunca menos de 15 días para pagar ni de 30 hasta el cobro
 * entero.
 *
 * **No es una tarifa** (no mueve «vigentes desde»), pero si algún umbral queda **más exigente** que el que se le aplicaba, quienes firman y el email general
 * reciben los valores de antes y de ahora con el motivo (`debt.rulesChanged`); si solo mejoran, no hay email. El plazo y el cobro entero valen para las deudas que
 * nazcan desde que se guarda (cada una guarda los suyos, decisión 199); el importe pequeño y los porcentajes, desde la siguiente liquidación.
 */

const ownRules = z.object(debtRulesSchema.shape).strict();
export const organizationDebtRulesInputSchema = z.object({ rules: debtRulesSchema.nullable(), expected: ownRules.nullable(), explanation: explanationSchema }).strict();

const KEYS: readonly (keyof DebtRules)[] = ['termDays', 'fullCollectionDays', 'smallCents', 'inTermBps', 'overdueBps'];
const sameRules = (a: DebtRules | null, b: DebtRules | null) => (a === null || b === null ? a === b : KEYS.every((key) => a[key] === b[key]));

/** Guarda los umbrales propios (o los quita). Devuelve si cambió algo. */
export async function saveOrganizationDebtRules(db: Db, actor: VerifiedSuperadminActor, organizationId: string, raw: unknown, now: Date = new Date(), meta?: RequestMeta): Promise<boolean> {
  assertVerifiedSuperadmin(actor, 'organization.debt_rules_update', now);
  const parsed = organizationDebtRulesInputSchema.safeParse(raw);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.flatMap((issue) => (issue.path[0] === 'rules' && typeof issue.path[1] === 'string' ? [issue.path[1]] : issue.path[0] === 'explanation' ? ['explanation'] : [])))];
    throw new OrgAdminRejectedError('INVALID', fields.length > 0 ? fields : [...KEYS]);
  }
  const { rules, expected, explanation } = parsed.data;
  return inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'organization.debt_rules_update', now);
    const { count } = await tx.organization.updateMany({ where: { id: organizationId, archivedAt: null }, data: { updatedAt: now } });
    if (count !== 1) {
      const exists = await tx.organization.findUnique({ where: { id: organizationId }, select: { id: true } });
      throw new OrgAdminRejectedError(exists ? 'ARCHIVED' : 'NOT_FOUND');
    }
    // Una detrás de otra: dentro de una transacción solo hay una conexión.
    const organization = await tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { debtTermDays: true, debtFullCollectionDays: true, debtSmallCents: true, debtInTermBps: true, debtOverdueBps: true } });
    const global = await loadGlobalDebtRules(tx);
    const before = ownDebtRules(organization);
    if (!sameRules(before, expected)) throw new OrgAdminRejectedError('STALE');
    if (sameRules(before, rules)) return false;
    await tx.organization.update({
      where: { id: organizationId },
      data: {
        debtTermDays: rules?.termDays ?? null,
        debtFullCollectionDays: rules?.fullCollectionDays ?? null,
        debtSmallCents: rules?.smallCents ?? null,
        debtInTermBps: rules?.inTermBps ?? null,
        debtOverdueBps: rules?.overdueBps ?? null
      }
    });
    // El aviso compara lo que se le aplicaba con lo que se le aplica: volver a los generales también puede endurecer alguno.
    const appliedBefore = before ?? global;
    const appliedAfter = rules ?? global;
    const stricter = debtRulesStricter(appliedBefore, appliedAfter);
    const emailsQueued = stricter.length > 0 ? await queueDebtRulesChangedNotice(tx, organizationId, { before: appliedBefore, after: appliedAfter, stricter, own: rules !== null, explanation }, now) : 0;
    await writeAudit(tx, {
      ...auditWho(actor, meta),
      organizationId,
      action: 'organization.debt_rules_updated',
      targetType: 'Organization',
      targetId: organizationId,
      metadata: { changes: { debtRules: { from: before, to: rules } }, applied: { from: appliedBefore, to: appliedAfter }, stricter, explanation, emailsQueued }
    });
    return true;
  });
}
