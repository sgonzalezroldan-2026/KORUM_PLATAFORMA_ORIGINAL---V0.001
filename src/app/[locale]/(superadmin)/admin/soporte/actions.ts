'use server';

import { after } from 'next/server';
import { z } from 'zod';
import { getEnv } from '@/config/env';
import { getKeyring } from '@/config/keyring';
import { buildJobDeps } from '@/core/jobs/job-deps';
import { reportError } from '@/lib/error-reporting';
import { cancelPledgeForWithdrawal, lookupPledgesForWithdrawal, type WithdrawalCancel, type WithdrawalLookup } from '@/services/admin/pledge-withdrawal-console';
import { getPaymentProvider } from '@/services/payments/provider-factory';
import { sendPledgeFeeRefunds } from '@/services/pledges/pledge-withdrawal';
import type { AnswerRejection } from '@/core/support/support-inbox-rules';
import { SuperadminRequiredError } from '@/core/security/superadmin-guard';
import { currentRequestMeta, getSessionActor, requireVerifiedSuperadmin } from '@/lib/auth/session';
import { dispatchOutboxSoon } from '@/lib/panel/outbox-soon';
import { getPrisma } from '@/lib/prisma';
import { TenantAccessError } from '@/repositories/tenant-guard';
import { answerPlatformTicket, closeRectificationRequest, rectifyAccountName, sendDirectEmailToOrganization } from '@/services/admin/console-support.service';
import { closeImageRequest, moderateSupportReply, type ModerationOutcome } from '@/services/admin/support-moderation.service';

/**
 * Acciones de la bandeja de soporte de KORUM y del email directo a una entidad (Sprint 5.3). Contestar pide el Super-Admin con su segundo factor de esta sesión (no mueve
 * dinero); cerrar o corregir una solicitud RGPD y escribir a una entidad con el nombre de KORUM piden el TOTP de hace menos de 10 minutos. Quien actúa sale siempre de la sesión.
 * El aviso «tienes una respuesta» (sin copiar el texto) y el email directo salen al momento.
 */

export type PlatformTicketResult = { status: 'OK'; ticketCode: string; resolved: boolean; notified: boolean } | { status: 'ERROR'; reason: AnswerRejection | 'FORBIDDEN' };

export async function answerPlatformTicketAction(payload: unknown): Promise<PlatformTicketResult> {
  try {
    const db = getPrisma();
    const outcome = await answerPlatformTicket(db, await getSessionActor(), payload);
    if (outcome.status === 'REJECTED') return { status: 'ERROR', reason: outcome.reason };
    if (outcome.outboxId !== null) dispatchOutboxSoon(db, [outcome.outboxId], 'outbox-after-platform-support-reply');
    return { status: 'OK', ticketCode: outcome.ticketCode, resolved: outcome.resolved, notified: outcome.outboxId !== null };
  } catch (error) {
    if (error instanceof TenantAccessError) return { status: 'ERROR', reason: 'FORBIDDEN' };
    throw error;
  }
}

export type ModerationActionResult = { status: 'DONE' } | { status: 'ERROR'; reason: 'INVALID_INPUT' | 'NOT_FOUND' | 'ALREADY_DECIDED' | 'FORBIDDEN' };

async function runModeration(operation: (db: ReturnType<typeof getPrisma>) => Promise<ModerationOutcome>): Promise<ModerationActionResult> {
  try {
    const db = getPrisma();
    const outcome = await operation(db);
    if (outcome.status === 'REJECTED') return { status: 'ERROR', reason: outcome.reason };
    if (outcome.outboxIds.length > 0) dispatchOutboxSoon(db, outcome.outboxIds, 'outbox-after-support-moderation');
    return { status: 'DONE' };
  } catch (error) {
    if (error instanceof TenantAccessError) return { status: 'ERROR', reason: 'FORBIDDEN' };
    throw error;
  }
}

/** Ocultar, mantener o volver a enseñar una respuesta de un centro denunciada (Sprint 5.24a). */
export async function moderateSupportReplyAction(payload: unknown): Promise<ModerationActionResult> {
  return runModeration(async (db) => moderateSupportReply(db, await getSessionActor(), payload));
}

/** Cerrar una petición de retirar una imagen y avisar a la familia y a quienes firman (Sprint 5.24a). */
export async function closeImageRequestAction(payload: unknown): Promise<ModerationActionResult> {
  return runModeration(async (db) => closeImageRequest(db, await getSessionActor(), payload));
}

export type RectificationActionResult = { status: 'CLOSED' | 'NOT_FOUND' | 'ALREADY_CLOSED' | 'INVALID' | 'REAUTH_REQUIRED' };

export async function closeRectificationAction(payload: unknown): Promise<RectificationActionResult> {
  try {
    const actor = await requireVerifiedSuperadmin('privacy.request_close');
    return await closeRectificationRequest(getPrisma(), actor, payload);
  } catch (error) {
    if (error instanceof SuperadminRequiredError) return { status: 'REAUTH_REQUIRED' };
    throw error;
  }
}

export type RectifyNameActionResult = { status: 'DONE' | 'INVALID' | 'NOT_FOUND' | 'NO_ACCOUNT' | 'REAUTH_REQUIRED' };

/** Corregir el nombre de la cuenta de quien pidió la rectificación. El cambio de email no se hace desde la consola (hace falta comprobar que la persona controla el nuevo). */
export async function rectifyNameAction(payload: unknown): Promise<RectifyNameActionResult> {
  try {
    const actor = await requireVerifiedSuperadmin('privacy.rectify_name');
    return await rectifyAccountName(getPrisma(), actor, payload, new Date(), await currentRequestMeta());
  } catch (error) {
    if (error instanceof SuperadminRequiredError) return { status: 'REAUTH_REQUIRED' };
    throw error;
  }
}

export type DirectEmailActionResult = { status: 'SENT'; recipients: number } | { status: 'ERROR'; reason: 'INVALID_INPUT' | 'NOT_FOUND' | 'RATE_LIMITED' | 'NO_RECIPIENTS' | 'REAUTH_REQUIRED' };

const directInput = z.object({ organizationId: z.string().trim().min(1).max(80), email: z.unknown() });

export async function sendDirectEmailAction(payload: unknown): Promise<DirectEmailActionResult> {
  const parsed = directInput.safeParse(payload);
  if (!parsed.success) return { status: 'ERROR', reason: 'INVALID_INPUT' };
  try {
    const db = getPrisma();
    const actor = await requireVerifiedSuperadmin('support.direct_email');
    const outcome = await sendDirectEmailToOrganization(db, actor, getEnv().DATA_HMAC_SECRET, parsed.data.organizationId, parsed.data.email, new Date(), await currentRequestMeta());
    if (outcome.status === 'REJECTED') return { status: 'ERROR', reason: outcome.reason };
    dispatchOutboxSoon(db, outcome.outboxIds, 'outbox-after-direct-email');
    return { status: 'SENT', recipients: outcome.recipients };
  } catch (error) {
    if (error instanceof SuperadminRequiredError) return { status: 'ERROR', reason: 'REAUTH_REQUIRED' };
    throw error;
  }
}

/**
 * Desistimiento de Mi Hucha pedido por email (Sprint 5.15, decisión 107): buscar las aportaciones vivas de una persona por su email y cancelar la que pide con el día de
 * su email. Las dos piden el Super-Admin verificado (busca datos de una persona y mueve dinero). La gestión devuelta se pide a Paycomet después de responder; si falla,
 * la envía la tarea `MASS_REFUND`. El aviso a la persona sale al momento.
 */
export type WithdrawalLookupResult = WithdrawalLookup | { status: 'REAUTH_REQUIRED' };

export async function lookupWithdrawalAction(payload: unknown): Promise<WithdrawalLookupResult> {
  try {
    const actor = await requireVerifiedSuperadmin('pledge.withdrawal');
    return await lookupPledgesForWithdrawal(getPrisma(), actor, payload);
  } catch (error) {
    if (error instanceof SuperadminRequiredError) return { status: 'REAUTH_REQUIRED' };
    throw error;
  }
}

export type WithdrawalCancelResult = Exclude<WithdrawalCancel, { status: 'CANCELLED' }> | { status: 'CANCELLED'; feeRefundCents: number; withinWindow: boolean; chargesAfterRequest: number } | { status: 'REAUTH_REQUIRED' };

export async function cancelWithdrawalAction(payload: unknown): Promise<WithdrawalCancelResult> {
  try {
    const db = getPrisma();
    const actor = await requireVerifiedSuperadmin('pledge.withdrawal');
    const outcome = await cancelPledgeForWithdrawal({ db, keyring: getKeyring(), paymentProvider: () => getPaymentProvider(db) }, actor, payload);
    if (outcome.status !== 'CANCELLED') return outcome;
    const pledgeId = (payload as { pledgeId: number }).pledgeId;
    const notices = await db.outboxMessage.findMany({ where: { idempotencyKey: `pledge.cancelled:${pledgeId}`, status: 'PENDING' }, select: { id: true } });
    if (notices.length > 0) dispatchOutboxSoon(db, notices.map((row) => row.id), 'outbox-after-pledge-withdrawal');
    if (outcome.refundContributionIds.length > 0) {
      after(async () => {
        try {
          const deps = buildJobDeps(db);
          await sendPledgeFeeRefunds(db, await deps.paymentProvider(), await deps.refundOriginalIp(), outcome.refundContributionIds);
        } catch (error) {
          reportError(error, { stage: 'pledge-withdrawal-refund' });
        }
      });
    }
    return { status: 'CANCELLED', feeRefundCents: outcome.feeRefundCents, withinWindow: outcome.withinWindow, chargesAfterRequest: outcome.chargesAfterRequest };
  } catch (error) {
    if (error instanceof SuperadminRequiredError) return { status: 'REAUTH_REQUIRED' };
    throw error;
  }
}
