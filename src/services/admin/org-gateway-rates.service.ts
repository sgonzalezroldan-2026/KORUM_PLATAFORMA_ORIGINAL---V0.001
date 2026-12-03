import { z } from 'zod';
import { tariffNoticeChanges } from '@/core/admin/tariff-notice';
import { effectiveGatewayRates, organizationGatewayRatesSchema, ownGatewayRates } from '@/core/finance/gateway-rates';
import { assertVerifiedSuperadmin, revalidateActor, type VerifiedSuperadminActor } from '@/core/security/verified-actor';
import { inTransaction, type Db } from '@/lib/db';
import { writeAudit } from '@/services/audit/audit.service';
import type { RequestMeta } from '@/repositories/tenant-guard';
import { auditWho } from './global-rules.service';
import { OrgAdminRejectedError } from './org-admin.service';
import { noticeEntityTariffChange } from './tariff-notice.service';

/**
 * Coste de PAYCOMET propio de una entidad, en su ficha 360º (Sprint 5.20a2, decisiones 167 y 172): porcentaje y fijo por cobro, los dos o ninguno (vacío, sigue el
 * global del motor de reglas). Vale **en todo** lo de la entidad desde que se guarda: la línea de la pasarela de las campañas que publique, el margen de sus entradas
 * y vales, el coste que se asienta en cada cobro y el BI. Lo publicado conserva su meta y sus Gastos de gestión digital.
 *
 * **Es una tarifa** (decisión 172): cambia lo que paga la entidad en la línea de la pasarela, así que deja la fecha de «vigentes desde» de la entidad y avisa por
 * email a quienes firman (`tariff.changed`) con el coste de antes y el de ahora, como un cambio de sus tarifas. Exige el Super-Admin verificado, bloquea la fila,
 * no pisa lo que otra persona guardó mientras tanto (`STALE`, por valor) y deja en la auditoría el antes y el después.
 */

export const organizationGatewayInputSchema = z.object({ rates: organizationGatewayRatesSchema, expected: organizationGatewayRatesSchema }).strict();

const sameRates = (a: { pctBps: number; fixedCents: number } | null, b: { pctBps: number; fixedCents: number } | null) =>
  a === null || b === null ? a === b : a.pctBps === b.pctBps && a.fixedCents === b.fixedCents;

/** Guarda el coste propio (o lo quita). Devuelve si cambió algo. */
export async function saveOrganizationGatewayRates(db: Db, actor: VerifiedSuperadminActor, organizationId: string, raw: unknown, now: Date = new Date(), meta?: RequestMeta): Promise<boolean> {
  assertVerifiedSuperadmin(actor, 'organization.gateway_rates_update', now);
  const parsed = organizationGatewayInputSchema.safeParse(raw);
  if (!parsed.success) throw new OrgAdminRejectedError('INVALID', ['gatewayPctBps', 'gatewayFixedCents']);
  const { rates, expected } = parsed.data;
  return inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'organization.gateway_rates_update', now);
    const { count } = await tx.organization.updateMany({ where: { id: organizationId, archivedAt: null }, data: { updatedAt: now } });
    if (count !== 1) {
      const exists = await tx.organization.findUnique({ where: { id: organizationId }, select: { id: true } });
      throw new OrgAdminRejectedError(exists ? 'ARCHIVED' : 'NOT_FOUND');
    }
    const [organization, global] = await Promise.all([
      tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { gatewayPctBps: true, gatewayFixedCents: true } }),
      tx.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' }, select: { gatewayPctBps: true, gatewayFixedCents: true } })
    ]);
    const before = ownGatewayRates(organization);
    if (!sameRates(before, expected)) throw new OrgAdminRejectedError('STALE');
    if (sameRates(before, rates)) return false;
    await tx.organization.update({ where: { id: organizationId }, data: { gatewayPctBps: rates?.pctBps ?? null, gatewayFixedCents: rates?.fixedCents ?? null } });
    // El aviso compara lo que aplicaba con lo que aplica: poner como propio el mismo coste que el global no cambia nada para la entidad y no avisa.
    const applied = (own: typeof before) => {
      const effective = effectiveGatewayRates(global, own === null ? null : { gatewayPctBps: own.pctBps, gatewayFixedCents: own.fixedCents });
      return { gatewayPctBps: effective.pctBps, gatewayFixedCents: effective.fixedCents };
    };
    const emailsQueued = await noticeEntityTariffChange(tx, organizationId, tariffNoticeChanges(applied(before), applied(rates), ['gatewayPctBps', 'gatewayFixedCents']), now);
    await writeAudit(tx, {
      ...auditWho(actor, meta),
      organizationId,
      action: 'organization.gateway_rates_updated',
      targetType: 'Organization',
      targetId: organizationId,
      metadata: { changes: { gatewayRates: { from: before, to: rates } }, emailsQueued }
    });
    return true;
  });
}
