import { lockOrganizationRow, syncExemptionLots } from '@/core/finance/exemption-lots';
import { lastValidDayOf } from '@/core/finance/exemption-rules';
import { referralExemptionDecisionSchema, referralLotUnused } from '@/core/entity/referral-reward-rules';
import { notifySigners } from '@/core/jobs/notify';
import { assertVerifiedSuperadmin, revalidateActor, type VerifiedSuperadminActor } from '@/core/security/verified-actor';
import { inTransaction, type Db } from '@/lib/db';
import type { RequestMeta } from '@/repositories/tenant-guard';
import { writeAudit } from '@/services/audit/audit.service';
import { auditWho } from './global-rules.service';

/**
 * Cambiar o anular una exención por recomendación concedida (Sprint 5.25e, decisión 84): el Super-Admin, con su segundo factor reciente, mientras está **vigente y sin
 * usar** (ninguna campaña la tiene reservada). Cambiar fija un importe nuevo dentro de los límites del programa; anular la cierra a 0 y libera su plaza del tope por
 * curso. Siempre con una explicación sin datos personales, auditoría y email a quienes firman en la entidad que recomendó. Lo que ya se usó no se toca: es la excepción
 * a «lo concedido se respeta» que recogen las condiciones para entidades. Nunca mueve dinero.
 */

export type ReferralExemptionRejection = 'INVALID' | 'NOT_FOUND' | 'ARCHIVED' | 'NOT_EDITABLE' | 'SAME_AMOUNT';

export class ReferralExemptionError extends Error {
  constructor(
    readonly reason: ReferralExemptionRejection,
    readonly fields: string[] = []
  ) {
    super(`No se puede cambiar la exención por recomendación: ${reason}.`);
    this.name = 'ReferralExemptionError';
  }
}

const OPERATION = 'referral_exemption.decide';

export async function decideReferralExemption(
  db: Db,
  actor: VerifiedSuperadminActor,
  referralId: number,
  raw: unknown,
  now: Date = new Date(),
  meta?: RequestMeta
): Promise<{ action: 'CHANGE' | 'CANCEL'; cents: number }> {
  assertVerifiedSuperadmin(actor, OPERATION, now);
  const parsed = referralExemptionDecisionSchema.safeParse(raw);
  if (!parsed.success) throw new ReferralExemptionError('INVALID', [...new Set(parsed.error.issues.map((issue) => String(issue.path[0] ?? 'form')))]);
  const decision = parsed.data;

  return inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, OPERATION, now);
    const found = await tx.entityReferral.findUnique({ where: { id: referralId }, select: { referrerOrganizationId: true } });
    if (!found) throw new ReferralExemptionError('NOT_FOUND');
    const organizationId = found.referrerOrganizationId;
    // La fila de la entidad bloqueada, como quien reserva cupos al publicar: una campaña que reserva a la vez espera, y luego ve la caché cambiada y vuelve a leer.
    await lockOrganizationRow(tx, organizationId);
    await syncExemptionLots(tx, organizationId, now);
    const referral = await tx.entityReferral.findUniqueOrThrow({
      where: { id: referralId },
      select: {
        id: true,
        rewardStatus: true,
        rewardLotId: true,
        rewardLot: { select: { grantedCents: true, remainingCents: true, expiredAt: true, expiresAt: true } },
        referred: { select: { name: true } },
        referrer: { select: { archivedAt: true } }
      }
    });
    if (referral.referrer.archivedAt !== null) throw new ReferralExemptionError('ARCHIVED');
    const lot = referral.rewardLot;
    if (referral.rewardStatus !== 'GRANTED' || lot === null || referral.rewardLotId === null || !referralLotUnused(lot, now)) throw new ReferralExemptionError('NOT_EDITABLE');
    const lotId = referral.rewardLotId;
    const beforeCents = lot.grantedCents;

    if (decision.action === 'CHANGE') {
      if (decision.cents === beforeCents) throw new ReferralExemptionError('SAME_AMOUNT', ['cents']);
      await tx.exemptionLot.update({ where: { id: lotId }, data: { grantedCents: decision.cents, remainingCents: decision.cents } });
      await tx.organization.update({ where: { id: organizationId }, data: { referralExemptRemainingCents: { increment: decision.cents - beforeCents } } });
    } else {
      // Anulada: a 0, cerrada y sin nada «perdido» (no caducó); conserva lo que se concedió para el historial.
      await tx.exemptionLot.update({ where: { id: lotId }, data: { remainingCents: 0, expiredAt: now, expiredCents: 0 } });
      await tx.organization.update({ where: { id: organizationId }, data: { referralExemptRemainingCents: { decrement: beforeCents } } });
      await tx.entityReferral.update({ where: { id: referralId }, data: { rewardStatus: 'CANCELLED', rewardCancelledAt: now } });
    }
    const afterCents = decision.action === 'CHANGE' ? decision.cents : 0;

    const action = decision.action === 'CHANGE' ? 'referral.exemption_changed' : 'referral.exemption_cancelled';
    await writeAudit(tx, {
      ...auditWho(actor, meta),
      organizationId,
      action,
      targetType: 'EntityReferral',
      targetId: String(referralId),
      metadata: { lotId, beforeCents, afterCents, explanation: decision.explanation }
    });
    const template = decision.action === 'CHANGE' ? 'referral.exemptionChanged' : 'referral.exemptionCancelled';
    await notifySigners(tx, organizationId, template, `${referralId}:${now.getTime()}`, {
      referredName: referral.referred.name,
      beforeCents,
      cents: afterCents,
      lastDay: lastValidDayOf(lot.expiresAt),
      explanation: decision.explanation
    });
    return { action: decision.action, cents: afterCents };
  });
}
