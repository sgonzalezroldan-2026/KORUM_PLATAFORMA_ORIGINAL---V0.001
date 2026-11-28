import { z } from 'zod';
import { sponsorDocumentPath } from '@/lib/seo/portal-routes';
import type { EmailContent, TemplateContext, TemplateDefinition } from './email-content';

/**
 * Comercios en dos modos (Sprint 5.16a, decisión 23). El enlace firmado de los documentos es secreto: se borra del mensaje al enviarlo.
 *
 * - `sponsor.donationThanks`: al comercio que dona, al cobrarse (no hay moderación): gracias, su dinero ya suma al proyecto y sus documentos (el certificado
 *   o el justificante, y la factura de la gestión). Si la campaña ya había cerrado, su donación va a otra campaña de la entidad o a su Fondo de actividades.
 * - `sponsor.amplified`: al comercio en publicidad que amplía su aportación del año: su categoría con la suma, hasta cuándo vale y sus documentos. Si se pagó
 *   desde otro email, también al del año, con un aviso para que lo reconozca.
 * - `sponsor.modeChanged`: a quienes firman, cuando una de ellas cambia el modo de los comercios (con la declaración de IVA, si pasa a publicidad).
 */

function organizationOf(context: TemplateContext, template: string): NonNullable<TemplateContext['organization']> {
  if (!context.organization) throw new Error(`La plantilla ${template} necesita una entidad.`);
  return context.organization;
}

const order = z.string().regex(/^KS[0-9A-F]{16}$/);
const sig = z.string().regex(/^[0-9a-f]{64}$/);
const cents = z.number().int().positive();

const documentUrl = (context: TemplateContext, slug: string, payload: { order: string; sig: string }) =>
  context.url(`${sponsorDocumentPath(slug, 'justificante')}?${new URLSearchParams({ pedido: payload.order, sig: payload.sig }).toString()}`);

const donationPayload = z.object({ sponsorId: z.number().int().positive(), amountCents: cents, matching: z.boolean(), late: z.boolean(), order, sig });
export const sponsorDonationThanks: TemplateDefinition<z.infer<typeof donationPayload>> = {
  schema: donationPayload,
  secretFields: ['sig'],
  needs: 'organization',
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'sponsor.donationThanks');
    const amount = context.formatMoney(payload.amountCents);
    return {
      subject: t('sponsor.donationThanks.subject', { organization: organization.name }),
      preheader: t('sponsor.donationThanks.preheader'),
      title: t('sponsor.donationThanks.title', { organization: organization.name }),
      paragraphs: [
        t(payload.late ? 'sponsor.donationThanks.bodyLate' : 'sponsor.donationThanks.body', { organization: organization.name, amount }),
        ...(payload.matching ? [t('sponsor.donationThanks.matching')] : []),
        t('sponsor.donationThanks.documents')
      ],
      facts: [{ label: t('sponsor.donationThanks.amount'), value: amount }],
      button: { label: t('sponsor.donationThanks.cta'), url: documentUrl(context, organization.slug, payload) },
      footer: 'transactional'
    };
  }
};

// `otherEmail`: copia al email del año, porque la ampliación se pagó desde otro (el NIF es el suyo).
const amplifiedPayload = z.object({ sponsorId: z.number().int().positive(), amountCents: cents, level: z.enum(['ORO', 'PLATA', 'BRONCE']), expiresAt: z.iso.datetime(), otherEmail: z.boolean().default(false), order, sig });
export const sponsorAmplified: TemplateDefinition<z.infer<typeof amplifiedPayload>> = {
  schema: amplifiedPayload,
  secretFields: ['sig'],
  needs: 'organization',
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'sponsor.amplified');
    const amount = context.formatMoney(payload.amountCents);
    const level = t(`sponsor.level.${payload.level}`);
    const date = context.formatDate(payload.expiresAt);
    return {
      subject: t('sponsor.amplified.subject', { organization: organization.name }),
      preheader: t('sponsor.amplified.preheader'),
      title: t('sponsor.amplified.title'),
      paragraphs: [
        t('sponsor.amplified.body', { organization: organization.name, amount, level, date }),
        ...(payload.otherEmail ? [t('sponsor.amplified.otherEmail', { organization: organization.name })] : []),
        t('sponsor.amplified.documents')
      ],
      facts: [
        { label: t('sponsor.amplified.amount'), value: amount },
        { label: t('sponsor.welcome.levelLabel'), value: level },
        { label: t('sponsor.welcome.until'), value: date }
      ],
      button: { label: t('sponsor.welcome.cta'), url: documentUrl(context, organization.slug, payload) },
      footer: 'transactional'
    };
  }
};

const modePayload = z.object({ mode: z.enum(['DONATION', 'ADVERTISING']), changedAt: z.iso.datetime() });
export const sponsorModeChanged: TemplateDefinition<z.infer<typeof modePayload>> = {
  schema: modePayload,
  needs: 'organization',
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'sponsor.modeChanged');
    const key = payload.mode === 'ADVERTISING' ? 'advertising' : 'donation';
    const date = context.formatDate(payload.changedAt);
    return {
      subject: t(`sponsor.modeChanged.${key}.subject`, { organization: organization.name }),
      preheader: t('sponsor.modeChanged.preheader'),
      title: t(`sponsor.modeChanged.${key}.title`),
      paragraphs: [t(`sponsor.modeChanged.${key}.body`, { organization: organization.name, date }), t('sponsor.modeChanged.notYou')],
      facts: [{ label: t('sponsor.modeChanged.when'), value: date }],
      button: { label: t('sponsor.modeChanged.cta'), url: context.url(`/panel/${organization.slug}/ajustes`) },
      footer: 'organization'
    };
  }
};
