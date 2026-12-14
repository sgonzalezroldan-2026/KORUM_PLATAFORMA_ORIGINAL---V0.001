import { dataHmac } from '@/core/security/crypto';
import { imageRemovalDeadline, korumImageRemovalDeadline } from '@/core/support/support-text';
import { canReport, followUpSchema, planFollowUp, reportSchema, type FollowUpRejection } from '@/core/support/support-thread-rules';
import { notifySigners, notifySuperadmins } from '@/core/jobs/notify';
import { resolveAlert } from '@/core/jobs/ops-alerts';
import { inTransaction, type Db } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { releaseAttempt, reserveAttempt } from '@/lib/rate-limit';
import { SUPPORT_FOLLOW_UP_RULE } from '@/lib/rate-limit-rules';
import { writeAudit } from '@/services/audit/audit.service';

/**
 * Lo que la familia hace con una consulta ya enviada (Sprint 5.24a, SESIÓN D1): seguir escribiendo (o reabrirla en los 14 días siguientes a resolverse) y denunciar
 * una respuesta del centro (`L-121`). Solo quien la escribió, con su email verificado: la consulta se busca siempre junto a su autora, así que pedir la de otra persona
 * responde igual que una inexistente. El centro sigue sin ver el email de quien escribe: el aviso a quienes firman lleva solo el código.
 */

export interface FollowUpDeps {
  db: KorumPrismaClient;
  hmacSecret: string;
}

export type FollowUpOutcome =
  | { status: 'SENT'; outboxIds: number[]; reopened: boolean; target: 'ORGANIZATION' | 'SUPERADMIN' }
  | { status: 'REJECTED'; reason: FollowUpRejection | 'INVALID_INPUT' | 'RATE_LIMITED' | 'NOT_FOUND' | 'CONFLICT' };

export type ReportOutcome = { status: 'REPORTED' } | { status: 'REJECTED'; reason: 'INVALID_INPUT' | 'NOT_FOUND' | 'ALREADY_REPORTED' | 'NOT_ALLOWED' | 'RATE_LIMITED' };

/** La cuenta que puede escribir en sus consultas: con el email verificado y sin suprimir. */
async function loadOwner(db: KorumPrismaClient, userId: string) {
  const user = await db.user.findUnique({ where: { id: userId }, select: { id: true, email: true, emailVerified: true, gdprAnonymizedAt: true } });
  return user && user.emailVerified && !user.gdprAnonymizedAt ? user : null;
}

/** El cupo por persona, compartido por escribir y denunciar: cada uno le llega a alguien que lo tiene que leer. */
const ownerKey = (deps: FollowUpDeps, userId: string) => `${SUPPORT_FOLLOW_UP_RULE.prefix}${dataHmac(deps.hmacSecret, 'support-sender', userId)}`;

/** Pedir la consulta de otra persona responde igual que una inexistente y deja rastro, sin leer nada de ella. */
const denyForeignTicket = (tx: Db, userId: string, attempted: string) =>
  writeAudit(tx, { actorType: 'USER', actorUserId: userId, organizationId: null, action: 'tenant.access_denied', targetType: 'SupportTicket', targetId: '-', metadata: { reason: 'NOT_OWN_TICKET', attempted } });

const ownedBy = (user: { id: string; email: string }) => ({ fromOrganization: false, OR: [{ senderUserId: user.id }, { senderUserId: null, senderEmail: user.email }] });

export async function submitFollowUp(deps: FollowUpDeps, userId: string, payload: unknown, now: Date = new Date()): Promise<FollowUpOutcome> {
  const parsed = followUpSchema.safeParse(payload);
  if (!parsed.success) return { status: 'REJECTED', reason: 'INVALID_INPUT' };
  const input = parsed.data;
  const { db } = deps;
  const owner = await loadOwner(db, userId);
  if (!owner) return { status: 'REJECTED', reason: 'NOT_FOUND' };
  // Por persona: cada mensaje avisa a quien contesta, y alguien lo tiene que leer.
  const key = ownerKey(deps, owner.id);
  if (!(await reserveAttempt(db, key, SUPPORT_FOLLOW_UP_RULE, now))) return { status: 'REJECTED', reason: 'RATE_LIMITED' };

  const outcome = await inTransaction(db, async (tx): Promise<FollowUpOutcome> => {
    const found = await tx.supportTicket.findFirst({
      where: { ticketCode: input.ticketCode, ...ownedBy(owner) },
      select: { id: true, status: true, organizationId: true, target: true }
    });
    if (!found) {
      await denyForeignTicket(tx, owner.id, 'support.follow_up');
      return { status: 'REJECTED', reason: 'NOT_FOUND' };
    }
    // La fila queda bloqueada antes de contar: dos envíos a la vez no pasan del tope ni reabren dos veces.
    const lock = await tx.supportTicket.updateMany({ where: { id: found.id, status: found.status }, data: { updatedAt: now } });
    if (lock.count !== 1) return { status: 'REJECTED', reason: 'CONFLICT' };
    const ticket = await tx.supportTicket.findUniqueOrThrow({
      where: { id: found.id },
      select: { status: true, topic: true, resolvedAt: true, message: true, originLabel: true, organization: { select: { slug: true, archivedAt: true } }, _count: { select: { messages: { where: { author: 'SENDER' } } } } }
    });
    // Un centro que ya no está en la plataforma no lee nada: la consulta queda como está.
    if (found.target === 'ORGANIZATION' && ticket.organization?.archivedAt) return { status: 'REJECTED', reason: 'CLOSED' };
    const plan = planFollowUp({ topic: ticket.topic, status: ticket.status, resolvedAt: ticket.resolvedAt, senderMessages: ticket._count.messages, purged: ticket.message === '', fromOrganization: false }, now);
    if (!plan.ok) return { status: 'REJECTED', reason: plan.reason };

    const message = await tx.supportMessage.create({ data: { ticketId: found.id, author: 'SENDER', body: input.message, createdAt: now }, select: { id: true } });
    await tx.supportTicket.update({ where: { id: found.id }, data: { status: plan.nextStatus, ...(plan.reopened ? { resolvedAt: null, reopenedAt: now } : {}), updatedAt: now } });
    // Reabierta, una petición de retirar una imagen vuelve a tener sus 72 horas: la alerta del plazo anterior ya no vale.
    if (plan.reopened) await resolveAlert(tx, `image-removal:${found.id}`, now);
    await writeAudit(tx, {
      actorType: 'USER',
      actorUserId: owner.id,
      // Una consulta a KORUM guarda la entidad desde la que se escribió, pero no es suya: no sale en su registro.
      organizationId: found.target === 'ORGANIZATION' ? found.organizationId : null,
      action: 'support.ticket_follow_up',
      targetType: 'SupportTicket',
      targetId: String(found.id),
      metadata: { ticketCode: input.ticketCode, reopened: plan.reopened }
    });

    let outboxIds: number[] = [];
    if (found.target === 'ORGANIZATION' && found.organizationId && ticket.organization) {
      const batch = `${input.ticketCode}:${message.id}`;
      // Reabrir una petición de retirada vuelve a poner en marcha sus 72 horas: quienes firman reciben el plazo nuevo y KORUM lo sabe al momento, como cuando llegó.
      const removal = plan.reopened && ticket.topic === 'IMAGE_REMOVAL';
      const template = removal ? 'support.imageRemoval' : 'support.followUp';
      const base = { ticketCode: input.ticketCode, organization: ticket.originLabel, orgSlug: ticket.organization.slug };
      await notifySigners(tx, found.organizationId, template, batch, removal ? { ...base, deadline: imageRemovalDeadline(now).toISOString() } : { ...base, reopened: plan.reopened });
      outboxIds = (await tx.outboxMessage.findMany({ where: { templateKey: template, idempotencyKey: { startsWith: `${template}:${batch}:` } }, select: { id: true } })).map((row) => row.id);
      if (removal) {
        outboxIds.push(...(await notifySuperadmins(tx, 'support.imageRemovalKorum', batch, { ticketCode: input.ticketCode, organization: ticket.originLabel, deadline: imageRemovalDeadline(now).toISOString(), removeBy: korumImageRemovalDeadline(now).toISOString() })));
      }
    }
    return { status: 'SENT', outboxIds, reopened: plan.reopened, target: found.target };
  });
  // Lo que no llegó a escribirse no gasta cupo, salvo probar códigos ajenos: así no se pueden probar sin límite ni llenar la auditoría.
  if (outcome.status === 'REJECTED' && outcome.reason !== 'NOT_FOUND') await releaseAttempt(db, key);
  return outcome;
}

export async function reportReply(deps: FollowUpDeps, userId: string, payload: unknown, now: Date = new Date()): Promise<ReportOutcome> {
  const parsed = reportSchema.safeParse(payload);
  if (!parsed.success) return { status: 'REJECTED', reason: 'INVALID_INPUT' };
  const { ticketCode, messageId, reason } = parsed.data;
  const { db } = deps;
  const owner = await loadOwner(db, userId);
  if (!owner) return { status: 'REJECTED', reason: 'NOT_FOUND' };
  const key = ownerKey(deps, owner.id);
  if (!(await reserveAttempt(db, key, SUPPORT_FOLLOW_UP_RULE, now))) return { status: 'REJECTED', reason: 'RATE_LIMITED' };

  const outcome = await inTransaction(db, async (tx): Promise<ReportOutcome> => {
    const ticket = await tx.supportTicket.findFirst({
      where: { ticketCode, ...ownedBy(owner) },
      select: { id: true, target: true, messages: { where: { id: messageId }, select: { author: true, hiddenAt: true, reportedAt: true } } }
    });
    const message = ticket?.messages[0];
    if (!ticket || !message) {
      await denyForeignTicket(tx, owner.id, 'support.report_reply');
      return { status: 'REJECTED', reason: 'NOT_FOUND' };
    }
    if (message.reportedAt) return { status: 'REJECTED', reason: 'ALREADY_REPORTED' };
    if (!canReport({ author: message.author, hidden: message.hiddenAt !== null, reported: false }, ticket.target)) return { status: 'REJECTED', reason: 'NOT_ALLOWED' };
    const { count } = await tx.supportMessage.updateMany({ where: { id: messageId, reportedAt: null, hiddenAt: null }, data: { reportedAt: now, reportReason: reason } });
    if (count !== 1) return { status: 'REJECTED', reason: 'ALREADY_REPORTED' };
    // Sin entidad a propósito: que una familia ha denunciado algo es de KORUM hasta que decida (la entidad se entera si se oculta).
    await writeAudit(tx, { actorType: 'USER', actorUserId: owner.id, organizationId: null, action: 'support.reply_reported', targetType: 'SupportTicket', targetId: String(ticket.id), metadata: { ticketCode, messageId, reason } });
    return { status: 'REPORTED' };
  });
  if (outcome.status === 'REJECTED' && outcome.reason !== 'NOT_FOUND') await releaseAttempt(db, key);
  return outcome;
}
