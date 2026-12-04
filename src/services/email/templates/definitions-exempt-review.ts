import { z } from 'zod';
import type { EmailContent, TemplateContext, TemplateDefinition } from './email-content';

/**
 * Revisión de las campañas al 0 % por el Super-Admin (Sprint 5.18a3, decisiones 138 a 140). Los tres van a quienes firman, con el título de la campaña y un
 * botón al Estudio. Sin datos de ninguna familia.
 *
 * - `exemptReview.submitted`: acuse al enviarla. Se revisa en un máximo de 5 días y, sin respuesta, se publica sola el día que dice; mientras tanto no cobra.
 * - `exemptReview.approved`: aprobada por KORUM (con el sello «Causa solidaria revisada por KORUM») o publicada sola a los 5 días; o, si al publicarla algo
 *   había cambiado (la fecha, las cifras), aprobada pero sin publicar, con el motivo: se publica desde el Estudio sin volver a revisión.
 * - `exemptReview.rejected`: no aprobada, con el motivo de la lista y el texto de KORUM. Vuelve al Estudio para corregirla o cambiarla de categoría.
 */

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
/** Día del calendario a mediodía UTC: cae en el mismo día en España con cualquier horario. */
const dayOf = (day: string) => `${day}T12:00:00Z`;
const title = z.string().min(1).max(200);
const initiativeId = z.number().int().positive();

const FAILURES = ['CHANGED', 'FIGURES_CHANGED', 'CLOSING_PAST', 'CLOSING_TOO_LATE', 'QUOTA', 'KYB', 'ENTITY_LEAVING', 'ENTITY_DEBT_OVERDUE', 'GOAL_ABOVE_CAP', 'NOT_PUBLISHABLE'] as const;
const REASONS = ['NOT_IN_CATEGORY', 'UNCLEAR_PURPOSE', 'AMOUNT_MISMATCH', 'IDENTIFIES_PERSON', 'CONTENT_NOT_ALLOWED', 'OTHER'] as const;

function organizationOf(context: TemplateContext, template: string): NonNullable<TemplateContext['organization']> {
  if (!context.organization) throw new Error(`La plantilla ${template} necesita una entidad.`);
  return context.organization;
}

const studioUrl = (context: TemplateContext, slug: string, id: number) => context.url(`/panel/${slug}/estudio?iniciativa=${id}`);

const submittedPayload = z.object({ title, lastDay: isoDay, initiativeId: initiativeId.optional() });

export const exemptReviewSubmitted: TemplateDefinition<z.infer<typeof submittedPayload>> = {
  schema: submittedPayload,
  needs: 'organization',
  build(input, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'exemptReview.submitted');
    const date = context.formatDate(dayOf(input.lastDay));
    return {
      subject: t('exemptReview.submitted.subject', { title: input.title }),
      preheader: t('exemptReview.submitted.preheader', { date }),
      title: t('exemptReview.submitted.title'),
      paragraphs: [t('exemptReview.submitted.body', { title: input.title, date }), t('exemptReview.submitted.noCharge'), t('exemptReview.submitted.seal')],
      facts: [
        { label: t('exemptReview.facts.campaign'), value: input.title },
        { label: t('exemptReview.facts.lastDay'), value: date }
      ],
      button: { label: t('exemptReview.cta'), url: input.initiativeId ? studioUrl(context, organization.slug, input.initiativeId) : context.url(`/panel/${organization.slug}/estudio`) },
      footer: 'organization'
    };
  }
};

const approvedPayload = z.object({ title, initiativeId, automatic: z.boolean(), published: z.boolean(), failure: z.enum(FAILURES).optional(), note: z.string().max(1000).optional() });

export const exemptReviewApproved: TemplateDefinition<z.infer<typeof approvedPayload>> = {
  schema: approvedPayload,
  needs: 'organization',
  build(input, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'exemptReview.approved');
    const kind = input.automatic ? 'automatic' : 'approved';
    const paragraphs = [t(`exemptReview.approved.${kind}.body`, { title: input.title })];
    if (input.note && input.note.trim() !== '') paragraphs.push(t('exemptReview.approved.note', { note: input.note.trim() }));
    if (input.published) {
      paragraphs.push(t(input.automatic ? 'exemptReview.approved.publishedNoSeal' : 'exemptReview.approved.publishedSeal'));
    } else {
      paragraphs.push(t('exemptReview.approved.notPublished', { reason: t(`exemptReview.failures.${input.failure ?? 'NOT_PUBLISHABLE'}`) }));
    }
    return {
      // Publicada sola y sin publicar no se dice «aprobada»: nadie la revisó (auditoría antifraude del 5.18a3, H7).
      subject: t(input.published ? `exemptReview.approved.${kind}.subject` : `exemptReview.approved.${kind}.subjectNotPublished`, { title: input.title }),
      preheader: t(input.published ? 'exemptReview.approved.preheader' : 'exemptReview.approved.preheaderNotPublished'),
      title: t(input.published ? `exemptReview.approved.${kind}.title` : `exemptReview.approved.${kind}.titleNotPublished`),
      paragraphs,
      facts: [{ label: t('exemptReview.facts.campaign'), value: input.title }],
      button: { label: t(input.published ? 'exemptReview.ctaPublished' : 'exemptReview.cta'), url: input.published ? context.url(`/panel/${organization.slug}`) : studioUrl(context, organization.slug, input.initiativeId) },
      footer: 'organization'
    };
  }
};

const rejectedPayload = z.object({ title, initiativeId, reason: z.enum(REASONS), note: z.string().max(1000) });

export const exemptReviewRejected: TemplateDefinition<z.infer<typeof rejectedPayload>> = {
  schema: rejectedPayload,
  needs: 'organization',
  build(input, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'exemptReview.rejected');
    const reason = t(`exemptReview.reasons.${input.reason}`);
    const paragraphs = [t('exemptReview.rejected.body', { title: input.title })];
    if (input.note.trim() !== '') paragraphs.push(t('exemptReview.rejected.note', { note: input.note.trim() }));
    paragraphs.push(t('exemptReview.rejected.next'));
    return {
      subject: t('exemptReview.rejected.subject', { title: input.title }),
      preheader: t('exemptReview.rejected.preheader'),
      title: t('exemptReview.rejected.title'),
      paragraphs,
      facts: [
        { label: t('exemptReview.facts.campaign'), value: input.title },
        { label: t('exemptReview.facts.reason'), value: reason }
      ],
      button: { label: t('exemptReview.cta'), url: studioUrl(context, organization.slug, input.initiativeId) },
      footer: 'organization'
    };
  }
};
