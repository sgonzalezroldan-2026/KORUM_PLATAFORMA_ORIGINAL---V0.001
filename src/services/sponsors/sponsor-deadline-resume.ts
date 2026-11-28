import { resumedDeadline, SUSPENSION_RESUME_DAYS } from '@/core/sponsors/sponsor-deadline-rules';
import { ACTIVITY_FUND_DAY } from '@/core/sponsors/sponsor-reassignment-rules';
import type { Db } from '@/lib/db';
import { findBlockingSuspension } from '@/repositories/entity-standing';

const DAY_MS = 86_400_000;

/**
 * Al levantarse una suspensión (Sprint 5.16c, decisión 119): los comercios en publicidad que esperan la decisión de la entidad, en la entidad o en esa campaña,
 * recuperan su plazo. Si les quedan menos de 7 días (o ya pasó mientras estaba parado), el plazo se alarga hasta 7 días desde hoy, con sus avisos. Si sigue otra
 * suspensión que los alcanza (la de toda la entidad o la de su campaña), su plazo sigue parado y no se toca. Dentro de la transacción que levanta la suspensión.
 */
export async function resumeSponsorDeadlines(tx: Db, organizationId: string, initiativeId: number | null, now: Date, suspendedSince: Date): Promise<number> {
  // Solo los plazos que seguían abiertos al empezar la suspensión: uno ya vencido entonces ya estaba admitido (decisión 78; auditoría de seguridad del 5.16c, 6).
  const waiting = await tx.sponsor.findMany({
    where: { organizationId, status: 'PENDING', mode: 'ADVERTISING', paidAt: { not: null }, decisionDeadlineAt: { gt: suspendedSince, lt: new Date(now.getTime() + SUSPENSION_RESUME_DAYS * DAY_MS) }, ...(initiativeId === null ? {} : { initiativeId }) },
    select: { id: true, initiativeId: true, decisionDeadlineAt: true }
  });
  let resumed = 0;
  for (const sponsor of waiting) {
    if (!sponsor.decisionDeadlineAt || (await findBlockingSuspension(tx, organizationId, sponsor.initiativeId))) continue;
    const { count } = await tx.sponsor.updateMany({ where: { id: sponsor.id, status: 'PENDING' }, data: { decisionDeadlineAt: resumedDeadline(sponsor.decisionDeadlineAt, now) } });
    resumed += count;
  }
  // La renovación pagada dos veces que esperaba: su botón no se pudo usar con la página oculta (auditoría de seguridad del 5.16c, 2). Solo la para la suspensión de toda
  // la entidad (no la de una campaña, que no es la dueña de ese dinero): solo esa la alarga.
  if (initiativeId !== null) return resumed;
  const held = await tx.sponsor.findMany({
    where: { organizationId, status: 'CREDIT_POOL', duplicateHeldUntil: { not: null, lt: new Date(now.getTime() + SUSPENSION_RESUME_DAYS * DAY_MS) } },
    select: { id: true, duplicateHeldUntil: true, contribution: { select: { createdAt: true } } }
  });
  for (const row of held) {
    if (!row.duplicateHeldUntil || !row.contribution || (await findBlockingSuspension(tx, organizationId, null))) continue;
    // Nunca más allá del día 70 desde su cobro: después, su dinero tiene que poder ir al Fondo dentro de los 90 días de PAYCOMET (auditoría del 5.16c, N2).
    const cap = row.contribution.createdAt.getTime() + ACTIVITY_FUND_DAY * DAY_MS;
    const until = new Date(Math.min(resumedDeadline(row.duplicateHeldUntil, now).getTime(), Math.max(cap, row.duplicateHeldUntil.getTime())));
    resumed += (await tx.sponsor.updateMany({ where: { id: row.id, status: 'CREDIT_POOL', duplicateHeldUntil: { not: null } }, data: { duplicateHeldUntil: until } })).count;
  }
  return resumed;
}
