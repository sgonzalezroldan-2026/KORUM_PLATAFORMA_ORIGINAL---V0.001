import { academicYearFor } from '@/core/finance/academic-year';
import { effectiveExemptCampaignsPerYear, type ExemptSlots } from '@/core/studio/exempt-slots';
import type { Db } from '@/lib/db';

/** Revisiones aprobadas (por el Super-Admin o solas a los 5 días). Pendiente o aprobada mantiene la plaza (decisión 170); rechazada o retirada, la libera. */
const APPROVED_REVIEW_STATUSES = ['APPROVED', 'AUTO_APPROVED'] as const;
/** Estados en los que la campaña ya no ocupa plaza: se devuelve el 100 % (o se está devolviendo) o se canceló. */
const RELEASED_STATUSES = ['REFUNDING', 'REFUNDED', 'CANCELLED'] as const;

/**
 * Plazas de campañas al 0 % de una entidad en el curso de `now` (Sprint 5.20a2, decisiones 166 y 169 a 171). Se cuentan desde lo guardado, no desde la regla de la
 * categoría (que la entidad puede cambiar): cada campaña con alguna revisión viva y sin devolver ni cancelar ocupa una plaza en el curso de su primer envío vivo.
 * Quien llama ya pasó la guardia de esa entidad; para enviar a revisión, se vuelve a contar dentro de la transacción con la fila de la entidad bloqueada.
 */
export async function loadExemptSlots(db: Db, organizationId: string, now: Date): Promise<ExemptSlots> {
  const [organization, global, reviews] = await Promise.all([
    db.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { exemptCampaignsPerYear: true } }),
    db.globalConfig.findUniqueOrThrow({ where: { id: 'GLOBAL' }, select: { exemptCampaignsPerYear: true } }),
    db.exemptCampaignReview.findMany({
      where: {
        organizationId,
        initiative: { organizationId, status: { notIn: [...RELEASED_STATUSES] } },
        // Una aprobación que no se pudo publicar solo guarda la plaza mientras la campaña sigue en el Estudio: si la entidad la publica después con la comisión de
        // otra categoría, ya no es una campaña al 0 % y no gasta plaza (decisiones 170 y 171).
        OR: [
          { status: 'PENDING' },
          { status: { in: [...APPROVED_REVIEW_STATUSES] }, publishedAt: { not: null } },
          { status: { in: [...APPROVED_REVIEW_STATUSES] }, initiative: { status: 'BUDGETING' } }
        ]
      },
      select: { initiativeId: true, submittedAt: true },
      orderBy: { submittedAt: 'asc' }
    })
  ]);
  const firstSubmission = new Map<number, Date>();
  for (const review of reviews) if (!firstSubmission.has(review.initiativeId)) firstSubmission.set(review.initiativeId, review.submittedAt);
  const course = academicYearFor(now);
  let usedCount = 0;
  for (const submittedAt of firstSubmission.values()) if (academicYearFor(submittedAt) === course) usedCount += 1;
  return {
    cap: effectiveExemptCampaignsPerYear(organization.exemptCampaignsPerYear, global.exemptCampaignsPerYear),
    usedCount,
    holderIds: [...firstSubmission.keys()]
  };
}
