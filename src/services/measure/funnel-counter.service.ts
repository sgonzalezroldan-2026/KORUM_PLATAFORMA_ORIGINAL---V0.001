import type { FunnelEventName } from '@/core/measure/funnel-rules';
import { madridIsoDate } from '@/core/studio/madrid-dates';
import type { Db } from '@/lib/db';

/**
 * Suma uno al contador del recorrido de una iniciativa (Sprint 5.26, P19; decisión 263). Solo se guardan **totales por día (en España), iniciativa y suceso**: ni IP, ni
 * navegador, ni persona, ni hora exacta. La entidad sale de la propia iniciativa, nunca de lo que envía el navegador; una iniciativa que no existe o que aún es un
 * borrador (no es pública) no cuenta nada y no lo dice (no hay forma de averiguar por aquí qué números existen).
 */

/** Medianoche UTC del día de España, que es lo que guarda una columna `DATE`. */
export const madridDay = (now: Date): Date => new Date(`${madridIsoDate(now)}T00:00:00.000Z`);

/** Medianoche UTC del día 1 del mes de España: el tramo de las respuestas de la pregunta de después de pagar. */
export const madridMonth = (now: Date): Date => new Date(`${madridIsoDate(now).slice(0, 7)}-01T00:00:00.000Z`);

export interface FunnelEventInput {
  initiativeId: number;
  event: FunnelEventName;
  /** Solo en `PAY_CLICK` (1 a 6); 0 en los demás. */
  bucket: number;
  now: Date;
}

export async function recordFunnelEvent(db: Db, input: FunnelEventInput): Promise<'COUNTED' | 'IGNORED'> {
  const initiative = await db.initiative.findUnique({ where: { id: input.initiativeId }, select: { organizationId: true, status: true, organization: { select: { archivedAt: true } } } });
  if (!initiative || initiative.status === 'BUDGETING' || initiative.organization.archivedAt !== null) return 'IGNORED';
  const day = madridDay(input.now);
  await db.funnelCounter.upsert({
    where: { day_initiativeId_event_bucket: { day, initiativeId: input.initiativeId, event: input.event, bucket: input.bucket } },
    create: { day, initiativeId: input.initiativeId, organizationId: initiative.organizationId, event: input.event, bucket: input.bucket, count: 1 },
    update: { count: { increment: 1 } }
  });
  return 'COUNTED';
}
