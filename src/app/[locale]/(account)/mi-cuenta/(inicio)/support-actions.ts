'use server';

import { getEnv } from '@/config/env';
import { getAuthSession } from '@/lib/auth/session';
import { dispatchOutboxSoon } from '@/lib/panel/outbox-soon';
import { getPrisma } from '@/lib/prisma';
import { reportReply, submitFollowUp, type FollowUpOutcome, type ReportOutcome } from '@/services/support/support-follow-up.service';

/**
 * Acciones de «Mis consultas» (Sprint 5.24a): seguir escribiendo o reabrir una consulta y denunciar una respuesta del centro. Quien actúa sale de la sesión; el
 * servicio comprueba que la consulta sea suya. Los avisos a quienes firman salen al momento.
 */

export type FollowUpActionResult = { status: 'SENT'; reopened: boolean; target: 'ORGANIZATION' | 'SUPERADMIN' } | Extract<FollowUpOutcome, { status: 'REJECTED' }> | { status: 'LOGIN_REQUIRED' };

export async function followUpAction(payload: unknown): Promise<FollowUpActionResult> {
  const session = await getAuthSession();
  if (!session) return { status: 'LOGIN_REQUIRED' };
  const db = getPrisma();
  const outcome = await submitFollowUp({ db, hmacSecret: getEnv().DATA_HMAC_SECRET }, session.userId, payload);
  if (outcome.status !== 'SENT') return outcome;
  if (outcome.outboxIds.length > 0) dispatchOutboxSoon(db, outcome.outboxIds, 'outbox-after-support-follow-up');
  return { status: 'SENT', reopened: outcome.reopened, target: outcome.target };
}

export async function reportReplyAction(payload: unknown): Promise<ReportOutcome | { status: 'LOGIN_REQUIRED' }> {
  const session = await getAuthSession();
  if (!session) return { status: 'LOGIN_REQUIRED' };
  return reportReply({ db: getPrisma(), hmacSecret: getEnv().DATA_HMAC_SECRET }, session.userId, payload);
}
