import { cleanIdeaText } from '@/core/ideas/idea-text';

/**
 * Límites, temas y limpieza del texto del soporte y del chat de las ideas (Sprint 3.9), sin dependencias de servidor: los usan el formulario de
 * soporte de las familias y el chat de Mi cuenta en el navegador. Aparte de `support-rules.ts`, que usa `zod` y `node:crypto` y lo reexporta (SESIÓN Q1).
 */

export const SUPPORT_SUBJECT_MIN = 5;
export const SUPPORT_SUBJECT_MAX = 120;
export const SUPPORT_MESSAGE_MIN = 20;
export const SUPPORT_MESSAGE_MAX = 2000;
export const CHAT_MESSAGE_MIN = 2;
export const CHAT_MESSAGE_MAX = 600;
/** Mensajes seguidos de la familia sin respuesta del centro: a partir de aquí espera. Evita un monólogo y una bandeja inundada. */
export const CHAT_UNANSWERED_MAX = 3;
/** Tope de mensajes de la familia en una misma idea durante toda su vida. */
export const CHAT_FAMILY_MESSAGES_MAX = 60;

/** Conversación corta (Sprint 5.24a): respuestas de quien contesta y mensajes de la familia **además** de la consulta original, como mucho por cada lado. */
export const THREAD_MESSAGES_PER_SIDE = 5;
/** Días en los que la familia puede reabrir una consulta resuelta escribiendo en ella. */
export const REOPEN_DAYS = 14;
export const FOLLOW_UP_MIN = 5;
export const FOLLOW_UP_MAX = SUPPORT_MESSAGE_MAX;
/** Por qué se denuncia una respuesta del centro (`L-121`): lista cerrada, sin texto libre. */
export const REPORT_REASONS = ['OFFENSIVE', 'PERSONAL_DATA', 'SUSPICIOUS_LINK', 'OTHER'] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

export const SUPPORT_TOPICS = ['INITIATIVE', 'PAYMENT', 'ACCOUNT', 'RECTIFICATION', 'IMAGE_REMOVAL', 'OTHER'] as const;
export type SupportTopicValue = (typeof SUPPORT_TOPICS)[number];
export type SupportTargetValue = 'ORGANIZATION' | 'SUPERADMIN';

/** Horas que tiene la entidad para retirar una imagen que una familia pide quitar (Sprint 5.24a, `L-008`); pasadas, la retira KORUM. */
export const IMAGE_REMOVAL_HOURS = 72;
/** La ruta pública deja guardada una copia de una imagen hasta una hora (`Cache-Control`): KORUM tiene que retirarla esa hora antes de que venza el plazo. */
export const IMAGE_CACHE_HOURS = 1;
/**
 * Desde cuándo la tarea diaria abre la alerta de una petición sin resolver: con una tarea al día (±59 min) se abre como muy tarde hacia las 49 horas y deja casi un día
 * para retirar la imagen. KORUM no depende de ella: recibe un email al momento y la consola enseña la petición desde que llega.
 */
export const IMAGE_ALERT_HOURS = 24;
/** Cómo cierra KORUM, desde la consola, una petición de retirar una imagen: retirada o no encontrada. */
export const IMAGE_CLOSE_OUTCOMES = ['REMOVED', 'NOT_FOUND'] as const;
export type ImageCloseOutcome = (typeof IMAGE_CLOSE_OUTCOMES)[number];
/** Las imágenes públicas que KORUM puede retirar desde la ficha de una entidad, y los motivos (lista cerrada) que recibe quien firma. */
export const IMAGE_KINDS = ['LOGO', 'BANNER', 'COVER', 'BEFORE', 'AFTER', 'SPONSOR_LOGO'] as const;
export type ImageKind = (typeof IMAGE_KINDS)[number];
export const IMAGE_REMOVAL_REASONS = ['FAMILY_REQUEST', 'PRIVACY', 'RIGHTS', 'UNSUITABLE'] as const;
export type ImageRemovalReason = (typeof IMAGE_REMOVAL_REASONS)[number];

/** Hasta cuándo hay que retirar la imagen de una petición recibida en `createdAt`. */
export const imageRemovalDeadline = (createdAt: Date): Date => new Date(createdAt.getTime() + IMAGE_REMOVAL_HOURS * 3_600_000);
/** Hasta cuándo la retira KORUM, si el centro no lo ha hecho, para que en el plazo ya no quede ninguna copia a la vista. */
export const korumImageRemovalDeadline = (since: Date): Date => new Date(imageRemovalDeadline(since).getTime() - IMAGE_CACHE_HOURS * 3_600_000);
/** Recorta a `max` caracteres sin partir un emoji por la mitad (medio carácter hace fallar `encodeURIComponent`). */
export function clipText(text: string, max: number): string {
  return text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');
}
/** Desde cuándo cuentan esas horas: desde la última vez que la familia reabrió la consulta o, si no lo ha hecho, desde que la escribió. */
export const imageRemovalSince = <T extends Date | string>(ticket: { createdAt: T; reopenedAt: T | null }): T => ticket.reopenedAt ?? ticket.createdAt;

/** Una consulta sobre una iniciativa o un evento, y la petición de retirar una imagen, las contesta el centro; pagos, cuenta, datos personales y sugerencias, KORUM. */
export function targetOfTopic(topic: SupportTopicValue): SupportTargetValue {
  return topic === 'INITIATIVE' || topic === 'IMAGE_REMOVAL' ? 'ORGANIZATION' : 'SUPERADMIN';
}

/** Conserva los saltos de línea (un mensaje de soporte tiene párrafos), pero quita lo invisible, lo apilado y los saltos de más. */
export function cleanSupportText(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(cleanIdeaText)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
