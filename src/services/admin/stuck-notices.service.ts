import { z } from 'zod';
import { reviewNote } from '@/core/admin/org-360-rules';
import { resolveAlert } from '@/core/jobs/ops-alerts';
import { assertVerifiedSuperadmin, revalidateActor, type VerifiedSuperadminActor } from '@/core/security/verified-actor';
import { inTransaction, type Db } from '@/lib/db';
import type { RequestMeta } from '@/repositories/tenant-guard';
import { writeAudit } from '@/services/audit/audit.service';
import { NOTICE_PROVIDER } from '@/services/payments/held-refund-state';
import { auditWho } from './global-rules.service';

/**
 * Avisos de PAYCOMET revisados a mano (Sprint 5.20c3c, N48). Un aviso de devolución o de contracargo que la plataforma no puede asentar (alerta
 * `PAYMENT_NOTICE_STUCK`, desde el día siguiente) se reintentaba cada vez que PAYCOMET lo repetía y la alerta volvía cada día. Ahora el Super-Admin, tras
 * comprobarlo en PAYCOMET, lo da por revisado con su segundo factor reciente y una nota (sin datos personales): el aviso queda `REVIEWED` para siempre (la base
 * de datos no deja cambiarlo), PAYCOMET puede repetirlo sin que se procese y la alerta no vuelve. **No mueve dinero ni escribe asientos.** Ojo: la conciliación
 * diaria compara solo los cobros con PAYCOMET, no sus devoluciones ni sus contracargos, así que si de verdad faltaba algo por asentar nada lo vuelve a señalar
 * (salvo una devolución que pidió la propia plataforma, que sigue en `REFUND_STUCK`). Deshacer la revisión para volver a asentarlo llega en el Sprint 5.20c3d
 * (validación del promotor de la decisión 223, 2026-12-09).
 */

export type StuckNoticeRejection = 'INVALID' | 'NOT_STUCK';

export class StuckNoticeReviewError extends Error {
  constructor(
    readonly reason: StuckNoticeRejection,
    readonly fields: string[] = []
  ) {
    super(`No se puede dar por revisado el aviso: ${reason}.`);
    this.name = 'StuckNoticeReviewError';
  }
}

/** La nota y la casilla «lo he comprobado en PAYCOMET», que el servidor también exige. */
export const stuckNoticeReviewSchema = z.object({ note: reviewNote, checkedInPaycomet: z.literal(true) }).strict();

/** Da por revisado un aviso sin asentar. Devuelve el pedido del aviso (para el mensaje de la consola). */
export async function reviewStuckNotice(db: Db, actor: VerifiedSuperadminActor, eventId: number, raw: unknown, now: Date = new Date(), meta?: RequestMeta): Promise<{ order: string | null }> {
  assertVerifiedSuperadmin(actor, 'payment.review_stuck_notice', now);
  const parsed = stuckNoticeReviewSchema.safeParse(raw);
  if (!parsed.success) throw new StuckNoticeReviewError('INVALID', [...new Set(parsed.error.issues.map((issue) => String(issue.path[0] ?? 'form')))]);
  const { note } = parsed.data;
  return inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'payment.review_stuck_notice', now);
    // Solo un aviso con su alerta abierta (de devolución o de contracargo, con más de un día sin asentar): uno recién llegado, aún en vuelo, no se toca.
    const alert = await tx.opsAlert.findFirst({ where: { dedupeKey: `PAYMENT_NOTICE_STUCK:${eventId}`, status: 'OPEN' }, select: { organizationId: true } });
    if (alert === null) throw new StuckNoticeReviewError('NOT_STUCK');
    // Verificado y sin asentar; si PAYCOMET lo repite a la vez y se asienta, este ya no lo encuentra.
    const { count } = await tx.webhookEvent.updateMany({
      where: { id: eventId, provider: NOTICE_PROVIDER, signatureValid: true, status: { in: ['RECEIVED', 'FAILED'] } },
      data: { status: 'REVIEWED', reviewedAt: now, reviewedById: actor.userId, reviewNote: note }
    });
    if (count !== 1) throw new StuckNoticeReviewError('NOT_STUCK');
    const event = await tx.webhookEvent.findUniqueOrThrow({ where: { id: eventId }, select: { payloadJson: true, errorMessage: true, receivedAt: true } });
    const payload = event.payloadJson !== null && typeof event.payloadJson === 'object' && !Array.isArray(event.payloadJson) ? (event.payloadJson as Record<string, unknown>) : {};
    const order = typeof payload.Order === 'string' ? payload.Order : null;
    await resolveAlert(tx, `PAYMENT_NOTICE_STUCK:${eventId}`, now);
    await writeAudit(tx, {
      ...auditWho(actor, meta),
      organizationId: alert.organizationId,
      action: 'payment.notice_reviewed',
      targetType: 'WebhookEvent',
      targetId: String(eventId),
      metadata: { order, transactionType: typeof payload.TransactionType === 'string' || typeof payload.TransactionType === 'number' ? String(payload.TransactionType) : null, receivedAt: event.receivedAt.toISOString(), note }
    });
    return { order };
  });
}
