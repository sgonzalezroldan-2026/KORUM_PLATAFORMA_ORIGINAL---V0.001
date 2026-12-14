'use server';

import { z } from 'zod';
import { getEnv } from '@/config/env';
import { SuperadminRequiredError } from '@/core/security/superadmin-guard';
import type { VerifiedAccountActor } from '@/core/security/verified-actor';
import { getAuthSession, requireVerifiedAccount } from '@/lib/auth/session';
import { dispatchOutboxSoon } from '@/lib/panel/outbox-soon';
import { getPrisma } from '@/lib/prisma';
import { submitSupportTicket, type SupportOutcome } from '@/services/support/support-requests.service';
import { accountReauthIsFresh } from '@/core/security/verified-actor';

/**
 * Enviar una consulta de soporte (Sprint 3.9). Quien escribe sale de la sesión; la entidad, de su `orgSlug` público. Para pedir la rectificación de
 * datos personales (RGPD art. 16) hace falta haber confirmado la identidad hace menos de 10 minutos: si no, se responde `REAUTH_REQUIRED` y la
 * interfaz pide el código por email y vuelve a llamar. El acuse por email sale al momento, sin esperar a la tarea diaria.
 */

const localeOf = z.object({ locale: z.string().max(10).optional(), topic: z.string().optional() });

export async function submitSupportTicketAction(payload: unknown): Promise<Omit<Extract<SupportOutcome, { status: 'SENT' }>, 'outboxId' | 'noticeIds'> | Extract<SupportOutcome, { status: 'REJECTED' }> | { status: 'LOGIN_REQUIRED' }> {
  const session = await getAuthSession();
  if (!session) return { status: 'LOGIN_REQUIRED' };
  const extra = localeOf.safeParse(payload);
  let actor: VerifiedAccountActor | null = null;
  // Sin la identidad confirmada no se pide el actor: preguntarlo anotaría un intento denegado por cada envío (Sprint 5.24b, P26).
  if (extra.success && extra.data.topic === 'RECTIFICATION' && (await accountReauthIsFresh(getPrisma(), { userId: session.userId, sessionId: session.sessionId }))) {
    try {
      actor = await requireVerifiedAccount('support.rectification');
    } catch (error) {
      if (!(error instanceof SuperadminRequiredError)) throw error;
    }
  }
  const db = getPrisma();
  const outcome = await submitSupportTicket({ db, hmacSecret: getEnv().DATA_HMAC_SECRET }, { userId: session.userId, payload, actor, locale: extra.success ? (extra.data.locale ?? 'es') : 'es' });
  if (outcome.status !== 'SENT') return outcome;
  const { outboxId, noticeIds, ...result } = outcome;
  const ids = [outboxId, ...noticeIds];
  dispatchOutboxSoon(db, ids, 'outbox-after-support-ticket');
  return result;
}
