import { daysBefore, RETENTION } from '@/core/privacy/retention-policy';
import { rotateEncryptedData } from '@/core/security/key-rotation';
import { FAILURE_WINDOW_MS } from '@/core/ticketing/gate-session.service';
import type { Db } from '@/lib/db';
import { purgeStaleAttempts, type PurgeRule } from '@/lib/rate-limit';
import { DOSSIER_RULE, ACCOUNT_EMAIL_CHANGE_RULE, EMAIL_CHANGE_TARGET_FAILURE_RULE, EMAIL_CHANGE_TARGET_RULE, ACCOUNT_ERASURE_RULE, GATE_BLOCK_NOTICE_RULE, GATE_PIN_SET_RULE, GATE_ENTRY_RULE, GATE_REJECTED_NOTICE_RULE, GATE_REQUEST_RULE, ACCOUNT_EXPORT_RULE, ACTIVITY_FUND_RULE, AUTH_EMAIL_RULE, CAMPAIGN_PAYOUT_RULE, CONSOLE_DIRECT_EMAIL_PERSON_RULE, CONSOLE_DIRECT_EMAIL_RULE, GENERAL_EMAIL_CHANGE_RULE, EXPIRED_DECISION_RULE, EARLY_CLOSE_RULE, DEBT_PAYMENT_RULE, EVENT_CHANGE_RULE, EVENT_REFUND_RULE, SPONSOR_LINK_RULE, SPONSOR_INVOICE_ORG_RULE, SPONSOR_INVOICE_SPONSOR_RULE, RESIZE_VOTE_RULE, RESIZE_LINK_IP_RULE, RESIZE_LINK_EMAIL_RULE, AUTH_REQUEST_PURGE_RULE, AUTH_SECOND_FACTOR_FAILURE_RULE, AUTH_SECOND_FACTOR_RULE, CHECKOUT_RULE, CHECKOUT_SEATS_RULE, IDEA_CHAT_RULE, IDEA_PROPOSAL_RULE, ENTITY_IMAGE_UPLOAD_RULE, SUPPORT_ATTACHMENT_UPLOAD_RULE, IDEA_SIGN_RULE, KYB_UPLOAD_RULE, REFERRAL_CODE_RULE, REGISTRATION_RULE, SIGNATURE_REQUEST_RULE, PANEL_SIGN_CODE_RULE, PANEL_SIGN_ATTEMPT_RULE, SUPPORT_ORG_TICKET_DAILY_RULE, SUPPORT_ORG_TICKET_RULE, SUPPORT_TICKET_DAILY_RULE, SUPPORT_TICKET_RULE, SUPPORT_FOLLOW_UP_RULE, WEBHOOK_INVALID_RULE, SUPERADMIN_INVITE_RULE, CONNECTION_TEST_RULE, AUTH_SIGN_IN_FAILURE_RULE, ACCOUNT_PROBE_RULE, TENANT_DENIED_AUDIT_RULE, TENANT_DENIED_ENTITY_RULE, MEASURE_RULE, MILESTONE_SHARE_RULE } from '@/lib/rate-limit-rules';
import type { JobHandler } from '../job-types';
import { checkExpiredSignerHandovers } from './handover-checks';
import { removeRetiredPublicFiles } from './retired-files';
import { checkPendingImageRemovals } from './support-checks';

const MAX_ROUNDS = 20;

/** Contadores con ventana que hay que purgar. Los de `windowMs: null` (p. ej. `gate-pin:event:*`) no están aquí a propósito. */
export const RATE_LIMIT_PURGE_RULES: readonly PurgeRule[] = [{ prefix: 'gate-pin:ip:', windowMs: FAILURE_WINDOW_MS }, DOSSIER_RULE, GATE_ENTRY_RULE, GATE_REQUEST_RULE, GATE_BLOCK_NOTICE_RULE, GATE_REJECTED_NOTICE_RULE, GATE_PIN_SET_RULE, WEBHOOK_INVALID_RULE, SIGNATURE_REQUEST_RULE, PANEL_SIGN_CODE_RULE, PANEL_SIGN_ATTEMPT_RULE, AUTH_EMAIL_RULE, AUTH_REQUEST_PURGE_RULE, AUTH_SECOND_FACTOR_RULE, AUTH_SECOND_FACTOR_FAILURE_RULE, REGISTRATION_RULE, CHECKOUT_RULE, CHECKOUT_SEATS_RULE, IDEA_SIGN_RULE, IDEA_PROPOSAL_RULE, ACCOUNT_EXPORT_RULE, ACCOUNT_ERASURE_RULE, ACCOUNT_EMAIL_CHANGE_RULE, EMAIL_CHANGE_TARGET_RULE, EMAIL_CHANGE_TARGET_FAILURE_RULE, IDEA_CHAT_RULE, SUPPORT_TICKET_RULE, SUPPORT_TICKET_DAILY_RULE, SUPPORT_FOLLOW_UP_RULE, SUPPORT_ORG_TICKET_RULE, SUPPORT_ORG_TICKET_DAILY_RULE, KYB_UPLOAD_RULE, REFERRAL_CODE_RULE, ENTITY_IMAGE_UPLOAD_RULE, SUPPORT_ATTACHMENT_UPLOAD_RULE, ACTIVITY_FUND_RULE, CAMPAIGN_PAYOUT_RULE, CONSOLE_DIRECT_EMAIL_PERSON_RULE, CONSOLE_DIRECT_EMAIL_RULE, GENERAL_EMAIL_CHANGE_RULE, EXPIRED_DECISION_RULE, EARLY_CLOSE_RULE, DEBT_PAYMENT_RULE, EVENT_CHANGE_RULE, EVENT_REFUND_RULE, SPONSOR_LINK_RULE, SPONSOR_INVOICE_ORG_RULE, SPONSOR_INVOICE_SPONSOR_RULE, RESIZE_VOTE_RULE, RESIZE_LINK_IP_RULE, RESIZE_LINK_EMAIL_RULE, SUPERADMIN_INVITE_RULE, CONNECTION_TEST_RULE, AUTH_SIGN_IN_FAILURE_RULE, ACCOUNT_PROBE_RULE, TENANT_DENIED_AUDIT_RULE, TENANT_DENIED_ENTITY_RULE, MEASURE_RULE, MILESTONE_SHARE_RULE];

async function purgeRejectedWebhooks(db: Db, now: Date, limit: number): Promise<number> {
  // Tabla de plazos §3.1: 90 días.
  const cutoff = daysBefore(now, RETENTION.rejectedWebhookDays);
  const stale = await db.webhookEvent.findMany({ where: { status: 'REJECTED', externalEventId: { startsWith: 'rejected:' }, receivedAt: { lt: cutoff } }, take: limit, select: { id: true } });
  if (stale.length === 0) return 0;
  const { count } = await db.webhookEvent.deleteMany({ where: { id: { in: stale.map((row) => row.id) } } });
  return count;
}

async function purgeSignatureChallenges(db: Db, now: Date, limit: number): Promise<number> {
  // Tabla de plazos §3.1: se conserva 7 días más por si hay que explicar un rechazo.
  const cutoff = daysBefore(now, RETENTION.signatureChallengeDays);
  const stale = await db.doubleCheckChallenge.findMany({ where: { OR: [{ expiresAt: { lt: cutoff } }, { consumedAt: { lt: cutoff } }, { revokedAt: { lt: cutoff } }] }, take: limit, select: { id: true } });
  if (stale.length === 0) return 0;
  const { count } = await db.doubleCheckChallenge.deleteMany({ where: { id: { in: stale.map((row) => row.id) } } });
  return count;
}

/**
 * `OPS_HOUSEKEEPING`: limpieza diaria de lo que crece sin parar y ya no sirve (QA-OPS01):
 *   - contadores de intentos por IP caducados;
 *   - notificaciones de pago rechazadas de más de 90 días;
 *   - desafíos de firma caducados, consumidos o revocados hace más de 7 días;
 *   - y, durante una rotación de clave, vuelve a cifrar con la actual lo cifrado con la anterior (`key-rotation.ts`);
 *   - y cierra solos los relevos de firmante caducados (`handover-checks.ts`, Sprint 5.2), sin alerta para el Super-Admin;
 *   - borra del almacén las imágenes públicas retiradas (`retired-files.ts`) y avisa en la consola de las peticiones de retirar una imagen que pasan de 72 horas
 *     (`support-checks.ts`, Sprint 5.24a).
 * Nunca toca asientos, facturas, auditoría ni webhooks de pago válidos (6 años de conservación). La purga de datos personales por plazos es
 * otra tarea (`DATA_RETENTION_PURGE`, semanal).
 */
export const housekeepingHandler: JobHandler = async ({ db, now, batchSize, deps }) => {
  const total = { rateLimits: 0, webhooks: 0, challenges: 0 };
  let hasMore = false;
  // Varias pasadas en la misma ejecución mientras alguna alcance el lote: la tarea es diaria y un flood de subredes distintas hace crecer la tabla más rápido que un lote al día.
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const rateLimits = await purgeStaleAttempts(db, RATE_LIMIT_PURGE_RULES, now, batchSize);
    const webhooks = await purgeRejectedWebhooks(db, now, batchSize);
    const challenges = await purgeSignatureChallenges(db, now, batchSize);
    total.rateLimits += rateLimits;
    total.webhooks += webhooks;
    total.challenges += challenges;
    hasMore = rateLimits >= batchSize || webhooks >= batchSize || challenges >= batchSize;
    if (!hasMore) break;
  }
  const rotation = await rotateEncryptedData(db, deps.keyring(), batchSize, now);
  const expiredHandovers = await checkExpiredSignerHandovers(db, now);
  const pendingImageRemovals = await checkPendingImageRemovals(db, now);
  const retired = await removeRetiredPublicFiles(db, deps.storageProvider, now, batchSize);
  const detail = { ...total, reencrypted: rotation.rotated, undecryptable: rotation.undecryptable, expiredHandovers, pendingImageRemovals, retiredFiles: retired.removed, retiredFilesFailed: retired.failed };
  return { processed: total.rateLimits + total.webhooks + total.challenges + rotation.rotated, hasMore: hasMore || rotation.hasMore, detail };
};
