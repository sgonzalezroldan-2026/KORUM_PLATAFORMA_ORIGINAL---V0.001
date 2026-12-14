import { notifySignersQueued, notifySuperadmins } from '@/core/jobs/notify';
import { planTicketAnswer, type AnswerRejection, type InboxStatus, type InboxTargetStatus } from '@/core/support/support-inbox-rules';
import { imageRemovalDeadline, korumImageRemovalDeadline } from '@/core/support/support-text';
import type { Prisma } from '@/generated/prisma/client';
import { isLocale, routing } from '@/i18n/routing';
import type { Db } from '@/lib/db';

/**
 * Cómo contesta quien contesta (Sprint 5.24a): la comparten la bandeja del centro y la de KORUM; quién puede entrar lo decide cada una. La lectura de la
 * conversación está en `support-thread.repository`.
 */

/**
 * Las consultas de una persona: por su autora y, en las anteriores al 5.10b sin autora guardada, por su email. Las que escribió en nombre de su entidad
 * (`fromOrganization`) son de la entidad. Lo comparten la lista de *Mi cuenta* y lo que la persona escribe o denuncia, para que nunca difieran.
 */
export const ownedBy = (user: { id: string; email: string }) => ({ fromOrganization: false, OR: [{ senderUserId: user.id }, { senderUserId: null, senderEmail: user.email }] });

export type AnswerInTxResult = { ok: true; nextStatus: InboxStatus; messageId: number | null } | { ok: false; reason: AnswerRejection };

/**
 * Responde y/o cambia el estado dentro de una transacción. Primero bloquea la fila con una escritura condicional sobre el estado que se leyó (dos personas a la vez no
 * se pisan: la segunda ve el cambio y se rechaza, o espera su turno y cuenta la respuesta de la primera antes de mirar el tope).
 */
export async function answerInTx(
  tx: Db,
  ticket: { id: number; status: InboxStatus },
  request: { reply?: string; status?: InboxTargetStatus },
  now: Date,
  maxAnswers?: number
): Promise<AnswerInTxResult> {
  const { count } = await tx.supportTicket.updateMany({ where: { id: ticket.id, status: ticket.status }, data: { updatedAt: now } });
  if (count !== 1) return { ok: false, reason: 'CONFLICT' };
  const answers = await tx.supportMessage.count({ where: { ticketId: ticket.id, author: 'ANSWERER' } });
  const plan = planTicketAnswer({ status: ticket.status, answers }, request, maxAnswers);
  if (!plan.ok) return { ok: false, reason: plan.reason };
  const created = plan.reply === null ? null : await tx.supportMessage.create({ data: { ticketId: ticket.id, author: 'ANSWERER', body: plan.reply, createdAt: now }, select: { id: true } });
  await tx.supportTicket.update({ where: { id: ticket.id }, data: { status: plan.nextStatus, updatedAt: now, ...(plan.nextStatus === 'RESOLVED' ? { resolvedAt: now } : {}) } });
  return { ok: true, nextStatus: plan.nextStatus, messageId: created?.id ?? null };
}

/**
 * Aviso «tienes una respuesta» a quien escribió, sin copiar el texto (un email puede reenviarse o leerse en una pantalla ajena). Devuelve `null` si la consulta ya no
 * tiene dirección o la cuenta se suprimió: la respuesta queda igual en *Mi cuenta* o en el panel. La clave lleva el mensaje: cada respuesta avisa una vez.
 */
export async function queueReplyNoticeInTx(
  tx: Db,
  input: { ticketCode: string; messageId: number; senderEmail: string | null; organizationId: string | null; organizationName: string; panelOrgSlug?: string | null }
): Promise<number | null> {
  return queueToSenderInTx(tx, {
    senderEmail: input.senderEmail,
    organizationId: input.organizationId,
    templateKey: 'support.replied',
    idempotencyKey: `support.replied:${input.ticketCode}:${input.messageId}`,
    payload: { ticketCode: input.ticketCode, organization: input.organizationName, ...(input.panelOrgSlug ? { panelOrgSlug: input.panelOrgSlug } : {}) }
  });
}

/**
 * Una petición de retirar una imagen (`L-008`), al llegar o al reabrirse, pone en marcha sus 72 horas: avisa a quienes firman con el plazo y a KORUM con hasta cuándo
 * retirarla. Devuelve los identificadores para enviarlos al momento, primero los de quienes firman.
 */
export async function queueImageRemovalNoticesInTx(
  tx: Db,
  input: { organizationId: string; organizationName: string; orgSlug: string; ticketCode: string; batch: string; now: Date }
): Promise<number[]> {
  const deadline = imageRemovalDeadline(input.now).toISOString();
  const ids = await notifySignersQueued(tx, input.organizationId, 'support.imageRemoval', input.batch, { ticketCode: input.ticketCode, organization: input.organizationName, orgSlug: input.orgSlug, deadline });
  ids.push(...(await notifySuperadmins(tx, 'support.imageRemovalKorum', input.batch, { ticketCode: input.ticketCode, organization: input.organizationName, deadline, removeBy: korumImageRemovalDeadline(input.now).toISOString() })));
  return ids;
}

/** Un email a quien escribió una consulta, en su idioma, si sigue teniendo dirección y cuenta. */
export async function queueToSenderInTx(
  tx: Db,
  input: { senderEmail: string | null; organizationId: string | null; templateKey: string; idempotencyKey: string; payload: Prisma.InputJsonObject }
): Promise<number | null> {
  if (!input.senderEmail) return null;
  const recipient = await tx.user.findUnique({ where: { email: input.senderEmail }, select: { id: true, locale: true, gdprAnonymizedAt: true } });
  if (!recipient || recipient.gdprAnonymizedAt) return null;
  const mail = await tx.outboxMessage.create({
    select: { id: true },
    data: {
      idempotencyKey: input.idempotencyKey,
      templateKey: input.templateKey,
      locale: isLocale(recipient.locale) ? recipient.locale : routing.defaultLocale,
      toAddress: input.senderEmail,
      userId: recipient.id,
      organizationId: input.organizationId,
      payloadJson: input.payload
    }
  });
  return mail.id;
}

/**
 * Una petición de retirar una imagen (`L-008`) que seguía abierta cuando su autora suprimió la cuenta conserva su texto hasta que se resuelve (sin él no se sabría qué
 * quitar): al resolverse, se vacía como las demás.
 */
export async function wipeErasedTicketInTx(tx: Db, ticketId: number): Promise<void> {
  const { count } = await tx.supportTicket.updateMany({ where: { id: ticketId, senderEmail: null, senderUserId: null, fromOrganization: false, status: 'RESOLVED' }, data: { subject: '', message: '' } });
  if (count === 1) await tx.supportMessage.deleteMany({ where: { ticketId } });
}
