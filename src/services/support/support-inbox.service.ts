import { resolveAlert, raiseAlert } from '@/core/jobs/ops-alerts';
import { dataHmac } from '@/core/security/crypto';
import { imageRemovalSince } from '@/core/support/support-text';
import { answerTicketSchema, entityMessageSchema, type AnswerRejection } from '@/core/support/support-inbox-rules';
import { isLocale, routing, type Locale } from '@/i18n/routing';
import { inTransaction } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { releaseAttempt, reserveAttempt } from '@/lib/rate-limit';
import { SUPPORT_ORG_TICKET_DAILY_RULE, SUPPORT_ORG_TICKET_RULE } from '@/lib/rate-limit-rules';
import { recordAudit, type SessionActor } from '@/repositories/tenant-guard';
import { writeAudit } from '@/services/audit/audit.service';
import { requireSigner } from '@/services/panel/kyb.service';
import { allocateTicketCode } from './ticket-code';
import { attachToTicketInTx, SupportAttachmentError } from './support-attachments.service';
import { imagesChangedSince } from './image-changes';
import { answerInTx, queueReplyNoticeInTx, queueToSenderInTx, wipeErasedTicketInTx } from './support-thread';

/**
 * Bandeja de soporte del centro (Sprint 4.4c, prototipo `id="sch-sub-support"` y `function submitSchoolTicketToSuperAdmin`). Las personas firmantes de
 * **su** entidad (con el segundo factor) contestan las consultas de las familias dirigidas al centro (`target = ORGANIZATION`) y escriben a KORUM por un
 * buzón propio. Nada de esto enseña ni acepta el email de la familia: quien contesta ve el código, el tema y el texto; el aviso «tienes una respuesta»
 * lo manda el servidor a la dirección que **él** lee de la consulta. Desde el Sprint 5.24a es una conversación corta (`support-thread-rules`) y para quien
 * contesta el estado solo avanza.
 *
 * Una consulta de una familia a KORUM (`PAYMENT`, `ACCOUNT`…) guarda también el `organizationId` del centro pero **no es del centro**: aquí no se lista
 * ni se puede contestar, y pedirla por su código responde igual que una inexistente. La consulta que escribe la propia entidad lleva `fromOrganization`.
 */

export type InboxOutcome = { status: 'OK'; ticketCode: string; outboxId: number | null; resolved: boolean } | { status: 'REJECTED'; reason: AnswerRejection };

export interface InboxDeps {
  db: KorumPrismaClient;
}

/** Contestar y/o cambiar el estado de una consulta de las familias de la entidad. */
export async function answerFamilyTicket(deps: InboxDeps, actor: SessionActor, organizationId: string, payload: unknown, now: Date = new Date()): Promise<InboxOutcome> {
  const { db } = deps;
  const signer = await requireSigner(db, actor, organizationId, 'support.ticket_answer');
  const parsed = answerTicketSchema.safeParse(payload);
  if (!parsed.success) return { status: 'REJECTED', reason: 'INVALID_INPUT' };
  const input = parsed.data;

  return inTransaction(db, async (tx): Promise<InboxOutcome> => {
    // Solo una consulta de las familias a este centro: una de KORUM, de otra entidad o inexistente responde lo mismo (y deja rastro).
    const ticket = await tx.supportTicket.findFirst({
      where: { ticketCode: input.ticketCode, organizationId, target: 'ORGANIZATION', fromOrganization: false },
      select: { id: true, status: true, senderEmail: true, originLabel: true, message: true, topic: true, createdAt: true, reopenedAt: true }
    });
    if (!ticket) {
      await recordAudit(tx, signer, { action: 'tenant.access_denied', organizationId, targetType: 'SupportTicket', targetId: '-', metadata: { reason: 'NOT_AN_ORGANIZATION_TICKET', attempted: 'support.ticket_answer' } });
      return { status: 'REJECTED', reason: 'NOT_FOUND' };
    }
    // Una consulta cuyo texto ya se borró (cuenta suprimida o plazo de conservación) no se contesta: nadie leería la respuesta.
    if (ticket.message === '') return { status: 'REJECTED', reason: 'PURGED' };
    // Una petición de retirar una imagen (`L-008`) solo se da por resuelta diciendo que se ha retirado: si no, la familia se queda sin revisión de KORUM a las 72 horas.
    const removal = ticket.topic === 'IMAGE_REMOVAL' && input.status === 'RESOLVED';
    if (removal && input.imageRemoved !== true) return { status: 'REJECTED', reason: 'IMAGE_NOT_CONFIRMED' };
    // Sin ninguna imagen cambiada ni borrada desde que se pidió, se pregunta antes de darla por retirada (N153); si aun así lo confirma, la consola lo comprueba.
    const unchanged = removal && !(await imagesChangedSince(tx, organizationId, imageRemovalSince(ticket)));
    if (unchanged && input.confirmUnchanged !== true) return { status: 'REJECTED', reason: 'NO_IMAGE_CHANGES' };
    const answered = await answerInTx(tx, ticket, { reply: input.reply, status: input.status }, now);
    if (!answered.ok) return { status: 'REJECTED', reason: answered.reason };
    if (removal) await resolveAlert(tx, `image-removal:${ticket.id}`, now);
    if (unchanged) {
      await raiseAlert(tx, { type: 'IMAGE_REMOVAL_UNCHANGED', severity: 'WARNING', dedupeKey: `image-removal-unchanged:${ticket.id}:${imageRemovalSince(ticket).getTime()}`, organizationId, targetType: 'SupportTicket', targetId: String(ticket.id), detail: { ticketCode: input.ticketCode } }, now);
    }
    await writeAudit(tx, {
      actorType: 'USER',
      actorUserId: signer.userId,
      organizationId,
      action: 'support.ticket_answered',
      targetType: 'SupportTicket',
      targetId: String(ticket.id),
      // Nunca el texto de la respuesta ni el email: solo qué se hizo (y, en una retirada, que quien firma declaró haberla retirado).
      metadata: { ticketCode: input.ticketCode, replied: answered.messageId !== null, from: ticket.status, to: answered.nextStatus, ...(removal ? { imageRemovedDeclared: true } : {}), ...(unchanged ? { imagesUnchanged: true } : {}) }
    });

    // El aviso a la familia sale solo si hay respuesta nueva y la consulta aún tiene dirección (se borra con la cuenta y con la purga de conservación).
    // Una retirada que se resuelve sin escribir se avisa igual: quien la pidió tiene que saber qué se ha decidido.
    const outboxId =
      answered.messageId !== null
        ? await queueReplyNoticeInTx(tx, { ticketCode: input.ticketCode, messageId: answered.messageId, senderEmail: ticket.senderEmail, organizationId, organizationName: ticket.originLabel })
        : removal
          ? await queueToSenderInTx(tx, { senderEmail: ticket.senderEmail, organizationId, templateKey: 'support.imageRequestClosed', idempotencyKey: `support.imageRequestClosed:${input.ticketCode}:${now.getTime()}`, payload: { ticketCode: input.ticketCode, organization: ticket.originLabel, outcome: 'DECLARED' } })
          : null;
    if (removal) await wipeErasedTicketInTx(tx, ticket.id);
    return { status: 'OK', ticketCode: input.ticketCode, outboxId, resolved: answered.nextStatus === 'RESOLVED' };
  });
}

export type KorumMessageOutcome = { status: 'SENT'; ticketCode: string; outboxId: number } | { status: 'REJECTED'; reason: Extract<AnswerRejection, 'INVALID_INPUT'> | 'RATE_LIMITED' | 'CODE_EXHAUSTED' };

/** Buzón prioritario de la entidad hacia KORUM (`fromOrganization`, `target = SUPERADMIN`). El acuse sale en el idioma de la página desde la que escribe. */
export async function sendMessageToKorum(deps: InboxDeps & { hmacSecret: string }, actor: SessionActor, organizationId: string, input: { payload: unknown; locale: string }, now: Date = new Date()): Promise<KorumMessageOutcome> {
  const { db } = deps;
  const signer = await requireSigner(db, actor, organizationId, 'support.korum_message');
  const parsed = entityMessageSchema.safeParse(input.payload);
  if (!parsed.success) return { status: 'REJECTED', reason: 'INVALID_INPUT' };
  const message = parsed.data;
  const locale: Locale = isLocale(input.locale) ? input.locale : routing.defaultLocale;

  // Los topes van por entidad: una cuenta firmante robada no inunda la bandeja de KORUM, que lee estas consultas con prioridad.
  const key = dataHmac(deps.hmacSecret, 'support-org', organizationId);
  const hourly = `${SUPPORT_ORG_TICKET_RULE.prefix}${key}`;
  const daily = `${SUPPORT_ORG_TICKET_DAILY_RULE.prefix}${key}`;
  if (!(await reserveAttempt(db, hourly, SUPPORT_ORG_TICKET_RULE, now))) return { status: 'REJECTED', reason: 'RATE_LIMITED' };
  if (!(await reserveAttempt(db, daily, SUPPORT_ORG_TICKET_DAILY_RULE, now))) {
    await releaseAttempt(db, hourly);
    return { status: 'REJECTED', reason: 'RATE_LIMITED' };
  }

  const outcome = await inTransaction(db, async (tx): Promise<KorumMessageOutcome> => {
    const [organization, user] = await Promise.all([tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { name: true } }), tx.user.findUniqueOrThrow({ where: { id: signer.userId }, select: { email: true } })]);
    const ticketCode = await allocateTicketCode(tx);
    if (ticketCode === null) return { status: 'REJECTED', reason: 'CODE_EXHAUSTED' };
    const created = await tx.supportTicket.create({
      data: { ticketCode, organizationId, originLabel: organization.name, senderEmail: user.email, senderUserId: signer.userId, target: 'SUPERADMIN', fromOrganization: true, topic: message.topic, subject: message.subject, message: message.message, createdAt: now }
    });
    // Los adjuntos ya subidos (decisión 226): si alguno no es de esta entidad o de quien escribe, no se envía nada.
    const attachments = await attachToTicketInTx(tx, { ticketId: created.id, organizationId, uploadedById: signer.userId, fileIds: message.attachments ?? [] });
    await writeAudit(tx, { actorType: 'USER', actorUserId: signer.userId, organizationId, action: 'support.korum_message_created', targetType: 'SupportTicket', targetId: String(created.id), metadata: { topic: message.topic, attachments } });
    const mail = await tx.outboxMessage.create({
      select: { id: true },
      data: { idempotencyKey: `support.received:${ticketCode}`, templateKey: 'support.received', locale, toAddress: user.email, userId: signer.userId, organizationId, payloadJson: { ticketCode, rectification: false, answeredBy: 'SUPERADMIN' } }
    });
    return { status: 'SENT', ticketCode, outboxId: mail.id };
  }).catch((error: unknown): KorumMessageOutcome => {
    if (error instanceof SupportAttachmentError) return { status: 'REJECTED', reason: 'INVALID_INPUT' };
    throw error;
  });
  if (outcome.status === 'REJECTED') {
    await releaseAttempt(db, hourly);
    await releaseAttempt(db, daily);
  }
  return outcome;
}
