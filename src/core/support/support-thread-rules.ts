import { z } from 'zod';
import type { Prisma } from '@/generated/prisma/client';
import { madridDayStart } from '@/core/audit/audit-query';
import { isTicketCode } from './support-rules';
import { cleanSupportText, FOLLOW_UP_MAX, FOLLOW_UP_MIN, IMAGE_CLOSE_OUTCOMES, REOPEN_DAYS, REPORT_REASONS, THREAD_MESSAGES_PER_SIDE } from './support-text';

/**
 * Reglas puras de la conversación corta de soporte (Sprint 5.24a, SESIÓN D1) y de la denuncia de una respuesta del centro (`L-121`). Sin base de datos.
 *
 * - Mientras la consulta no está resuelta, quien contesta (el centro o KORUM) y la familia escriben por turnos o seguidos, hasta `THREAD_MESSAGES_PER_SIDE` cada
 *   uno **además** de la consulta original.
 * - La familia puede reabrir una consulta resuelta escribiendo en ella durante los `REOPEN_DAYS` días siguientes (hasta el final de ese día en España): vuelve a
 *   «abierta». Pasado ese plazo, se escribe una consulta nueva.
 * - Lo que escribe la entidad a KORUM desde su panel (`fromOrganization`) no tiene conversación (decisión del promotor, 2026-12-13): la sigue en un mensaje nuevo.
 */

export type ThreadAuthor = 'SENDER' | 'ANSWERER';

/** El último momento en el que se puede reabrir una consulta resuelta en `resolvedAt`: el final del decimocuarto día siguiente, en la hora de España. */
export function reopenDeadline(resolvedAt: Date): Date {
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit' }).format(resolvedAt);
  return new Date(madridDayStart(day, REOPEN_DAYS + 1).getTime() - 1);
}

export type FollowUpRejection = 'CLOSED' | 'LIMIT_REACHED' | 'PURGED' | 'NOT_ALLOWED';

export interface FollowUpState {
  topic: string;
  status: 'OPEN' | 'IN_PROGRESS' | 'RESOLVED';
  resolvedAt: Date | null;
  /** Mensajes que la familia ya ha escrito después de la consulta. */
  senderMessages: number;
  /** Consulta vaciada (cuenta suprimida, plazo de conservación o cierre de la entidad). */
  purged: boolean;
  fromOrganization: boolean;
}

export type FollowUpPlan = { ok: true; nextStatus: 'OPEN' | 'IN_PROGRESS'; reopened: boolean } | { ok: false; reason: FollowUpRejection };

export function planFollowUp(ticket: FollowUpState, now: Date): FollowUpPlan {
  if (ticket.fromOrganization) return { ok: false, reason: 'NOT_ALLOWED' };
  if (ticket.purged) return { ok: false, reason: 'PURGED' };
  if (ticket.senderMessages >= THREAD_MESSAGES_PER_SIDE) return { ok: false, reason: 'LIMIT_REACHED' };
  if (ticket.status !== 'RESOLVED') return { ok: true, nextStatus: ticket.status, reopened: false };
  // Una corrección de datos resuelta cerró su solicitud de privacidad: para otra se escribe una nueva.
  if (ticket.topic === 'RECTIFICATION') return { ok: false, reason: 'CLOSED' };
  if (!ticket.resolvedAt || now > reopenDeadline(ticket.resolvedAt)) return { ok: false, reason: 'CLOSED' };
  return { ok: true, nextStatus: 'OPEN', reopened: true };
}

/** ¿Se puede denunciar esta respuesta? Solo las del centro (las de KORUM no), visibles y aún sin denunciar. */
export function canReport(message: { author: ThreadAuthor; hidden: boolean; reported: boolean }, target: 'ORGANIZATION' | 'SUPERADMIN'): boolean {
  return target === 'ORGANIZATION' && message.author === 'ANSWERER' && !message.hidden && !message.reported;
}

const ticketCode = z.string().refine(isTicketCode);
const messageId = z.number().int().positive().max(2_147_483_647);

export const followUpSchema = z
  .object({
    ticketCode,
    message: z.string().transform(cleanSupportText).pipe(z.string().min(FOLLOW_UP_MIN).max(FOLLOW_UP_MAX))
  })
  .strict();
export type FollowUpInput = z.infer<typeof followUpSchema>;

export const reportSchema = z.object({ ticketCode, messageId, reason: z.enum(REPORT_REASONS) }).strict();
export type ReportInput = z.infer<typeof reportSchema>;

/** La decisión de KORUM sobre una denuncia, o volver a enseñar una respuesta ya oculta (cuando la entidad lo pide y tiene razón). */
export const moderationSchema = z.object({ messageId, decision: z.enum(['HIDE', 'KEEP', 'RESTORE']) }).strict();
export type ModerationInput = z.infer<typeof moderationSchema>;

/** KORUM cierra una petición de retirar una imagen (`L-008`): ya retirada o no encontrada. */
export const closeImageRequestSchema = z.object({ ticketCode, outcome: z.enum(IMAGE_CLOSE_OUTCOMES) }).strict();
export type CloseImageRequestInput = z.infer<typeof closeImageRequestSchema>;

/**
 * Las peticiones de retirar una imagen sin resolver: KORUM las ve en la consola desde que llegan, no solo cuando vencen, porque la política de privacidad promete
 * que la imagen se retira en 72 horas «y, si no, KORUM» (§4).
 */
export function openImageRemovalWhere(): Prisma.SupportTicketWhereInput {
  return { topic: 'IMAGE_REMOVAL', target: 'ORGANIZATION', status: { not: 'RESOLVED' }, message: { not: '' } };
}

/** Las respuestas denunciadas que KORUM aún no ha decidido: las cuenta el enlace «Soporte» de la consola y las lista su moderación, siempre con el mismo filtro. */
export function pendingReportWhere(): Prisma.SupportMessageWhereInput {
  return { reportedAt: { not: null }, reportResolvedAt: null, body: { not: '' } };
}

/** Las que se pidieron (o se reabrieron) hace más de `hours` horas. */
export function imageRemovalAskedBefore(hours: number, now: Date): Prisma.SupportTicketWhereInput {
  const cutoff = new Date(now.getTime() - hours * 3_600_000);
  // Una consulta reabierta cuenta desde que se reabrió (el mismo criterio que `imageRemovalSince`).
  return { ...openImageRemovalWhere(), OR: [{ reopenedAt: null, createdAt: { lt: cutoff } }, { reopenedAt: { lt: cutoff } }] };
}
