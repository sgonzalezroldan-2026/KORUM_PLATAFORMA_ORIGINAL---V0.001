import { z } from 'zod';
import type { EmailContent, TemplateContext } from './email-content';

/**
 * Lo que comparten las plantillas: la entidad y la iniciativa que necesitan (sin ellas, la plantilla no se puede pintar y el envío falla con su nombre) y los días
 * del calendario que reciben en su contenido.
 */

export function organizationOf(context: TemplateContext, template: string): NonNullable<TemplateContext['organization']> {
  if (!context.organization) throw new Error(`La plantilla ${template} necesita una entidad.`);
  return context.organization;
}

export function initiativeOf(context: TemplateContext, template: string): NonNullable<TemplateContext['initiative']> {
  if (!context.initiative) throw new Error(`La plantilla ${template} necesita una iniciativa.`);
  return context.initiative;
}

/** El enlace de baja de los recordatorios a las entidades (Sprint 5.25d), listo para extender el contenido: vacío si el envío no lo lleva. */
export function reminderUnsubscribe(context: TemplateContext): Pick<EmailContent, 'unsubscribe'> {
  return context.reminderOptOutPath ? { unsubscribe: { label: context.t('reminders.optOut'), url: context.url(context.reminderOptOutPath) } } : {};
}

/** Un día del calendario (AAAA-MM-DD). */
export const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
/** Un día del calendario a mediodía UTC: en España cae el mismo día, sea invierno o verano. */
export const dayOf = (day: string) => `${day}T12:00:00.000Z`;
