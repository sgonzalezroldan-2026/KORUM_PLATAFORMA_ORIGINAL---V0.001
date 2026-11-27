import { runEntityLifecycle } from '@/services/entity/entity-lifecycle';
import type { JobHandler } from '../job-types';

/**
 * `ENTITY_LIFECYCLE` (Sprint 5.10d): hace avanzar cada baja (aviso de cierre vencido, 30 días de descarga, cierre y limpieza) y vigila el dinero de lo suspendido
 * cerca de los 90 días de PAYCOMET (decisión 97). Los avisos quedan en la bandeja de salida y los envía `OUTBOX_DISPATCH`.
 */
export const entityLifecycleHandler: JobHandler = async ({ db, now, batchSize }) => {
  const result = await runEntityLifecycle(db, now, batchSize);
  const processed = result.noticesEnded + result.downloadWindows + result.closed + result.fundAlerts + result.autoRefunds;
  return {
    processed,
    hasMore: false,
    detail: { noticesEnded: result.noticesEnded, downloadWindows: result.downloadWindows, closed: result.closed, fundAlerts: result.fundAlerts, autoRefunds: result.autoRefunds, errors: result.errors }
  };
};
