import { runEntityLifecycle } from '@/services/entity/entity-lifecycle';
import type { JobHandler } from '../job-types';

/**
 * `ENTITY_LIFECYCLE` (Sprint 5.10d): hace avanzar cada baja (aviso de cierre vencido, 30 días de descarga, cierre y limpieza) y vigila el dinero de lo suspendido
 * cerca de los 90 días de PAYCOMET (decisión 97). Desde el Sprint 5.20c, también los avisos de las deudas con KORUM y la alerta de su cobro entero (decisión 190). Los avisos quedan en la bandeja de salida y los envía `OUTBOX_DISPATCH`.
 */
export const entityLifecycleHandler: JobHandler = async ({ db, now, batchSize }) => {
  const result = await runEntityLifecycle(db, now, batchSize);
  const processed = result.noticesEnded + result.operational + result.downloadWindows + result.closed + result.fundAlerts + result.autoRefunds + result.debtNotices;
  return {
    processed,
    hasMore: false,
    detail: { noticesEnded: result.noticesEnded, operational: result.operational, downloadWindows: result.downloadWindows, closed: result.closed, fundAlerts: result.fundAlerts, autoRefunds: result.autoRefunds, debtNotices: result.debtNotices, debtAlerts: result.debtAlerts, exitWaiting: result.exitWaiting, errors: result.errors }
  };
};
