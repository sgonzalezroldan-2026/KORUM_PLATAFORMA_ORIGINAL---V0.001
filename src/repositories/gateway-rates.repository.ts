import { effectiveGatewayRates, ORGANIZATION_GATEWAY_SELECT } from '@/core/finance/gateway-rates';
import type { GatewayRates } from '@/core/finance/tco.service';
import type { Db } from '@/lib/db';

/**
 * Coste de PAYCOMET de una entidad, leído de la base (Sprint 5.20a2, decisión 172): el suyo propio o el global. Lo usan quienes asientan el coste de cada cobro y
 * quienes calculan lo que cuesta una compra, con la entidad que ya conocen por el cobro (nunca por lo que diga el navegador).
 */
export async function loadGatewayRates(db: Db, organizationId: string): Promise<GatewayRates> {
  const [global, organization] = await Promise.all([
    db.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' }, select: { gatewayPctBps: true, gatewayFixedCents: true } }),
    db.organization.findUnique({ where: { id: organizationId }, select: ORGANIZATION_GATEWAY_SELECT })
  ]);
  return effectiveGatewayRates(global, organization);
}
