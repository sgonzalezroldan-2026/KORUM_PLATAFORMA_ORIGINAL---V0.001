import { z } from 'zod';
import { invalidRuleFields } from '@/core/admin/global-rules';
import { isDebtPaymentOrder } from '@/core/finance/entity-debt-payment-rules';
import { reviewNote } from '@/core/admin/org-360-rules';
import { raiseAlert, resolveAlert } from '@/core/jobs/ops-alerts';
import { assertVerifiedSuperadmin, revalidateActor, type VerifiedSuperadminActor } from '@/core/security/verified-actor';
import { inTransaction, QUEUED_TRANSACTION, type Db } from '@/lib/db';
import type { RequestMeta } from '@/repositories/tenant-guard';
import { writeAudit } from '@/services/audit/audit.service';
import { NOTICE_PROVIDER } from '@/services/payments/held-refund-state';
import { holdPartialRefundForReview, PartialRefundReviewError } from '@/services/payments/partial-refunds';
import { notificationFromStoredPayload, TRANSACTION_CHARGEBACK } from '@/services/payments/paycomet-notification';
import { applyPaymentNotification } from '@/services/payments/payment-events.service';
import { safeErrorMessage } from '@/services/payments/payment-reversals';
import type { InvoicingContext } from '@/services/payments/sponsor-fee-invoice';
import { auditWho } from './global-rules.service';

/**
 * Avisos de PAYCOMET revisados a mano (Sprint 5.20c3c, N48). Un aviso de devolución o de contracargo que la plataforma no puede asentar (alerta
 * `PAYMENT_NOTICE_STUCK`, desde el día siguiente) se reintentaba cada vez que PAYCOMET lo repetía y la alerta volvía cada día. Ahora el Super-Admin, tras
 * comprobarlo en PAYCOMET, lo da por revisado con su segundo factor reciente y una nota (sin datos personales): el aviso queda `REVIEWED` para siempre (la base
 * de datos no deja cambiarlo), PAYCOMET puede repetirlo sin que se procese y la alerta no vuelve. **No mueve dinero ni escribe asientos.** Ojo: la conciliación
 * diaria compara solo los cobros con PAYCOMET, no sus devoluciones ni sus contracargos, así que si de verdad faltaba algo por asentar nada lo vuelve a señalar
 * (salvo una devolución que pidió la propia plataforma, que sigue en `REFUND_STUCK`).
 *
 * **Deshacer la revisión (Sprint 5.20c3d, decisión 228):** si se dio por revisado por error, el Super-Admin lo deshace con su segundo factor reciente y una nota:
 * el aviso vuelve a `FAILED` sin su revisión (la base guarda quién, cuándo y por qué se deshizo; lo revisado queda en la auditoría) y, en otra transacción, se
 * vuelve a asentar como una nueva entrega de PAYCOMET (se reserva antes de bloquear nada, como el aviso). Si se asienta, la alerta queda cerrada; si vuelve a
 * fallar, queda fallido con su motivo y su alerta vuelve a abrirse al momento, para revisarlo de nuevo.
 */

export type StuckNoticeRejection = 'INVALID' | 'NOT_STUCK' | 'NOT_REVIEWED';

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
  if (!parsed.success) throw new StuckNoticeReviewError('INVALID', invalidRuleFields(parsed.error));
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
    const event = await tx.webhookEvent.findUniqueOrThrow({ where: { id: eventId }, select: { payloadJson: true, receivedAt: true } });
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

/** La nota de por qué se deshace, que el servidor también exige. */
export const undoStuckNoticeReviewSchema = z.object({ note: reviewNote }).strict();

/** Lo que pasó al volver a asentar el aviso: asentado, vuelve a fallar (con su alerta abierta) o no se puede leer (sigue fallido, también con su alerta). */
export type StuckNoticeReplay = 'APPLIED' | 'FLAGGED' | 'FAILED' | 'UNREADABLE';

const objectOf = (value: unknown): Record<string, unknown> => (value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

/** Deshace la revisión de un aviso y lo vuelve a asentar. Devuelve el pedido del aviso y lo que pasó al asentarlo. */
export async function undoStuckNoticeReview(
  db: Db,
  actor: VerifiedSuperadminActor,
  eventId: number,
  raw: unknown,
  now: Date = new Date(),
  meta?: RequestMeta,
  options: { invoicing?: InvoicingContext } = {}
): Promise<{ order: string | null; replay: StuckNoticeReplay }> {
  assertVerifiedSuperadmin(actor, 'payment.undo_notice_review', now);
  const parsed = undoStuckNoticeReviewSchema.safeParse(raw);
  if (!parsed.success) throw new StuckNoticeReviewError('INVALID', [...new Set(parsed.error.issues.map((issue) => String(issue.path[0] ?? 'form')))]);
  const { note } = parsed.data;
  const undone = await inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'payment.undo_notice_review', now);
    const event = await tx.webhookEvent.findFirst({
      where: { id: eventId, provider: NOTICE_PROVIDER, signatureValid: true, status: 'REVIEWED' },
      select: { externalEventId: true, payloadJson: true, receivedAt: true, reviewedAt: true, reviewNote: true }
    });
    if (event === null) throw new StuckNoticeReviewError('NOT_REVIEWED');
    const { count } = await tx.webhookEvent.updateMany({
      where: { id: eventId, status: 'REVIEWED' },
      data: { status: 'FAILED', reviewedAt: null, reviewedById: null, reviewNote: null, reviewUndoneAt: now, reviewUndoneById: actor.userId, reviewUndoNote: note }
    });
    if (count !== 1) throw new StuckNoticeReviewError('NOT_REVIEWED');
    const payload = objectOf(event.payloadJson);
    const order = typeof payload.Order === 'string' ? payload.Order : null;
    const organizationId = await organizationOfOrder(tx, order, eventId);
    await writeAudit(tx, {
      ...auditWho(actor, meta),
      organizationId,
      action: 'payment.notice_review_undone',
      targetType: 'WebhookEvent',
      targetId: String(eventId),
      // Lo que se deshace: la revisión anterior (la base la vacía del aviso) y la nota de ahora.
      metadata: { order, receivedAt: event.receivedAt.toISOString(), reviewedAt: event.reviewedAt?.toISOString() ?? null, reviewNote: event.reviewNote, note }
    });
    return { order, organizationId, externalEventId: event.externalEventId, payloadJson: event.payloadJson, receivedAt: event.receivedAt };
  });
  const replay = await replayNotice(db, eventId, undone, now, options);
  return { order: undone.order, replay };
}

/**
 * La entidad del aviso, para la auditoría y para la alerta que se vuelve a abrir: la del cobro o la del pago de deuda de su pedido, como al señalarlo
 * (`flagStuckNotices`). La alerta del aviso solo sirve de respaldo: se borra a los 12 meses de cerrarse, y la revisión se puede deshacer después (N103).
 */
async function organizationOfOrder(db: Db, order: string | null, eventId: number): Promise<string | null> {
  if (order !== null) {
    const owner = isDebtPaymentOrder(order)
      ? await db.entityDebtPayment.findUnique({ where: { paycometOrder: order }, select: { organizationId: true } })
      : await db.contribution.findUnique({ where: { paycometOrder: order }, select: { organizationId: true } });
    if (owner) return owner.organizationId;
  }
  const alert = await db.opsAlert.findFirst({ where: { dedupeKey: `PAYMENT_NOTICE_STUCK:${eventId}` }, select: { organizationId: true } });
  return alert?.organizationId ?? null;
}

/** Vuelve a asentar el aviso en su propia transacción; si no puede, lo deja fallido con su motivo y vuelve a abrir su alerta. */
async function replayNotice(
  db: Db,
  eventId: number,
  event: { order: string | null; organizationId: string | null; externalEventId: string; payloadJson: unknown; receivedAt: Date },
  now: Date,
  options: { invoicing?: InvoicingContext }
): Promise<StuckNoticeReplay> {
  const notification = notificationFromStoredPayload(event.externalEventId, event.payloadJson);
  let replay: StuckNoticeReplay = 'UNREADABLE';
  let outcome: 'APPLIED' | 'FLAGGED' | 'TAKEN' | null = null;
  if (notification) {
    try {
      const applied = await inTransaction(
        db,
        async (tx) => {
          const claim = await tx.webhookEvent.updateMany({ where: { id: eventId, status: 'FAILED' }, data: { status: 'PROCESSED', processedAt: now, errorMessage: null, attempts: { increment: 1 } } });
          if (claim.count === 0) return 'TAKEN' as const;
          await applyPaymentNotification(tx, notification, now, options);
          // Un segundo aviso de devolución del mismo pedido (N67) no asienta nada: queda marcado con su alerta, y no se dice «asentado».
          const flagged = await tx.webhookEvent.findUniqueOrThrow({ where: { id: eventId }, select: { repeatedRefundAt: true } });
          return flagged.repeatedRefundAt === null ? ('APPLIED' as const) : ('FLAGGED' as const);
        },
        QUEUED_TRANSACTION
      );
      outcome = applied;
    } catch (error) {
      replay = 'FAILED';
      // Lo que sigue a un fallo no debe impedir volver a abrir la alerta (la revisión ya se deshizo).
      await db.webhookEvent
        .updateMany({ where: { id: eventId, status: 'FAILED' }, data: { errorMessage: safeErrorMessage(error), attempts: { increment: 1 } } })
        .catch(() => undefined);
      // Como al recibirlo (Sprint 5.14c): un contracargo o una devolución por otro importe de un cobro devuelto en parte retiene la devolución parcial pendiente.
      if (error instanceof PartialRefundReviewError) await holdPartialRefundForReview(db, error.contributionId, now).catch(() => undefined);
    }
  }
  if (outcome === 'APPLIED' || outcome === 'FLAGGED') {
    // Ya asentado (o marcado como repetido): fuera del intento, para que un fallo al cerrar la alerta no lo haga pasar por «vuelve a fallar».
    await resolveAlert(db, `PAYMENT_NOTICE_STUCK:${eventId}`, now).catch(() => undefined);
    return outcome;
  }
  if (outcome === 'TAKEN') {
    // Otra entrega de PAYCOMET lo reservó antes: se dice lo que ha pasado con él, nunca «asentado» sin estarlo.
    const current = await db.webhookEvent.findUnique({ where: { id: eventId }, select: { status: true, repeatedRefundAt: true } });
    if (current?.status === 'PROCESSED') return current.repeatedRefundAt === null ? 'APPLIED' : 'FLAGGED';
    replay = 'FAILED';
  }
  const payload = objectOf(event.payloadJson);
  // La revisión ya se deshizo y el aviso quedó fallido: si ahora no se puede abrir la alerta (la base no responde), no se dice «no se ha podido deshacer»; la
  // comprobación diaria de los avisos atascados la vuelve a abrir (N103).
  await raiseAlert(
    db,
    {
      type: 'PAYMENT_NOTICE_STUCK',
      severity: 'CRITICAL',
      dedupeKey: `PAYMENT_NOTICE_STUCK:${eventId}`,
      organizationId: event.organizationId,
      targetType: 'WebhookEvent',
      targetId: String(eventId),
      detail: { order: event.order, notice: payload.TransactionType === TRANSACTION_CHARGEBACK ? 'CHARGEBACK' : 'REFUND', receivedAt: event.receivedAt.toISOString() }
    },
    now
  ).catch(() => undefined);
  return replay;
}

/** Un aviso revisado a mano, para la consola (decisión 228): lo que hace falta para reconocerlo en PAYCOMET y por qué se dio por revisado. */
export interface ReviewedNoticeView {
  eventId: number;
  order: string | null;
  notice: 'CHARGEBACK' | 'REFUND';
  receivedAt: string;
  reviewedAt: string;
  note: string;
}

/** Cuántos enseña la consola: los más recientes. */
const REVIEWED_NOTICES_SHOWN = 20;

/** Los avisos revisados a mano, del más reciente al más antiguo. Solo lectura: quien llama ya pasó `authorizeSuperadmin`. */
export async function loadReviewedNotices(db: Db, limit: number = REVIEWED_NOTICES_SHOWN): Promise<ReviewedNoticeView[]> {
  const rows = await db.webhookEvent.findMany({
    where: { provider: NOTICE_PROVIDER, signatureValid: true, status: 'REVIEWED' },
    orderBy: [{ reviewedAt: 'desc' }, { id: 'desc' }],
    take: limit,
    select: { id: true, payloadJson: true, receivedAt: true, reviewedAt: true, reviewNote: true }
  });
  return rows.flatMap((row) => {
    if (row.reviewedAt === null || row.reviewNote === null) return [];
    const payload = objectOf(row.payloadJson);
    return [
      {
        eventId: row.id,
        order: typeof payload.Order === 'string' ? payload.Order : null,
        notice: payload.TransactionType === TRANSACTION_CHARGEBACK ? 'CHARGEBACK' : 'REFUND',
        receivedAt: row.receivedAt.toISOString(),
        reviewedAt: row.reviewedAt.toISOString(),
        note: row.reviewNote
      }
    ];
  });
}
