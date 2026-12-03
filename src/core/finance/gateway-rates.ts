import { z } from 'zod';
import { GLOBAL_RULE_LIMITS } from '@/core/admin/global-rules';
import type { GatewayRates } from './tco.service';

/** El coste propio de una entidad, con los mismos límites que el global del motor de reglas. `null`: sigue el global. */
export const organizationGatewayRatesSchema = z
  .object({ pctBps: z.number().int().min(0).max(10_000), fixedCents: z.number().int().min(0).max(GLOBAL_RULE_LIMITS.gatewayFixedCents) })
  .strict()
  .nullable();
export type OrganizationGatewayRates = z.infer<typeof organizationGatewayRatesSchema>;

/** Lo propio guardado en la entidad, o `null` si sigue el global. */
export const ownGatewayRates = (organization: { gatewayPctBps: number | null; gatewayFixedCents: number | null }): GatewayRates | null =>
  organization.gatewayPctBps !== null && organization.gatewayFixedCents !== null ? { pctBps: organization.gatewayPctBps, fixedCents: organization.gatewayFixedCents } : null;

/**
 * Coste de PAYCOMET que aplica a una entidad (Sprint 5.20a2, decisiones 167 y 172): el suyo propio, si el Super-Admin se lo ha puesto en su ficha 360º, o el global
 * del motor de reglas. Vale para todo lo de la entidad: la línea de la pasarela de sus campañas, el margen de sus entradas y vales, el coste que se asienta en cada
 * cobro y el BI. Una sola regla para todos los que lo leen: si dos lo leyeran distinto, la publicación vería «tarifas cambiadas» donde no las hay.
 * La base de datos exige los dos valores o ninguno (`Organization_gateway_rates_check`); con uno solo, se sigue el global.
 */
export function effectiveGatewayRates(
  global: { gatewayPctBps: number; gatewayFixedCents: number },
  organization?: { gatewayPctBps: number | null; gatewayFixedCents: number | null } | null
): GatewayRates {
  if (organization && organization.gatewayPctBps !== null && organization.gatewayFixedCents !== null) {
    return { pctBps: organization.gatewayPctBps, fixedCents: organization.gatewayFixedCents };
  }
  return { pctBps: global.gatewayPctBps, fixedCents: global.gatewayFixedCents };
}

/** Campos de la entidad que hacen falta para `effectiveGatewayRates` (para los `select` de Prisma). */
export const ORGANIZATION_GATEWAY_SELECT = { gatewayPctBps: true, gatewayFixedCents: true } as const;
