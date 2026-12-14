import { z } from 'zod';
import { cleanIdeaText } from '@/core/ideas/idea-rules';
import { cleanSupportText, isTicketCode, SUPPORT_MESSAGE_MAX, SUPPORT_MESSAGE_MIN, SUPPORT_SUBJECT_MAX, SUPPORT_SUBJECT_MIN } from './support-rules';
import { THREAD_MESSAGES_PER_SIDE } from './support-text';

/**
 * Reglas puras de la bandeja de soporte del centro (Sprint 4.4c, prototipo `id="sch-sub-support"`): quién puede contestar qué, cómo avanza el estado y
 * qué puede escribir la entidad a KORUM. Sin base de datos.
 *
 * - **Conversación corta** (Sprint 5.24a, SESIÓN D1): quien contesta escribe hasta `THREAD_MESSAGES_PER_SIDE` respuestas mientras la consulta no está resuelta;
 *   la familia también puede seguir escribiendo (`support-thread-rules`).
 * - **El estado solo avanza para quien contesta:** `OPEN → IN_PROGRESS → RESOLVED`. Una consulta resuelta no la toca; solo la familia la reabre, durante 14 días
 *   (su plazo de conservación corre desde la última vez que se resuelve).
 * - Contestar sin elegir estado pasa la consulta a «en curso» si estaba abierta.
 */

export const REPLY_MIN = 5;
export const REPLY_MAX = SUPPORT_MESSAGE_MAX;

export type InboxStatus = 'OPEN' | 'IN_PROGRESS' | 'RESOLVED';
export type InboxTargetStatus = Exclude<InboxStatus, 'OPEN'>;

export const INBOX_STATUS_ORDER: readonly InboxStatus[] = ['OPEN', 'IN_PROGRESS', 'RESOLVED'];

/** Un campo vacío del formulario es «no lo toco», no un texto vacío que falle la validación. */
const optionalText = (min: number, max: number) =>
  z
    .string()
    .transform(cleanSupportText)
    .pipe(z.string().max(max))
    .transform((value) => (value === '' ? undefined : value))
    .pipe(z.string().min(min).optional())
    .optional();

export const answerTicketSchema = z
  .object({
    ticketCode: z.string().refine(isTicketCode),
    reply: optionalText(REPLY_MIN, REPLY_MAX),
    status: z.enum(['IN_PROGRESS', 'RESOLVED']).optional(),
    // «Hemos retirado la imagen»: sin ella, el centro no puede cerrar una petición de retirada (`L-008`).
    imageRemoved: z.literal(true).optional(),
    // Confirmado el aviso de que no se ha cambiado ninguna imagen desde que se pidió retirarla (Sprint 5.24b, N153).
    confirmUnchanged: z.literal(true).optional()
  })
  .strict()
  .refine((value) => value.reply !== undefined || value.status !== undefined);
export type AnswerTicketInput = z.infer<typeof answerTicketSchema>;

/**
 * Temas con los que la entidad escribe a KORUM: sobre una campaña, un pago o una liquidación, la cuenta, un acuerdo para pagar lo que debe (Sprint 5.20c2, decisión
 * 195: se abre desde la deuda en Liquidaciones con su referencia DE-n) o cualquier otra cosa.
 */
export const ENTITY_TOPICS = ['INITIATIVE', 'PAYMENT', 'ACCOUNT', 'DEBT_AGREEMENT', 'OTHER'] as const;
export type EntityTopic = (typeof ENTITY_TOPICS)[number];

/** La referencia de una deuda que llega en `?acuerdo=` (DE-n); cualquier otra cosa se ignora. */
export const DEBT_AGREEMENT_REFERENCE = /^DE-[1-9][0-9]{0,9}$/;

/** Adjuntos por mensaje del buzón prioritario (decisión 226). */
export const SUPPORT_ATTACHMENTS_MAX = 3;
/** Tamaño máximo de cada adjunto, en MB (el mismo que la regla del fichero `SUPPORT_ATTACHMENT`). */
export const SUPPORT_ATTACHMENT_MAX_MB = 4;

export const entityMessageSchema = z
  .object({
    topic: z.enum(ENTITY_TOPICS),
    subject: z.string().transform(cleanIdeaText).pipe(z.string().min(SUPPORT_SUBJECT_MIN).max(SUPPORT_SUBJECT_MAX)),
    message: z.string().transform(cleanSupportText).pipe(z.string().min(SUPPORT_MESSAGE_MIN).max(SUPPORT_MESSAGE_MAX)),
    // Hasta 3 adjuntos ya subidos (Sprint 5.20c3d, decisión 226), sin repetir: el servicio comprueba que son de esta entidad y de quien escribe.
    attachments: z
      .array(z.string().regex(/^[a-z0-9]{20,40}$/))
      .max(SUPPORT_ATTACHMENTS_MAX)
      .refine((ids) => new Set(ids).size === ids.length)
      .optional()
  })
  .strict();
export type EntityMessageInput = z.infer<typeof entityMessageSchema>;

export type AnswerRejection = 'INVALID_INPUT' | 'NOT_FOUND' | 'ALREADY_RESOLVED' | 'REPLY_LIMIT' | 'NOTHING_TO_CHANGE' | 'CONFLICT' | 'PURGED' | 'IMAGE_NOT_CONFIRMED' | 'NO_IMAGE_CHANGES';

export type AnswerPlan = { ok: true; nextStatus: InboxStatus; reply: string | null } | { ok: false; reason: Extract<AnswerRejection, 'ALREADY_RESOLVED' | 'REPLY_LIMIT' | 'NOTHING_TO_CHANGE'> };

/** Qué pasa si quien contesta pide `request` sobre una consulta que está en `current`. El estado no retrocede y las respuestas tienen un tope (`maxAnswers`). */
export function planTicketAnswer(current: { status: InboxStatus; answers: number }, request: { reply?: string; status?: InboxTargetStatus }, maxAnswers: number = THREAD_MESSAGES_PER_SIDE): AnswerPlan {
  if (current.status === 'RESOLVED') return { ok: false, reason: 'ALREADY_RESOLVED' };
  if (request.reply !== undefined && current.answers >= maxAnswers) return { ok: false, reason: 'REPLY_LIMIT' };
  const nextStatus: InboxStatus = request.status ?? (request.reply !== undefined && current.status === 'OPEN' ? 'IN_PROGRESS' : current.status);
  if (request.reply === undefined && nextStatus === current.status) return { ok: false, reason: 'NOTHING_TO_CHANGE' };
  return { ok: true, nextStatus, reply: request.reply ?? null };
}
