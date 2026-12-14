import { z } from 'zod';
import { IMAGE_CLOSE_OUTCOMES, IMAGE_REMOVAL_REASONS, IMAGE_KINDS, REPORT_REASONS } from '@/core/support/support-text';
import type { EmailContent, TemplateContext, TemplateDefinition } from './email-content';
import { organizationOf } from './template-guards';

/**
 * Avisos de las consultas y de las imágenes (Sprint 5.24a). A quienes firman: la familia volvió a escribir (`support.followUp`), piden retirar una imagen
 * (`support.imageRemoval`, con sus 72 horas), KORUM cerró esa petición (`support.imageClosedByKorum`), KORUM ocultó una respuesta denunciada (`support.replyHidden`), la volvió a enseñar (`support.replyRestored`) o retiró una
 * imagen (`image.removedByKorum`). A KORUM: piden retirar una imagen (`support.imageRemovalKorum`), con hasta cuándo la tiene que retirar si el centro no lo hace. A la
 * familia: el resultado de su denuncia (`support.reportDecided`) y de su petición de retirada (`support.imageRequestClosed`). Ninguno copia textos ni emails.
 */

const ticketCode = z.string().regex(/^TCK-[A-HJKMNP-Z2-9]{6}$/);
const orgSlug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);
const organizationName = z.string().min(1).max(200);

const supportPanel = (context: TemplateContext, slug: string) => context.url(`/panel/${slug}/soporte`);

const followUpPayload = z.object({ ticketCode, orgSlug, reopened: z.boolean() });
export const supportFollowUp: TemplateDefinition<z.infer<typeof followUpPayload>> = {
  schema: followUpPayload,
  needs: 'organization',
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'support.followUp');
    const key = payload.reopened ? 'support.followUp.reopened' : 'support.followUp.open';
    return {
      subject: t(`${key}.subject`, { code: payload.ticketCode }),
      preheader: t(`${key}.preheader`, { organization: organization.name }),
      title: t(`${key}.title`),
      paragraphs: [t(`${key}.body`)],
      facts: [{ label: t('support.received.code'), value: payload.ticketCode }],
      button: { label: t('support.followUp.cta'), url: supportPanel(context, payload.orgSlug) },
      footer: 'organization'
    };
  }
};

const imageRemovalPayload = z.object({ ticketCode, orgSlug, deadline: z.iso.datetime() });
export const supportImageRemoval: TemplateDefinition<z.infer<typeof imageRemovalPayload>> = {
  schema: imageRemovalPayload,
  needs: 'organization',
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'support.imageRemoval');
    const deadline = context.formatDateTime(payload.deadline);
    return {
      subject: t('support.imageRemoval.subject', { code: payload.ticketCode }),
      preheader: t('support.imageRemoval.preheader', { organization: organization.name }),
      title: t('support.imageRemoval.title'),
      paragraphs: [t('support.imageRemoval.body', { deadline }), t('support.imageRemoval.how')],
      facts: [
        { label: t('support.received.code'), value: payload.ticketCode },
        { label: t('support.imageRemoval.deadline'), value: deadline }
      ],
      button: { label: t('support.followUp.cta'), url: supportPanel(context, payload.orgSlug) },
      footer: 'organization'
    };
  }
};

const replyHiddenPayload = z.object({ ticketCode, orgSlug, reason: z.enum(REPORT_REASONS) });
export const supportReplyHidden: TemplateDefinition<z.infer<typeof replyHiddenPayload>> = {
  schema: replyHiddenPayload,
  needs: 'organization',
  sender: 'platform',
  build(payload, context): EmailContent {
    const { t } = context;
    organizationOf(context, 'support.replyHidden');
    return {
      subject: t('support.replyHidden.subject', { code: payload.ticketCode }),
      preheader: t('support.replyHidden.preheader'),
      title: t('support.replyHidden.title'),
      paragraphs: [t('support.replyHidden.body'), t('support.replyHidden.contest')],
      facts: [
        { label: t('support.received.code'), value: payload.ticketCode },
        { label: t('support.replyHidden.reasonLabel'), value: t(`support.replyHidden.reasons.${payload.reason}`) }
      ],
      button: { label: t('support.followUp.cta'), url: supportPanel(context, payload.orgSlug) },
      footer: 'organization'
    };
  }
};

const imageRemovalKorumPayload = z.object({ ticketCode, organization: organizationName, deadline: z.iso.datetime(), removeBy: z.iso.datetime() });
export const supportImageRemovalKorum: TemplateDefinition<z.infer<typeof imageRemovalKorumPayload>> = {
  schema: imageRemovalKorumPayload,
  sender: 'platform',
  build(payload, context): EmailContent {
    const { t } = context;
    const deadline = context.formatDateTime(payload.deadline);
    return {
      subject: t('support.imageRemovalKorum.subject', { code: payload.ticketCode }),
      preheader: t('support.imageRemovalKorum.preheader', { organization: payload.organization }),
      title: t('support.imageRemovalKorum.title'),
      paragraphs: [t('support.imageRemovalKorum.body', { organization: payload.organization, deadline, removeBy: context.formatDateTime(payload.removeBy) })],
      facts: [
        { label: t('support.received.code'), value: payload.ticketCode },
        { label: t('support.imageRemoval.deadline'), value: deadline }
      ],
      button: { label: t('support.imageRemovalKorum.cta'), url: context.url('/admin/soporte') },
      footer: 'account'
    };
  }
};

const replyRestoredPayload = z.object({ ticketCode, orgSlug });
export const supportReplyRestored: TemplateDefinition<z.infer<typeof replyRestoredPayload>> = {
  schema: replyRestoredPayload,
  needs: 'organization',
  sender: 'platform',
  build(payload, context): EmailContent {
    const { t } = context;
    organizationOf(context, 'support.replyRestored');
    return {
      subject: t('support.replyRestored.subject', { code: payload.ticketCode }),
      preheader: t('support.replyRestored.preheader'),
      title: t('support.replyRestored.title'),
      paragraphs: [t('support.replyRestored.body')],
      facts: [{ label: t('support.received.code'), value: payload.ticketCode }],
      button: { label: t('support.followUp.cta'), url: supportPanel(context, payload.orgSlug) },
      footer: 'organization'
    };
  }
};

const reportDecidedPayload = z.object({ ticketCode, organization: organizationName, hidden: z.boolean(), restored: z.boolean().optional() });
export const supportReportDecided: TemplateDefinition<z.infer<typeof reportDecidedPayload>> = {
  schema: reportDecidedPayload,
  sender: 'platform',
  build(payload, context): EmailContent {
    const { t } = context;
    const key = payload.restored ? 'support.reportDecided.restored' : payload.hidden ? 'support.reportDecided.hidden' : 'support.reportDecided.kept';
    return {
      subject: t('support.reportDecided.subject', { code: payload.ticketCode }),
      preheader: t(`${key}.preheader`),
      title: t(`${key}.title`),
      paragraphs: [t(`${key}.body`, { organization: payload.organization })],
      facts: [{ label: t('support.received.code'), value: payload.ticketCode }],
      button: { label: t('support.viewTicket'), url: context.url('/mi-cuenta#support') },
      footer: 'account'
    };
  }
};

// `DECLARED`: la resolvió la propia entidad; el email lo dice como algo que ella indica, porque KORUM no lo ha comprobado.
const imageClosedPayload = z.object({ ticketCode, organization: organizationName, outcome: z.enum([...IMAGE_CLOSE_OUTCOMES, 'DECLARED']) });
export const supportImageRequestClosed: TemplateDefinition<z.infer<typeof imageClosedPayload>> = {
  schema: imageClosedPayload,
  sender: 'platform',
  build(payload, context): EmailContent {
    const { t } = context;
    const key = `support.imageRequestClosed.${payload.outcome}`;
    return {
      subject: t('support.imageRequestClosed.subject', { code: payload.ticketCode }),
      preheader: t(`${key}.preheader`),
      title: t(`${key}.title`),
      paragraphs: [t(`${key}.body`, { organization: payload.organization })],
      facts: [{ label: t('support.received.code'), value: payload.ticketCode }],
      button: { label: t('support.viewTicket'), url: context.url('/mi-cuenta#support') },
      footer: 'account'
    };
  }
};

const imageClosedByKorumPayload = z.object({ ticketCode, orgSlug, outcome: z.enum(IMAGE_CLOSE_OUTCOMES) });
export const supportImageClosedByKorum: TemplateDefinition<z.infer<typeof imageClosedByKorumPayload>> = {
  schema: imageClosedByKorumPayload,
  needs: 'organization',
  sender: 'platform',
  build(payload, context): EmailContent {
    const { t } = context;
    organizationOf(context, 'support.imageClosedByKorum');
    const key = `support.imageClosedByKorum.${payload.outcome}`;
    return {
      subject: t('support.imageClosedByKorum.subject', { code: payload.ticketCode }),
      preheader: t('support.imageClosedByKorum.preheader'),
      title: t('support.imageClosedByKorum.title'),
      paragraphs: [t(`${key}.body`)],
      facts: [{ label: t('support.received.code'), value: payload.ticketCode }],
      button: { label: t('support.followUp.cta'), url: supportPanel(context, payload.orgSlug) },
      footer: 'organization'
    };
  }
};

const imageRemovedPayload = z.object({ orgSlug, image: z.enum(IMAGE_KINDS), name: z.string().max(200).optional(), reason: z.enum(IMAGE_REMOVAL_REASONS) });
export const imageRemovedByKorum: TemplateDefinition<z.infer<typeof imageRemovedPayload>> = {
  schema: imageRemovedPayload,
  needs: 'organization',
  sender: 'platform',
  build(payload, context): EmailContent {
    const { t } = context;
    organizationOf(context, 'image.removedByKorum');
    const image = t(`image.removedByKorum.images.${payload.image}`);
    return {
      subject: t('image.removedByKorum.subject'),
      preheader: t('image.removedByKorum.preheader'),
      title: t('image.removedByKorum.title'),
      paragraphs: [t('image.removedByKorum.body'), t('image.removedByKorum.contest')],
      facts: [
        { label: t('image.removedByKorum.imageLabel'), value: payload.name ? `${image}: ${payload.name}` : image },
        { label: t('image.removedByKorum.reasonLabel'), value: t(`image.removedByKorum.reasons.${payload.reason}`) }
      ],
      button: { label: t('support.followUp.cta'), url: supportPanel(context, payload.orgSlug) },
      footer: 'organization'
    };
  }
};
