import { feedbackAchieved, feedbackIsDue, FEEDBACK_MAX_SHOWN, FEEDBACK_STATUSES, FEEDBACK_WINDOW_DAYS, isFeedbackStatus, type CampaignFeedbackInput } from '@/core/measure/campaign-feedback-rules';
import { inTransaction, type Db } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { requireOwnedResource } from '@/repositories/ownership';
import { recordAudit, type SessionActor } from '@/repositories/tenant-guard';

/**
 * «¿Cómo ha ido?» de una campaña terminada (Sprint 5.26, R-28; decisión 265). Una respuesta por campaña, cerrada y sin texto libre; «Ahora no» la guarda sin valoración para no
 * volver a preguntar. La respuesta es de la entidad, no de una persona: quién la dio queda en la auditoría de la entidad, no junto a la respuesta.
 */

export interface PendingFeedback {
  initiativeId: number;
  title: string;
  achieved: boolean;
}

/** Las campañas de la entidad por las que toca preguntar (las que más tarde terminaron, primero), sin respuesta y en sus 30 días. */
export async function loadPendingFeedback(db: Db, organizationId: string, now: Date): Promise<PendingFeedback[]> {
  const since = new Date(now.getTime() - FEEDBACK_WINDOW_DAYS * 86_400_000);
  const rows = await db.initiative.findMany({
    where: {
      organizationId,
      // Solo campañas con presupuesto: un evento o una venta de vales que llega a su fecha también pasa a «conseguida», pero no tiene meta.
      ticketSubtype: null,
      status: { in: [...FEEDBACK_STATUSES] },
      feedback: { is: null },
      OR: [{ closesAt: { gte: since } }, { closedEarlyAt: { gte: since } }]
    },
    select: { id: true, title: true, status: true, closesAt: true, closedEarlyAt: true },
    orderBy: { id: 'desc' },
    take: 20
  });
  return rows
    .filter((row) => feedbackIsDue(row, now))
    .slice(0, FEEDBACK_MAX_SHOWN)
    .map((row) => ({ initiativeId: row.id, title: row.title, achieved: feedbackAchieved(row.status) }));
}

export type CampaignFeedbackResult = 'ANSWERED' | 'ALREADY_ANSWERED' | 'NOT_FOUND';

/**
 * La guarda de la entidad (`authorizeTenant`) la hace quien llama. Aquí la campaña tiene que ser de esa entidad: el identificador de otra entidad o inventado se responde igual
 * (`ResourceNotFoundError`) y deja su fila de intento (`requireOwnedResource`), fuera de la transacción para que no se pierda con ella. Y tiene que estar terminada.
 */
export async function answerCampaignFeedback(db: KorumPrismaClient, actor: SessionActor, organizationId: string, input: CampaignFeedbackInput, now: Date): Promise<CampaignFeedbackResult> {
  const owner = await db.initiative.findUnique({ where: { id: input.initiativeId }, select: { organizationId: true } });
  await requireOwnedResource(db, actor, { organizationId, resourceType: 'Initiative', resourceId: input.initiativeId, resourceLabel: 'Initiative', ownerOrganizationId: owner?.organizationId ?? null });
  return inTransaction(db, async (tx) => {
    const initiative = await tx.initiative.findFirst({ where: { id: input.initiativeId, organizationId, ticketSubtype: null }, select: { id: true, status: true } });
    if (!initiative || !isFeedbackStatus(initiative.status)) return 'NOT_FOUND';
    const rating = input.rating === 'SKIP' ? null : input.rating;
    const { count } = await tx.campaignFeedback.createMany({ data: [{ initiativeId: initiative.id, organizationId, rating, answeredAt: now }], skipDuplicates: true });
    if (count !== 1) return 'ALREADY_ANSWERED';
    await recordAudit(tx, actor, { action: 'survey.campaign_feedback', organizationId, targetType: 'Initiative', targetId: String(initiative.id), metadata: { skipped: rating === null } });
    return 'ANSWERED';
  });
}
