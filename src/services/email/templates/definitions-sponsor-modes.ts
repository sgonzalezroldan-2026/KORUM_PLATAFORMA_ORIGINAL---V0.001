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
 * - `sponsor.donationReceived` (Sprint 5.16b, decisión 116): a quienes firman, cada vez que un comercio dona (no hay moderación que les avise), con su nombre, el
 *   importe, la campaña y su contacto para agradecérselo (decisión 52). El contacto se borra del mensaje al enviarlo.
 *
 * Desde el Sprint 5.16b los emails al comercio llevan la versión de las condiciones que aceptó con su casilla y el resumen de lo que aplica (primeras capas §3).
 */

function organizationOf(context: TemplateContext, template: string): NonNullable<TemplateContext['organization']> {
  if (!context.organization) throw new Error(`La plantilla ${template} necesita una entidad.`);
  return context.organization;
}

const order = z.string().regex(/^KS[0-9A-F]{16}$/);
const sig = z.string().regex(/^[0-9a-f]{64}$/);
const cents = z.number().int().positive();
const termsVersion = z.string().regex(/^\d{4}-\d{2}-\d{2}(?:\.[1-9]\d{0,2})?$/).optional();

const documentUrl = (context: TemplateContext, slug: string, payload: { order: string; sig: string }) =>
  context.url(`${sponsorDocumentPath(slug, 'justificante')}?${new URLSearchParams({ pedido: payload.order, sig: payload.sig }).toString()}`);

// `expiresAt`: hasta cuándo puede salir el enlace firmado (su año de agradecimiento); sin él la bandeja lo daría por caducado a la hora.
// `pool`: su donación es una bolsa Matching 2x (suma al duplicar, no al momento), esté ya activa (`matching`) o esperando a que la campaña quede libre.
const donationPayload = z.object({ sponsorId: z.number().int().positive(), amountCents: cents, matching: z.boolean(), pool: z.boolean().default(false), late: z.boolean(), order, sig, termsVersion, expiresAt: z.iso.datetime().optional() });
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
      // Neutro: vale para la donación que suma ya, la de la bolsa Matching 2x y la que llega con la campaña cerrada (auditoría financiera del 5.16b, F1).
      preheader: t('sponsor.donationThanks.preheader', { organization: organization.name }),
      title: t('sponsor.donationThanks.title', { organization: organization.name }),
      paragraphs: [
        t(payload.late ? 'sponsor.donationThanks.bodyLate' : payload.pool ? 'sponsor.donationThanks.bodyPool' : 'sponsor.donationThanks.body', { organization: organization.name, amount }),
        ...(payload.matching ? [t('sponsor.donationThanks.matching')] : []),
        t('sponsor.donationThanks.summary', { organization: organization.name }),
        t('sponsor.donationThanks.documents')
      ],
      facts: [{ label: t('sponsor.donationThanks.amount'), value: amount }, ...(payload.termsVersion ? [{ label: t('sponsor.terms'), value: t('receipt.termsValue', { version: payload.termsVersion }) }] : [])],
      button: { label: t('sponsor.donationThanks.cta'), url: documentUrl(context, organization.slug, payload) },
      footer: 'transactional'
    };
  }
};

// `otherEmail`: copia al email del año, porque la ampliación se pagó desde otro (el NIF es el suyo).
const amplifiedPayload = z.object({ sponsorId: z.number().int().positive(), amountCents: cents, level: z.enum(['ORO', 'PLATA', 'BRONCE']), expiresAt: z.iso.datetime(), otherEmail: z.boolean().default(false), order, sig, termsVersion });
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
        t('sponsor.amplified.summary'),
        t('sponsor.amplified.documents')
      ],
      facts: [
        { label: t('sponsor.amplified.amount'), value: amount },
        { label: t('sponsor.welcome.levelLabel'), value: level },
        { label: t('sponsor.welcome.until'), value: date },
        ...(payload.termsVersion ? [{ label: t('sponsor.terms'), value: t('receipt.termsValue', { version: payload.termsVersion }) }] : [])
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
      button: { label: t('sponsor.modeChanged.cta'), url: context.url(`/panel/${organization.slug}/ajustes#comercios`) },
      footer: 'organization'
    };
  }
};

const contactText = (max: number) => z.string().max(max);
const donationReceivedPayload = z.object({
  sponsorId: z.number().int().positive(),
  initiativeId: z.number().int().positive(),
  amountCents: cents,
  /** El pago llegó con la campaña ya cerrada: su dinero va a otra campaña o, si no hay ninguna a tiempo, al Fondo de actividades. */
  late: z.boolean(),
  /** Es una bolsa Matching 2x (activa o esperando): suma cuando duplica donaciones, no al momento. */
  matching: z.boolean().default(false),
  /** Hasta cuándo puede salir (lleva datos de contacto, que se borran al enviarlo). */
  expiresAt: z.iso.datetime().optional(),
  business: contactText(120).min(1),
  contactPerson: contactText(120),
  email: contactText(254),
  phone: contactText(30)
});
export const sponsorDonationReceived: TemplateDefinition<z.infer<typeof donationReceivedPayload>> = {
  schema: donationReceivedPayload,
  // El contacto de un tercero no se queda en la bandeja de salida: se borra al enviarlo.
  // La dirección y la web no van en el email: son texto de un tercero que un cliente de correo convertiría en enlace; están en la bandeja del panel (auditoría
  // de seguridad del 5.16b, R4).
  secretFields: ['business', 'contactPerson', 'email', 'phone'],
  needs: 'initiative',
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'sponsor.donationReceived');
    const initiative = context.initiative;
    const amount = context.formatMoney(payload.amountCents);
    const facts = [
      { label: t('sponsor.donationReceived.amount'), value: amount },
      { label: t('sponsor.donationReceived.contactPerson'), value: payload.contactPerson },
      { label: t('sponsor.donationReceived.email'), value: payload.email },
      { label: t('sponsor.donationReceived.phone'), value: payload.phone }
    ];
    return {
      // El nombre lo escribe el comercio: en el cuerpo, nunca en el asunto (auditoría de seguridad del 5.16b, H1).
      subject: t('sponsor.donationReceived.subject', { organization: organization.name }),
      preheader: t('sponsor.donationReceived.preheader'),
      title: t('sponsor.donationReceived.title'),
      paragraphs: [
        payload.late || !initiative
          ? t('sponsor.donationReceived.bodyLate', { business: payload.business, amount })
          : t(payload.matching ? 'sponsor.donationReceived.bodyMatching' : 'sponsor.donationReceived.body', { business: payload.business, amount, initiative: initiative.title }),
        t('sponsor.donationReceived.thank')
      ],
      facts,
      button: { label: t('sponsor.donationReceived.cta'), url: context.url(`/panel/${organization.slug}/aprobaciones#comercios`) },
      footer: 'organization'
    };
  }
};
