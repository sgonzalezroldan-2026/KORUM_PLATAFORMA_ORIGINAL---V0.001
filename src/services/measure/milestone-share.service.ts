import { MILESTONE_SHARE_RULE } from '@/lib/rate-limit-rules';
import { reserveAttempt } from '@/lib/rate-limit';
import type { KorumPrismaClient } from '@/lib/prisma';
import { findSharableMilestonesOrganization, findVisibleMilestonesOrganizationId } from '@/repositories/milestones.repository';
import { madridDay } from './funnel-counter.service';

/**
 * Suma uno al contador de «Compartir este logro» de una entidad (Sprint 5.27b, decisión 269). Solo se guarda **un total por día (en España) y entidad**: ni IP, ni navegador, ni persona, ni
 * qué hito se compartió. La entidad sale de su `slug` público; no cuenta nada (y no lo dice) si la entidad no es visible, si apagó los hitos o si aún no tiene ningún sello, así que
 * por aquí no se puede averiguar qué entidades existen ni cuáles tienen sellos. Calcular los sellos cuesta unas consultas: antes de hacerlo se comprueba lo barato (entidad visible y
 * con los hitos encendidos) y se frena por entidad, así que ninguna entidad recibe más de 30 cálculos cada 5 minutos, vengan de las redes que vengan.
 */
export async function recordMilestoneShare(db: KorumPrismaClient, slug: string, now: Date): Promise<'COUNTED' | 'IGNORED'> {
  const organizationId = await findVisibleMilestonesOrganizationId(db, slug);
  if (!organizationId) return 'IGNORED';
  if (!(await reserveAttempt(db, `${MILESTONE_SHARE_RULE.prefix}${organizationId}`, MILESTONE_SHARE_RULE, now))) return 'IGNORED';
  if (!(await findSharableMilestonesOrganization(db, organizationId, now))) return 'IGNORED';
  const day = madridDay(now);
  await db.milestoneShareCounter.upsert({
    where: { day_organizationId: { day, organizationId } },
    create: { day, organizationId, count: 1 },
    update: { count: { increment: 1 } }
  });
  return 'COUNTED';
}
