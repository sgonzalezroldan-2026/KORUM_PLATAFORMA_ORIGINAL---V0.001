import { z } from 'zod';
import { isIsoDay, madridDay, pledgeWithdrawalLastDay, withinPledgeWithdrawalOnDay } from '@/core/pledges/pledge-rules';
import { normalizeCanonicalEmail } from '@/core/security/email-normalizer';
import { assertVerifiedSuperadmin, type VerifiedSuperadminActor } from '@/core/security/verified-actor';
import type { Db } from '@/lib/db';
import { writeAudit } from '@/services/audit/audit.service';
import { cancelPledgeWithRefund, type PledgeCancelDeps } from '@/services/pledges/pledge-withdrawal';

/**
 * Desistimiento de Mi Hucha pedido por email (Sprint 5.15, decisión 107; condiciones de la aportación mensual §6 y su anexo). La ley obliga a aceptar cualquier aviso
 * claro, no solo el clic: el Super-Admin busca las aportaciones vivas de esa persona por su email y cancela la que pide, con **el día en que llegó el email**. Si
 * ese día cae dentro de los 14 días desde el primer pago, se devuelve la gestión cobrada; la donación sigue en su campaña. La persona recibe un email.
 *
 * Solo un Super-Admin verificado (segundo factor de hace menos de 10 minutos): busca datos de una persona y mueve dinero. Buscar y cancelar quedan en la auditoría
 * (sin el email en claro).
 */

export const withdrawalLookupSchema = z.object({ email: z.email().max(254) });
/** El email buscado va también al cancelar: solo se cancela una aportación de esa persona (una pantalla desfasada o un número mal tecleado no tocan otra). */
export const withdrawalCancelSchema = z.object({ pledgeId: z.number().int().positive(), email: z.email().max(254), day: z.string().refine(isIsoDay) });

export interface WithdrawalPledge {
  id: number;
  organization: string;
  monthlyAmountCents: number;
  feePerMonthCents: number;
  status: string;
  /** Día del primer pago y último día de los 14 (hora de España), o \`null\` si aún no hay primer pago. */
  activatedDay: string | null;
  lastWithdrawalDay: string | null;
}

export type WithdrawalLookup = { status: 'FOUND'; pledges: WithdrawalPledge[] } | { status: 'INVALID' };

export async function lookupPledgesForWithdrawal(db: Db, actor: VerifiedSuperadminActor, raw: unknown, now: Date = new Date()): Promise<WithdrawalLookup> {
  assertVerifiedSuperadmin(actor, 'pledge.withdrawal', now);
  const parsed = withdrawalLookupSchema.safeParse(raw);
  if (!parsed.success) return { status: 'INVALID' };
  const canonical = normalizeCanonicalEmail(parsed.data.email);
  const pledges = await db.walletSubscription.findMany({
    where: { status: { in: ['ACTIVE', 'PAUSED'] }, user: { canonicalEmail: canonical, gdprAnonymizedAt: null } },
    orderBy: { id: 'asc' },
    take: 20,
    select: { id: true, monthlyAmountCents: true, feePerMonthCents: true, status: true, activatedAt: true, organizationId: true, organization: { select: { name: true } } }
  });
  // Quién buscó y cuántas encontró; nunca el email.
  await writeAudit(db, { actorType: 'USER', actorUserId: actor.userId, action: 'pledge.withdrawal_lookup', targetType: 'WalletSubscription', targetId: pledges.map((pledge) => pledge.id).join(',').slice(0, 120) || '-', metadata: { found: pledges.length } });
  return {
    status: 'FOUND',
    pledges: pledges.map((pledge) => ({
      id: pledge.id,
      organization: pledge.organization?.name ?? '',
      monthlyAmountCents: pledge.monthlyAmountCents,
      feePerMonthCents: pledge.feePerMonthCents,
      status: pledge.status,
      activatedDay: pledge.activatedAt ? madridDay(pledge.activatedAt) : null,
      lastWithdrawalDay: pledge.activatedAt ? pledgeWithdrawalLastDay(pledge.activatedAt) : null
    }))
  };
}

export type WithdrawalCancel =
  | { status: 'CANCELLED'; feeRefundCents: number; withinWindow: boolean; chargesAfterRequest: number; refundContributionIds: number[] }
  | { status: 'INVALID' | 'NOT_FOUND' | 'FUTURE_DAY' };

export async function cancelPledgeForWithdrawal(deps: PledgeCancelDeps, actor: VerifiedSuperadminActor, raw: unknown, now: Date = new Date()): Promise<WithdrawalCancel> {
  assertVerifiedSuperadmin(actor, 'pledge.withdrawal', now);
  const parsed = withdrawalCancelSchema.safeParse(raw);
  if (!parsed.success) return { status: 'INVALID' };
  const { pledgeId, day, email } = parsed.data;
  // El email ya llegó: un día futuro es un error al teclear.
  if (day > madridDay(now)) return { status: 'FUTURE_DAY' };
  const pledge = await deps.db.walletSubscription.findFirst({ where: { id: pledgeId, status: { in: ['ACTIVE', 'PAUSED'] }, user: { canonicalEmail: normalizeCanonicalEmail(email), gdprAnonymizedAt: null } }, select: { activatedAt: true, userId: true } });
  if (!pledge) return { status: 'NOT_FOUND' };
  const outcome = await cancelPledgeWithRefund(deps, { pledgeId, userId: pledge.userId, reason: 'WITHDRAWAL_REQUEST', requestedAt: now, requestedDay: day, now, actorUserId: actor.userId });
  if (!outcome) return { status: 'NOT_FOUND' };
  return {
    status: 'CANCELLED',
    feeRefundCents: outcome.feeRefundCents,
    withinWindow: withinPledgeWithdrawalOnDay(pledge.activatedAt, day),
    chargesAfterRequest: outcome.chargesAfterRequest,
    refundContributionIds: outcome.refundContributionIds
  };
}
