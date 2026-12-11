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

export const SUPPORT_TOPICS = ['INITIATIVE', 'PAYMENT', 'ACCOUNT', 'RECTIFICATION', 'OTHER'] as const;
export type SupportTopicValue = (typeof SUPPORT_TOPICS)[number];
export type SupportTargetValue = 'ORGANIZATION' | 'SUPERADMIN';

/** Una consulta sobre una iniciativa o un evento la contesta el centro; pagos, cuenta, datos personales y sugerencias, KORUM. */
export function targetOfTopic(topic: SupportTopicValue): SupportTargetValue {
  return topic === 'INITIATIVE' ? 'ORGANIZATION' : 'SUPERADMIN';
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
