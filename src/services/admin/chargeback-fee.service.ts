import { z } from 'zod';
import { chargebackFeeSchema } from '@/core/finance/chargeback-review-rules';
import { assertVerifiedSuperadmin, revalidateActor, type VerifiedSuperadminActor } from '@/core/security/verified-actor';
import { inTransaction, type Db } from '@/lib/db';
import type { RequestMeta } from '@/repositories/tenant-guard';
import { writeAudit } from '@/services/audit/audit.service';
import { GlobalRulesRejectedError, auditWho } from './global-rules.service';

/**
 * Tasa por contracargo de PAYCOMET en el motor de reglas (Sprint 5.19b, decisión 72): un módulo pequeño, como la meta máxima. Lo que PAYCOMET cobra por cada
 * contracargo se asienta como coste de KORUM con cada uno, desde que se guarda (los ya asentados no cambian). 0 € hasta que PAYCOMET diga su tarifa.
 * **No es una tarifa de KORUM:** no mueve la fecha de «vigentes desde» ni avisa a las entidades. Exige el Super-Admin verificado, bloquea la fila antes de leerla,
 * no pisa lo que otra persona guardó mientras tanto (`STALE`) y deja en la auditoría el antes y el después.
 */

export const chargebackFeeInputSchema = z.object({ feeCents: chargebackFeeSchema, expectedCents: chargebackFeeSchema }).strict();

/** Guarda la tasa. Devuelve si cambió algo. */
export async function saveChargebackFee(db: Db, actor: VerifiedSuperadminActor, raw: unknown, now: Date = new Date(), meta?: RequestMeta): Promise<boolean> {
  assertVerifiedSuperadmin(actor, 'rules.chargeback_fee_update', now);
  const parsed = chargebackFeeInputSchema.safeParse(raw);
  if (!parsed.success) throw new GlobalRulesRejectedError('INVALID', ['chargebackFeeCents']);
  const { feeCents, expectedCents } = parsed.data;
  return inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'rules.chargeback_fee_update', now);
    await tx.globalConfig.updateMany({ where: { id: 'GLOBAL' }, data: { updatedAt: now } });
    const { chargebackFeeCents: before } = await tx.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' }, select: { chargebackFeeCents: true } });
    if (before !== expectedCents) throw new GlobalRulesRejectedError('STALE');
    if (before === feeCents) return false;
    await tx.globalConfig.update({ where: { id: 'GLOBAL' }, data: { chargebackFeeCents: feeCents } });
    await writeAudit(tx, { ...auditWho(actor, meta), action: 'rules.chargeback_fee_updated', targetType: 'GlobalConfig', targetId: 'GLOBAL', metadata: { changes: { chargebackFeeCents: { from: before, to: feeCents } } } });
    return true;
  });
}

export { loadChargebackFee } from './chargeback-delivery';
