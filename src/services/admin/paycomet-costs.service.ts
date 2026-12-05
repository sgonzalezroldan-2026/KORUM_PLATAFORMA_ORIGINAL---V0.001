import { z } from 'zod';
import { refundFeeSchema, riskThresholdsSchema, type RiskThresholds } from '@/core/finance/refund-costs';
import { assertVerifiedSuperadmin, revalidateActor, type VerifiedSuperadminActor } from '@/core/security/verified-actor';
import { inTransaction, type Db } from '@/lib/db';
import type { RequestMeta } from '@/repositories/tenant-guard';
import { writeAudit } from '@/services/audit/audit.service';
import { GlobalRulesRejectedError, auditWho } from './global-rules.service';
import { noticeGlobalTariffChange } from './tariff-notice.service';

/**
 * Dos módulos del motor de reglas del Sprint 5.20a3, con la misma forma que la tasa por contracargo (`chargeback-fee.service.ts`): Super-Admin verificado, la fila
 * bloqueada antes de leerla, sin pisar lo que otra persona guardó mientras tanto (`STALE`) y el antes y el después en la auditoría.
 *
 * - **Coste por devolución de PAYCOMET (decisión 175):** se asienta como coste de KORUM con cada devolución que se confirme desde que se guarda; lo ya asentado no
 *   cambia. **Es una tarifa** desde el Sprint 5.20c2b (decisión 208, que cambia la 175): la entidad lo paga en el cargo por las devoluciones que provoca, así que
 *   su cambio mueve la fecha de «vigentes desde» (la general y la de cada entidad a la que afecta) y avisa por email (`tariff.changed`) a quienes firman en las
 *   entidades sin coste por devolución propio.
 * - **Los avisos de riesgo no son una tarifa:** no mueven la fecha de «vigentes desde» ni avisan a las entidades.
 * - **Avisos de riesgo (decisiones 176 a 178):** porcentaje y mínimo de contracargos y de devoluciones provocadas que abren el aviso de una entidad en la consola.
 *   La tarea diaria los aplica en su siguiente pasada.
 */

export const refundFeeInputSchema = z.object({ feeCents: refundFeeSchema, expectedCents: refundFeeSchema }).strict();
export const riskThresholdsInputSchema = z.object({ thresholds: riskThresholdsSchema, expected: riskThresholdsSchema }).strict();

/** Guarda el coste por devolución. Devuelve si cambió algo. */
export async function saveRefundFee(db: Db, actor: VerifiedSuperadminActor, raw: unknown, now: Date = new Date(), meta?: RequestMeta): Promise<boolean> {
  assertVerifiedSuperadmin(actor, 'rules.refund_fee_update', now);
  const parsed = refundFeeInputSchema.safeParse(raw);
  if (!parsed.success) throw new GlobalRulesRejectedError('INVALID', ['refundFeeCents']);
  const { feeCents, expectedCents } = parsed.data;
  return inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'rules.refund_fee_update', now);
    await tx.globalConfig.updateMany({ where: { id: 'GLOBAL' }, data: { updatedAt: now } });
    const { refundFeeCents: before } = await tx.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' }, select: { refundFeeCents: true } });
    if (before !== expectedCents) throw new GlobalRulesRejectedError('STALE');
    if (before === feeCents) return false;
    await tx.globalConfig.update({ where: { id: 'GLOBAL' }, data: { refundFeeCents: feeCents } });
    const emailsQueued = await noticeGlobalTariffChange(tx, [{ key: 'refundFeeCents', from: before, to: feeCents }], now);
    await writeAudit(tx, { ...auditWho(actor, meta), action: 'rules.refund_fee_updated', targetType: 'GlobalConfig', targetId: 'GLOBAL', metadata: { changes: { refundFeeCents: { from: before, to: feeCents } }, emailsQueued } });
    return true;
  });
}

const RISK_KEYS = ['chargebackAlertBps', 'chargebackAlertMin', 'refundAlertBps', 'refundAlertMin'] as const satisfies ReadonlyArray<keyof RiskThresholds>;

/** Guarda los umbrales de los avisos de riesgo. Devuelve si cambió algo. */
export async function saveRiskThresholds(db: Db, actor: VerifiedSuperadminActor, raw: unknown, now: Date = new Date(), meta?: RequestMeta): Promise<boolean> {
  assertVerifiedSuperadmin(actor, 'rules.risk_alerts_update', now);
  const parsed = riskThresholdsInputSchema.safeParse(raw);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.flatMap((issue) => (issue.path[0] === 'thresholds' && typeof issue.path[1] === 'string' ? [issue.path[1]] : [])))];
    throw new GlobalRulesRejectedError('INVALID', fields.length > 0 ? fields : [...RISK_KEYS]);
  }
  const { thresholds, expected } = parsed.data;
  return inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'rules.risk_alerts_update', now);
    await tx.globalConfig.updateMany({ where: { id: 'GLOBAL' }, data: { updatedAt: now } });
    const before = await tx.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' }, select: { chargebackAlertBps: true, chargebackAlertMin: true, refundAlertBps: true, refundAlertMin: true } });
    if (RISK_KEYS.some((key) => before[key] !== expected[key])) throw new GlobalRulesRejectedError('STALE');
    const changed = RISK_KEYS.filter((key) => before[key] !== thresholds[key]);
    if (changed.length === 0) return false;
    await tx.globalConfig.update({ where: { id: 'GLOBAL' }, data: thresholds });
    const changes = Object.fromEntries(changed.map((key) => [key, { from: before[key], to: thresholds[key] }]));
    await writeAudit(tx, { ...auditWho(actor, meta), action: 'rules.risk_alerts_updated', targetType: 'GlobalConfig', targetId: 'GLOBAL', metadata: { changes } });
    return true;
  });
}
