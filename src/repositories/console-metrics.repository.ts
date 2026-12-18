import { periodStart, type MetricPeriod } from '@/core/measure/metrics-rules';
import type { KorumPrismaClient } from '@/lib/prisma';
import { plausibleConfiguredDomain } from '@/lib/measure/plausible';
import { loadEntityMetrics, type EntityMetrics } from '@/services/admin/entity-metrics.service';
import { loadFamilyMetrics, type ActivationRow, type FamilyMetrics } from '@/services/admin/family-metrics.service';
import { authorizeSuperadmin, type SessionActor } from '@/repositories/tenant-guard';

/**
 * Pantalla «Medición» de la consola (Sprint 5.26, P19). Solo el Super-Admin la abre y queda en la auditoría; todo son totales y listas de entidades, sin ninguna
 * persona. Abrirla no se anota entidad por entidad: no enseña los datos de una sola, sino el conjunto.
 */

export interface MetricsView {
  period: MetricPeriod;
  family: FamilyMetrics;
  activationByEntity: ActivationRow[];
  entities: EntityMetrics;
  /** Si hay un dominio de Plausible configurado: sin él, la analítica de visitas está apagada y los contadores propios siguen contando. */
  plausibleConnected: boolean;
}

export async function getConsoleMetrics(db: KorumPrismaClient, actor: SessionActor, period: MetricPeriod, now: Date = new Date()): Promise<MetricsView> {
  await authorizeSuperadmin(db, actor, 'console.metrics', 'Console');
  const since = periodStart(period, now);
  const [{ family, activationByEntity }, entities] = await Promise.all([loadFamilyMetrics(db, since), loadEntityMetrics(db, since, now)]);
  return { period, family, activationByEntity, entities, plausibleConnected: plausibleConfiguredDomain() !== null };
}
