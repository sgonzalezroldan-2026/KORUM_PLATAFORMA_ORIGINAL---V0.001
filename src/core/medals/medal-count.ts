import { academicYearFor } from '@/core/finance/academic-year';
import { grantExemptionLot, syncExemptionLots, validityMonths } from '@/core/finance/exemption-lots';
import { lastValidDayOf } from '@/core/finance/exemption-rules';
import { renewOrganizationQuotas } from '@/core/finance/quota-renewal';
import { notifySigners } from '@/core/jobs/notify';
import { inTransaction, type Db } from '@/lib/db';
import { levelUpGrant, rankAfterCampaigns } from './medal-progress';

/**
 * Recuento de una campaña para la medalla de su entidad (Sprint 5.18a, decisiones 132 a 134), en la transacción que la cierra al terminar de liquidarse
 * (`GOAL_REACHED → CLOSED`). Solo cuentan las campañas con presupuesto; una campaña cuenta una sola vez (`medalCountedAt`) y en el curso de cupos vigente,
 * que se renueva antes si la entidad aún está en el anterior: una campaña liquidada en septiembre cuenta en el curso nuevo y no se pierde con su contador.
 *
 * Si con ella la entidad llega a un nivel nuevo, sube al momento, recibe lo que falta de beca hasta la del nivel nuevo sobre lo ya concedido en el curso
 * (`levelUpGrant` con `medalGrantCourseCents`: la consola puede haber cambiado las becas a mitad de curso), queda anotado en
 * la auditoría y se avisa a quienes firman. El nivel nunca baja y una campaña contada no se descuenta (decisión 133).
 *
 * Orden de bloqueo: quien llama ya tiene la fila de la iniciativa; aquí se bloquea la de la entidad con el incremento atómico de sus contadores, el mismo orden
 * que la reserva de cupos (iniciativa → entidad). Una reserva que leyó la beca antes de este cambio repite su lectura (bloqueo optimista de
 * `updateOrganizationQuotas`), así que nunca se pierde la beca nueva ni se gasta dos veces.
 */

export type MedalCountResult = { counted: false } | { counted: true; period: string | null; completedThisYear: number; levelUp: { fromRank: number; toRank: number; grantCents: number } | null };

export async function countCampaignForMedal(db: Db, initiative: { id: number; organizationId: string }, now: Date): Promise<MedalCountResult> {
  return inTransaction(db, async (tx) => {
    const row = await tx.initiative.findUniqueOrThrow({ where: { id: initiative.id }, select: { format: true, medalCountedAt: true, organizationId: true } });
    if (row.format !== 'BUDGET' || row.medalCountedAt || row.organizationId !== initiative.organizationId) return { counted: false };

    const { quotaPeriod: periodBefore } = await tx.organization.findUniqueOrThrow({ where: { id: initiative.organizationId }, select: { quotaPeriod: true } });
    if (periodBefore !== null) await renewOrganizationQuotas(tx, initiative.organizationId, academicYearFor(now), now);

    const marked = await tx.initiative.updateMany({ where: { id: initiative.id, organizationId: initiative.organizationId, format: 'BUDGET', medalCountedAt: null }, data: { medalCountedAt: now } });
    if (marked.count !== 1) return { counted: false };

    await tx.organization.update({ where: { id: initiative.organizationId }, data: { completedThisYear: { increment: 1 }, completedHistorical: { increment: 1 } } });
    const organization = await tx.organization.findUniqueOrThrow({
      where: { id: initiative.organizationId },
      select: { quotaPeriod: true, medalRank: true, completedThisYear: true, medalGrantAvailableCents: true, medalGrantCourseCents: true }
    });
    await tx.initiative.update({ where: { id: initiative.id }, data: { medalCountedPeriod: organization.quotaPeriod } });
    const period = organization.quotaPeriod;
    await tx.auditLog.create({
      data: {
        actorType: 'SYSTEM',
        organizationId: initiative.organizationId,
        action: 'medal.campaign_counted',
        targetType: 'Initiative',
        targetId: String(initiative.id),
        metadataJson: { initiativeId: initiative.id, period, completedThisYear: organization.completedThisYear }
      }
    });

    const tiers = await tx.medalTierConfig.findMany({ select: { rank: true, campaignsRequired: true, grantCents: true } });
    const toRank = rankAfterCampaigns(tiers, organization.medalRank, organization.completedThisYear);
    if (toRank <= organization.medalRank) return { counted: true, period, completedThisYear: organization.completedThisYear, levelUp: null };

    const { grantCents, grantedThisCourseCents } = levelUpGrant(tiers, organization.medalGrantCourseCents, toRank);
    // La diferencia de beca es una parte propia, con su plazo desde hoy: no alarga lo que quedaba de la beca anterior (decisión 135). Antes se cierran las partes vencidas,
    // para que la caché de la beca sume solo lo vigente más la parte nueva.
    await syncExemptionLots(tx, initiative.organizationId, now);
    const { medalGrantAvailableCents: availableBefore } = await tx.organization.findUniqueOrThrow({ where: { id: initiative.organizationId }, select: { medalGrantAvailableCents: true } });
    const lot = await grantExemptionLot(tx, { organizationId: initiative.organizationId, kind: 'MEDAL', source: 'MEDAL_LEVEL_UP', period, cents: grantCents, startsAt: now, months: await validityMonths(tx) });
    await tx.organization.update({
      where: { id: initiative.organizationId },
      data: { medalRank: toRank, medalRankReachedAt: now, medalGrantAvailableCents: { increment: grantCents }, medalGrantCourseCents: grantedThisCourseCents }
    });
    const levelUp = { fromRank: organization.medalRank, toRank, grantCents };
    await tx.auditLog.create({
      data: {
        actorType: 'SYSTEM',
        organizationId: initiative.organizationId,
        action: 'medal.level_up',
        targetType: 'Organization',
        targetId: initiative.organizationId,
        metadataJson: { ...levelUp, period, completedThisYear: organization.completedThisYear, initiativeId: initiative.id, lotId: lot?.id ?? null, expiresAt: lot?.expiresAt.toISOString() ?? null }
      }
    });
    await notifySigners(tx, initiative.organizationId, 'medal.levelUp', `${period ?? 'none'}:${toRank}`, {
      rank: toRank,
      grantCents,
      availableCents: availableBefore + grantCents,
      campaigns: organization.completedThisYear,
      period: period ?? '',
      ...(lot ? { grantLastDay: lastValidDayOf(lot.expiresAt) } : {})
    });
    return { counted: true, period, completedThisYear: organization.completedThisYear, levelUp };
  });
}
