import { z } from 'zod';
import { sponsorDocumentPath } from '@/lib/seo/portal-routes';
import type { EmailContent, TemplateContext, TemplateDefinition } from './email-content';

/**
 * Emails de los plazos de los comercios en modo publicidad (Sprint 5.16c). Ninguno lleva datos del comercio salvo lo que necesita quien lo lee; los que llevan el
 * enlace firmado de su pedido lo declaran secreto y tienen fecha propia.
 *
 * - `sponsor.received` (al comercio): su pago ha llegado, la entidad tiene 14 días para decidir y, si no decide, queda admitido. Con la versión de las condiciones.
 * - `sponsor.decisionReminder` (a quienes firman): faltan 7, 3 o 1 días; si no decidís, quedará admitido (decisión 78).
 * - `sponsor.tacitlyAdmitted` (a quienes firman): ha quedado admitido sin decisión; ahora toca su factura.
 * - `sponsor.invoiceReminder` (a quienes firman): falta subir la factura de la entidad a un comercio admitido (decisión 120).
 * - `sponsor.entityInvoice` (al comercio): la entidad ha subido su factura, con el enlace para descargarla.
 * - `sponsor.badgeEnded` (al comercio): su distintivo ha terminado; que retire el cartel del escaparate (`L-038`).
 */

function organizationOf(context: TemplateContext, template: string): NonNullable<TemplateContext['organization']> {
  if (!context.organization) throw new Error(`La plantilla ${template} necesita una entidad.`);
  return context.organization;
}

const id = z.number().int().positive();
const cents = z.number().int().positive();
const order = z.string().regex(/^K[SR][0-9A-F]{16}$/);
const sig = z.string().regex(/^[0-9a-f]{64}$/);
const termsVersion = z.string().regex(/^\d{4}-\d{2}-\d{2}(?:\.[1-9]\d{0,2})?$/).optional();
const moderationUrl = (context: TemplateContext, slug: string) => context.url(`/panel/${slug}/aprobaciones#comercios`);

const receivedPayload = z.object({ sponsorId: id, amountCents: cents, deadline: z.iso.datetime(), termsVersion });
export const sponsorReceived: TemplateDefinition<z.infer<typeof receivedPayload>> = {
  schema: receivedPayload,
  needs: 'organization',
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'sponsor.received');
    const amount = context.formatMoney(payload.amountCents);
    const deadline = context.formatDate(payload.deadline);
    return {
      subject: t('sponsor.received.subject', { organization: organization.name }),
      preheader: t('sponsor.received.preheader'),
      title: t('sponsor.received.title'),
      paragraphs: [t('sponsor.received.body', { organization: organization.name, amount }), t('sponsor.received.next', { organization: organization.name, deadline })],
      facts: [
        { label: t('sponsor.renewalNotice.amount'), value: amount },
        { label: t('sponsor.received.deadline'), value: deadline },
        ...(payload.termsVersion ? [{ label: t('sponsor.terms'), value: t('receipt.termsValue', { version: payload.termsVersion }) }] : [])
      ],
      button: { label: t('sponsor.reassigned.cta'), url: context.url(`/${organization.slug}/comercios`) },
      footer: 'transactional'
    };
  }
};

const reminderPayload = z.object({ sponsorId: id, amountCents: cents, deadline: z.iso.datetime(), days: z.union([z.literal(7), z.literal(3), z.literal(1)]) });
export const sponsorDecisionReminder: TemplateDefinition<z.infer<typeof reminderPayload>> = {
  schema: reminderPayload,
  needs: 'organization',
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'sponsor.decisionReminder');
    const amount = context.formatMoney(payload.amountCents);
    const deadline = context.formatDateTime(payload.deadline);
    return {
      subject: t('sponsor.decisionReminder.subject', { organization: organization.name, days: payload.days }),
      preheader: t('sponsor.decisionReminder.preheader'),
      title: t('sponsor.decisionReminder.title', { days: payload.days }),
      paragraphs: [t('sponsor.decisionReminder.body', { amount, deadline }), t('sponsor.decisionReminder.what')],
      facts: [
        { label: t('activityFund.amount'), value: amount },
        { label: t('sponsor.awaitingDecision.deadline'), value: deadline }
      ],
      button: { label: t('sponsor.awaitingDecision.cta'), url: moderationUrl(context, organization.slug) },
      footer: 'organization'
    };
  }
};

const tacitPayload = z.object({ sponsorId: id, amountCents: cents });
export const sponsorTacitlyAdmitted: TemplateDefinition<z.infer<typeof tacitPayload>> = {
  schema: tacitPayload,
  needs: 'organization',
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'sponsor.tacitlyAdmitted');
    const amount = context.formatMoney(payload.amountCents);
    return {
      subject: t('sponsor.tacitlyAdmitted.subject', { organization: organization.name }),
      preheader: t('sponsor.tacitlyAdmitted.preheader'),
      title: t('sponsor.tacitlyAdmitted.title'),
      paragraphs: [t('sponsor.tacitlyAdmitted.body', { amount }), t('sponsor.tacitlyAdmitted.invoice'), t('sponsor.tacitlyAdmitted.after')],
      facts: [{ label: t('activityFund.amount'), value: amount }],
      button: { label: t('sponsor.invoiceReminder.cta'), url: moderationUrl(context, organization.slug) },
      footer: 'organization'
    };
  }
};

const invoiceReminderPayload = z.object({ sponsorId: id, amountCents: cents, entityVatCents: cents, days: z.union([z.literal(3), z.literal(7), z.literal(14)]) });
export const sponsorInvoiceReminder: TemplateDefinition<z.infer<typeof invoiceReminderPayload>> = {
  schema: invoiceReminderPayload,
  needs: 'organization',
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'sponsor.invoiceReminder');
    const amount = context.formatMoney(payload.amountCents);
    const vat = context.formatMoney(payload.entityVatCents);
    return {
      subject: t('sponsor.invoiceReminder.subject', { organization: organization.name }),
      preheader: t('sponsor.invoiceReminder.preheader'),
      title: t('sponsor.invoiceReminder.title'),
      paragraphs: [t('sponsor.invoiceReminder.body', { days: payload.days, amount, vat }), t('sponsor.invoiceReminder.how')],
      facts: [
        { label: t('sponsor.invoiceReminder.base'), value: amount },
        { label: t('sponsor.invoiceReminder.vat'), value: vat }
      ],
      button: { label: t('sponsor.invoiceReminder.cta'), url: moderationUrl(context, organization.slug) },
      footer: 'organization'
    };
  }
};

const entityInvoicePayload = z.object({ sponsorId: id, replaced: z.boolean(), order, sig, expiresAt: z.iso.datetime().optional() });
export const sponsorEntityInvoice: TemplateDefinition<z.infer<typeof entityInvoicePayload>> = {
  schema: entityInvoicePayload,
  secretFields: ['sig'],
  needs: 'organization',
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'sponsor.entityInvoice');
    const query = new URLSearchParams({ pedido: payload.order, sig: payload.sig }).toString();
    return {
      subject: t(payload.replaced ? 'sponsor.entityInvoice.subjectReplaced' : 'sponsor.entityInvoice.subject', { organization: organization.name }),
      preheader: t('sponsor.entityInvoice.preheader'),
      title: t('sponsor.entityInvoice.title'),
      paragraphs: [t(payload.replaced ? 'sponsor.entityInvoice.bodyReplaced' : 'sponsor.entityInvoice.body', { entity: organization.legalName }), t('sponsor.entityInvoice.who', { entity: organization.legalName })],
      facts: [],
      button: { label: t('sponsor.entityInvoice.cta'), url: context.url(`${sponsorDocumentPath(organization.slug, 'factura-entidad')}?${query}`) },
      footer: 'transactional'
    };
  }
};

const badgeEndedPayload = z.object({ sponsorId: id, endedAt: z.iso.datetime() });
export const sponsorBadgeEnded: TemplateDefinition<z.infer<typeof badgeEndedPayload>> = {
  schema: badgeEndedPayload,
  needs: 'organization',
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'sponsor.badgeEnded');
    const date = context.formatDate(payload.endedAt);
    return {
      subject: t('sponsor.badgeEnded.subject', { organization: organization.name }),
      preheader: t('sponsor.badgeEnded.preheader'),
      title: t('sponsor.badgeEnded.title'),
      paragraphs: [t('sponsor.badgeEnded.body', { organization: organization.name, date }), t('sponsor.badgeEnded.poster', { organization: organization.name }), t('sponsor.badgeEnded.thanks', { organization: organization.name })],
      facts: [{ label: t('sponsor.badgeEnded.until'), value: date }],
      button: { label: t('sponsor.reassigned.cta'), url: context.url(`/${organization.slug}/comercios`) },
      footer: 'transactional'
    };
  }
};
