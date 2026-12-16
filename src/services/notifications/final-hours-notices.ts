import { paymentsCloseAtFor } from '@/core/checkout/payment-cutoff';
import { finalHoursHorizon, finalHoursNoticeDue, inFinalHoursRange } from '@/core/public/final-hours';
import type { Db } from '@/lib/db';

/**
 * Aviso de las últimas 72 horas (Sprint 5.25a, decisión 82; reglas en `src/core/public/final-hours.ts`). La tarea `SUPPORTER_BROADCAST` deja cada día una
 * difusión pendiente (`initiative.finalHoursSupporter`, una por campaña: la fila es única por iniciativa y plantilla) para las campañas que ya están en sus
 * últimas 72 horas y entre el 50 % y el 99 %, y la reparte después con el mecanismo de siempre (una vez por persona, solo a quien donó).
 *
 * Una campaña o una entidad suspendida no avisa: sus pagos o su página pueden estar parados y el email invitaría a compartir algo que no se puede apoyar.
 */

export const FINAL_HOURS_TEMPLATE = 'initiative.finalHoursSupporter';

/** Sin ninguna suspensión activa de la campaña ni de la entidad entera (como la reasignación de patrocinios). */
export const notSuspended = {
  suspensions: { none: { liftedAt: null } },
  organization: { suspensions: { none: { liftedAt: null, initiativeId: null } } }
} as const;

/** Deja pendiente el aviso de las campañas que acaban de entrar en sus últimas 72 horas. Devuelve cuántas difusiones nuevas ha creado. */
export async function queueDueFinalHoursNotices(db: Db, now: Date, limit: number): Promise<number> {
  // Se recorre por páginas: las que aún no llegan al 50 % no pueden ocupar el sitio de las que sí.
  let created = 0;
  let cursor = 0;
  for (;;) {
    const page = await queuePage(db, now, limit, cursor);
    created += page.created;
    if (page.lastId === null) return created;
    cursor = page.lastId;
  }
}

async function queuePage(db: Db, now: Date, limit: number, cursor: number): Promise<{ created: number; lastId: number | null }> {
  const candidates = await db.initiative.findMany({
    where: {
      id: { gt: cursor },
      status: 'FUNDRAISING',
      format: 'BUDGET',
      ticketSubtype: null,
      goalCents: { gt: 0 },
      raisedCents: { gt: 0, lt: db.initiative.fields.goalCents },
      closesAt: { gt: paymentsCloseAtFor(now), lte: finalHoursHorizon(now) },
      supporterBroadcasts: { none: { templateKey: FINAL_HOURS_TEMPLATE } },
      ...notSuspended
    },
    orderBy: { id: 'asc' },
    take: limit,
    select: { id: true, status: true, format: true, ticketSubtype: true, goalCents: true, raisedCents: true, closesAt: true }
  });
  // El 50 % no se puede comparar entre dos columnas en la consulta: se filtra aquí, en céntimos. Las que aún no llegan vuelven a mirarse al día siguiente.
  const due = candidates.filter((campaign) => inFinalHoursRange(campaign.raisedCents, campaign.goalCents) && finalHoursNoticeDue(campaign, now));
  const lastId = candidates.length === limit ? (candidates[candidates.length - 1]?.id ?? null) : null;
  if (due.length === 0) return { created: 0, lastId };
  const { count } = await db.supporterBroadcast.createMany({ data: due.map(({ id }) => ({ initiativeId: id, templateKey: FINAL_HOURS_TEMPLATE, createdAt: now })), skipDuplicates: true });
  return { created: count, lastId };
}

/** Al repartir: ¿sigue tocando? Si no, la difusión se descarta y no vuelve a salir (una sola vez por campaña). */
export async function finalHoursStillDue(db: Db, initiative: { id: number; status: string; format: string; ticketSubtype: string | null; goalCents: number; raisedCents: number; closesAt: Date }, now: Date): Promise<boolean> {
  if (!finalHoursNoticeDue(initiative, now)) return false;
  const active = await db.initiative.count({ where: { id: initiative.id, ...notSuspended } });
  return active === 1;
}
