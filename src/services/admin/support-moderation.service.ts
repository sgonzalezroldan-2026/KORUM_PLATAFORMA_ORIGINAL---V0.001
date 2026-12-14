import { notifySigners } from '@/core/jobs/notify';
import { resolveAlert } from '@/core/jobs/ops-alerts';
import { imageRemovalDeadline, imageRemovalSince, korumImageRemovalDeadline } from '@/core/support/support-text';
import { closeImageRequestSchema, moderationSchema, openImageRemovalWhere } from '@/core/support/support-thread-rules';
import { inTransaction } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { recordAudit, type SessionActor } from '@/repositories/tenant-guard';
import { queueToSenderInTx, wipeErasedTicketInTx } from '@/services/support/support-thread';
import { authorizeConsoleSession } from './console-alerts.service';

/**
 * Lo que KORUM mira de las consultas dirigidas a un centro (Sprint 5.24a), y solo esto: las respuestas del centro que una familia ha denunciado (`L-121`) y las
 * peticiones de retirar una imagen sin resolver, desde que llegan (`L-008`: la política de privacidad promete 72 horas «y, si no, KORUM»). Nunca ve el email de la
 * familia. Basta el Super-Admin con su segundo factor de esta sesión, como al contestar: no mueve dinero.
 */

export interface ReportedReply {
  messageId: number;
  ticketCode: string;
  organizationId: string | null;
  organizationName: string;
  subject: string;
  question: string;
  reply: string;
  reason: string;
  reportedAt: string;
  /** ¿Está oculta ahora? En las ya decididas, dice si se puede volver a enseñar u ocultar. */
  hidden: boolean;
}

export interface PendingRemoval {
  ticketCode: string;
  organizationId: string | null;
  organizationName: string;
  subject: string;
  message: string;
  createdAt: string;
  /** Cuándo vencen las 72 horas. */
  deadline: string;
  /** Hasta cuándo la retira KORUM para que en el plazo no quede ninguna copia a la vista. */
  removeBy: string;
  /** `TIME`: hay margen · `NOW`: ya toca retirarla · `PASSED`: el plazo venció. */
  stage: 'TIME' | 'NOW' | 'PASSED';
}

export interface ConsoleModerationView {
  pending: ReportedReply[];
  /** Las ya decididas, ocultas o a la vista: KORUM puede cambiar de decisión. */
  reviewed: ReportedReply[];
  /** Todas las peticiones de retirar una imagen sin resolver, la que antes vence primero. */
  removals: PendingRemoval[];
}

const LIMIT = 50;
const REVIEWED_LIMIT = 20;
const REMOVALS_LIMIT = 500;

function pendingRemoval(row: { ticketCode: string; organizationId: string | null; originLabel: string; subject: string; message: string; createdAt: Date; reopenedAt: Date | null }, now: Date): PendingRemoval {
  const since = imageRemovalSince(row);
  const deadline = imageRemovalDeadline(since);
  const removeBy = korumImageRemovalDeadline(since);
  return {
    ticketCode: row.ticketCode,
    organizationId: row.organizationId,
    organizationName: row.originLabel,
    subject: row.subject,
    message: row.message,
    createdAt: row.createdAt.toISOString(),
    deadline: deadline.toISOString(),
    removeBy: removeBy.toISOString(),
    stage: now >= deadline ? 'PASSED' : now >= removeBy ? 'NOW' : 'TIME'
  };
}

const reportSelect = {
  id: true,
  body: true,
  reportReason: true,
  reportedAt: true,
  hiddenAt: true,
  ticket: { select: { ticketCode: true, subject: true, message: true, organizationId: true, originLabel: true } }
} as const;

export async function loadConsoleModeration(db: KorumPrismaClient, now: Date = new Date()): Promise<ConsoleModerationView> {
  const [pending, reviewed, removals] = await Promise.all([
    db.supportMessage.findMany({ where: { reportedAt: { not: null }, reportResolvedAt: null, body: { not: '' } }, orderBy: { reportedAt: 'asc' }, take: LIMIT, select: reportSelect }),
    db.supportMessage.findMany({ where: { reportResolvedAt: { not: null }, body: { not: '' } }, orderBy: { reportResolvedAt: 'desc' }, take: REVIEWED_LIMIT, select: reportSelect }),
    db.supportTicket.findMany({
      where: openImageRemovalWhere(),
      orderBy: { createdAt: 'asc' },
      take: REMOVALS_LIMIT,
      select: { ticketCode: true, organizationId: true, originLabel: true, subject: true, message: true, createdAt: true, reopenedAt: true }
    })
  ]);
  const report = (row: (typeof pending)[number]): ReportedReply => ({
    messageId: row.id,
    ticketCode: row.ticket.ticketCode,
    organizationId: row.ticket.organizationId,
    organizationName: row.ticket.originLabel,
    subject: row.ticket.subject,
    question: row.ticket.message,
    reply: row.body,
    reason: row.reportReason ?? 'OTHER',
    reportedAt: (row.reportedAt ?? now).toISOString(),
    hidden: row.hiddenAt !== null
  });
  return {
    pending: pending.map(report),
    reviewed: reviewed.map(report),
    // Se ordena por cuándo vence, que no es el orden de llegada cuando una consulta se ha reabierto.
    removals: removals.map((row) => pendingRemoval(row, now)).sort((left, right) => left.deadline.localeCompare(right.deadline))
  };
}

export type ModerationOutcome = { status: 'DONE'; outboxIds: number[] } | { status: 'REJECTED'; reason: 'INVALID_INPUT' | 'NOT_FOUND' | 'ALREADY_DECIDED' };

/**
 * Ocultar una respuesta denunciada (la familia deja de verla; quienes firman reciben el motivo y cómo discutirlo), mantenerla o volver a enseñar una oculta.
 * Quien denunció recibe el resultado y, al ocultar o volver a enseñar, quienes firman. La escritura es condicional: dos decisiones a la vez no se pisan.
 */
export async function moderateSupportReply(db: KorumPrismaClient, actor: SessionActor, payload: unknown, now: Date = new Date()): Promise<ModerationOutcome> {
  await authorizeConsoleSession(db, actor, 'support.moderate_reply', 'SupportMessage');
  const parsed = moderationSchema.safeParse(payload);
  if (!parsed.success) return { status: 'REJECTED', reason: 'INVALID_INPUT' };
  const { messageId, decision } = parsed.data;
  return inTransaction(db, async (tx): Promise<ModerationOutcome> => {
    const message = await tx.supportMessage.findUnique({
      where: { id: messageId },
      select: { author: true, reportReason: true, ticket: { select: { ticketCode: true, senderEmail: true, organizationId: true, originLabel: true, organization: { select: { slug: true, name: true } } } } }
    });
    if (!message || message.author !== 'ANSWERER' || message.reportReason === null) return { status: 'REJECTED', reason: 'NOT_FOUND' };
    const { ticket } = message;
    // Ocultar vale también para una denuncia que ya se mantuvo o una respuesta que se volvió a enseñar; mantener, solo para la que espera.
    const where =
      decision === 'RESTORE' ? { id: messageId, hiddenAt: { not: null } } : decision === 'HIDE' ? { id: messageId, reportedAt: { not: null }, hiddenAt: null } : { id: messageId, reportedAt: { not: null }, reportResolvedAt: null };
    const data = decision === 'HIDE' ? { hiddenAt: now, reportResolvedAt: now } : decision === 'KEEP' ? { reportResolvedAt: now } : { hiddenAt: null };
    const { count } = await tx.supportMessage.updateMany({ where, data });
    if (count !== 1) return { status: 'REJECTED', reason: 'ALREADY_DECIDED' };
    const action = decision === 'HIDE' ? 'support.reply_hidden' : decision === 'KEEP' ? 'support.reply_kept' : 'support.reply_restored';
    // Mantenerla no se anota en la entidad: no llegó a saber que se denunció.
    await recordAudit(tx, actor, { action, organizationId: decision === 'KEEP' ? null : ticket.organizationId, targetType: 'SupportMessage', targetId: String(messageId), metadata: { ticketCode: ticket.ticketCode, reason: message.reportReason } }, { required: true });
    const outboxIds: number[] = [];
    const organizationName = ticket.organization?.name ?? ticket.originLabel;
    if (decision !== 'KEEP' && ticket.organizationId && ticket.organization) {
      const template = decision === 'HIDE' ? 'support.replyHidden' : 'support.replyRestored';
      const batch = `${ticket.ticketCode}:${messageId}:${now.getTime()}`;
      const base = { ticketCode: ticket.ticketCode, organization: organizationName, orgSlug: ticket.organization.slug };
      await notifySigners(tx, ticket.organizationId, template, batch, decision === 'HIDE' ? { ...base, reason: message.reportReason } : base);
      const queued = await tx.outboxMessage.findMany({ where: { templateKey: template, idempotencyKey: { startsWith: `${template}:${batch}:` } }, select: { id: true } });
      outboxIds.push(...queued.map((row) => row.id));
    }
    const reporter = await queueToSenderInTx(tx, {
      senderEmail: ticket.senderEmail,
      organizationId: ticket.organizationId,
      templateKey: 'support.reportDecided',
      idempotencyKey: `support.reportDecided:${ticket.ticketCode}:${messageId}:${now.getTime()}`,
      payload: { ticketCode: ticket.ticketCode, organization: organizationName, hidden: decision === 'HIDE', ...(decision === 'RESTORE' ? { restored: true } : {}) }
    });
    if (reporter !== null) outboxIds.push(reporter);
    return { status: 'DONE', outboxIds };
  });
}

/** KORUM cierra una petición de retirar una imagen y se lo dice a la familia y a quienes firman. La imagen se retira antes, desde la ficha de la entidad. */
export async function closeImageRequest(db: KorumPrismaClient, actor: SessionActor, payload: unknown, now: Date = new Date()): Promise<ModerationOutcome> {
  await authorizeConsoleSession(db, actor, 'support.close_image_request', 'SupportTicket');
  const parsed = closeImageRequestSchema.safeParse(payload);
  if (!parsed.success) return { status: 'REJECTED', reason: 'INVALID_INPUT' };
  const { ticketCode, outcome } = parsed.data;
  return inTransaction(db, async (tx): Promise<ModerationOutcome> => {
    const ticket = await tx.supportTicket.findFirst({
      where: { ticketCode, ...openImageRemovalWhere() },
      select: { id: true, senderEmail: true, organizationId: true, originLabel: true, organization: { select: { name: true, slug: true } } }
    });
    if (!ticket) return { status: 'REJECTED', reason: 'NOT_FOUND' };
    const { count } = await tx.supportTicket.updateMany({ where: { id: ticket.id, status: { not: 'RESOLVED' } }, data: { status: 'RESOLVED', resolvedAt: now, updatedAt: now } });
    if (count !== 1) return { status: 'REJECTED', reason: 'ALREADY_DECIDED' };
    await resolveAlert(tx, `image-removal:${ticket.id}`, now);
    await recordAudit(tx, actor, { action: 'support.image_request_closed', organizationId: ticket.organizationId, targetType: 'SupportTicket', targetId: String(ticket.id), metadata: { ticketCode, outcome } }, { required: true });
    const mail = await queueToSenderInTx(tx, {
      senderEmail: ticket.senderEmail,
      organizationId: ticket.organizationId,
      templateKey: 'support.imageRequestClosed',
      idempotencyKey: `support.imageRequestClosed:${ticketCode}:${now.getTime()}`,
      payload: { ticketCode, organization: ticket.organization?.name ?? ticket.originLabel, outcome }
    });
    const outboxIds = mail === null ? [] : [mail];
    // Quienes firman tenían un plazo en marcha: que sepan que ya no tienen que hacer nada.
    if (ticket.organizationId && ticket.organization) {
      const batch = `${ticketCode}:${now.getTime()}`;
      await notifySigners(tx, ticket.organizationId, 'support.imageClosedByKorum', batch, { ticketCode, orgSlug: ticket.organization.slug, outcome });
      const queued = await tx.outboxMessage.findMany({ where: { templateKey: 'support.imageClosedByKorum', idempotencyKey: { startsWith: `support.imageClosedByKorum:${batch}:` } }, select: { id: true } });
      outboxIds.push(...queued.map((row) => row.id));
    }
    await wipeErasedTicketInTx(tx, ticket.id);
    return { status: 'DONE', outboxIds };
  });
}
