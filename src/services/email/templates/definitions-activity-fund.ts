import { z } from 'zod';
import type { EmailContent, TemplateContext, TemplateDefinition } from './email-content';
import { organizationOf } from './template-guards';

/**
 * Fondo de actividades de la entidad (Sprint 4.2f). Al comercio, sin datos de nadie: su aportación ha pasado a la entidad para sus actividades. A quienes
 * firman, **sin el nombre del comercio** (un email puede reenviarse): importes y fechas, y el botón a su panel, donde lo ven con su sesión.
 *
 * - `sponsor.toEntityFund`: al comercio, cuando su bolsa vence sin campaña.
 * - `activityFund.received`: a quienes firman, al entrar dinero en el Fondo, con la fecha límite para liquidarlo.
 * - `activityFund.reminder`: a quienes firman, cuando faltan `FUND_REMINDER_DAYS` días o menos para esa fecha.
 * - `activityFund.paid`: a quienes firman, cuando el dinero ya se ha enviado a la cuenta de la entidad (con el justificante en el panel).
 * - `sponsor.awaitingDecision`: a quienes firman, cuando un comercio cobrado espera su decisión con la campaña ya fuera de juego (su plazo corre).
 * - `sponsor.lateReceived`: al comercio cuyo pago llegó con la campaña ya cerrada: la entidad decidirá; qué pasa en cada caso.
 */

const cents = z.number().int().positive();
const fundUrl = (context: TemplateContext, slug: string) => context.url(`/panel/${slug}/fondo`);

// `forProfit` (Sprint 5.22b, decisión 245): el colegio con ánimo de lucro ya no coloca a sus comercios en campañas; no es que venciera un plazo.
// `direct` (decisión 244): su patrocinio sin campaña, que entra en el Fondo al admitirse.
const toEntityFundPayload = z.object({ sponsorId: z.number().int().positive(), amountCents: cents, donation: z.boolean().default(false), forProfit: z.boolean().default(false), direct: z.boolean().default(false) });
export const sponsorToEntityFund: TemplateDefinition<z.infer<typeof toEntityFundPayload>> = {
  schema: toEntityFundPayload,
  needs: 'organization',
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'sponsor.toEntityFund');
    const amount = context.formatMoney(payload.amountCents);
    return {
      subject: t('sponsor.toEntityFund.subject', { organization: organization.name }),
      preheader: t(payload.direct ? 'sponsor.toEntityFund.preheaderDirect' : payload.forProfit ? 'sponsor.toEntityFund.preheaderForProfit' : 'sponsor.toEntityFund.preheader'),
      title: t(payload.direct ? 'sponsor.toEntityFund.titleDirect' : 'sponsor.toEntityFund.title'),
      paragraphs: [t(payload.direct ? 'sponsor.toEntityFund.bodyDirect' : payload.forProfit ? 'sponsor.toEntityFund.bodyForProfit' : 'sponsor.toEntityFund.body', { organization: organization.name, amount }), t(payload.donation ? 'sponsor.toEntityFund.whyDonation' : 'sponsor.toEntityFund.why')],
      facts: [{ label: t('sponsor.renewalNotice.amount'), value: amount }],
      button: { label: t('sponsor.reassigned.cta'), url: context.url(`/${organization.slug}/comercios`) },
      footer: 'transactional'
    };
  }
};

// Desde el Sprint 5.16c, con el plazo de 14 días de la entidad y la versión de las condiciones que aceptó (los mensajes anteriores no los llevan).
const latePayload = z.object({ sponsorId: z.number().int().positive(), amountCents: cents, deadline: z.iso.datetime().optional(), termsVersion: z.string().regex(/^\d{4}-\d{2}-\d{2}(?:\.[1-9]\d{0,2})?$/).optional() });
export const sponsorLateReceived: TemplateDefinition<z.infer<typeof latePayload>> = {
  schema: latePayload,
  needs: 'organization',
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'sponsor.lateReceived');
    const amount = context.formatMoney(payload.amountCents);
    return {
      subject: t('sponsor.lateReceived.subject', { organization: organization.name }),
      preheader: t('sponsor.lateReceived.preheader'),
      title: t('sponsor.lateReceived.title'),
      paragraphs: [
        t('sponsor.lateReceived.body', { organization: organization.name, amount }),
        payload.deadline ? t('sponsor.lateReceived.nextDeadline', { organization: organization.name, deadline: context.formatDate(payload.deadline) }) : t('sponsor.lateReceived.next', { organization: organization.name })
      ],
      facts: [
        { label: t('sponsor.renewalNotice.amount'), value: amount },
        ...(payload.deadline ? [{ label: t('sponsor.received.deadline'), value: context.formatDate(payload.deadline) }] : []),
        ...(payload.termsVersion ? [{ label: t('sponsor.terms'), value: t('receipt.termsValue', { version: payload.termsVersion }) }] : [])
      ],
      button: { label: t('sponsor.reassigned.cta'), url: context.url(`/${organization.slug}/comercios`) },
      footer: 'transactional'
    };
  }
};

// `source`: el IVA de la entidad de un comercio en publicidad (Sprint 5.16a); sin él, la bolsa vencida de un comercio (Sprint 4.2f).
// `direct`: el patrocinio admitido de un colegio con ánimo de lucro, que entra en su Fondo al admitirse (Sprint 5.22b, decisión 244); `forProfit`, lo de una
// campaña de antes de ese colegio, que ya no se coloca en otras (decisión 245).
const receivedPayload = z.object({ amountCents: cents, deadline: z.iso.datetime(), source: z.literal('ENTITY_VAT').optional(), direct: z.boolean().optional(), forProfit: z.boolean().optional() });
export const activityFundReceived: TemplateDefinition<z.infer<typeof receivedPayload>> = {
  schema: receivedPayload,
  needs: 'organization',
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'activityFund.received');
    const amount = context.formatMoney(payload.amountCents);
    const deadline = context.formatDate(payload.deadline);
    return {
      subject: t('activityFund.received.subject', { organization: organization.name, amount }),
      preheader: t('activityFund.received.preheader'),
      title: t('activityFund.received.title'),
      paragraphs: [t(payload.source === 'ENTITY_VAT' ? 'activityFund.received.bodyEntityVat' : payload.direct ? 'activityFund.received.bodyDirect' : payload.forProfit ? 'activityFund.received.bodyForProfit' : 'activityFund.received.body', { amount, deadline }), t('activityFund.how')],
      facts: [
        { label: t('activityFund.amount'), value: amount },
        { label: t('activityFund.deadline'), value: deadline }
      ],
      button: { label: t('activityFund.cta'), url: fundUrl(context, organization.slug) },
      footer: 'organization'
    };
  }
};

export const activityFundReminder: TemplateDefinition<z.infer<typeof receivedPayload>> = {
  schema: receivedPayload,
  needs: 'organization',
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'activityFund.reminder');
    const amount = context.formatMoney(payload.amountCents);
    const deadline = context.formatDate(payload.deadline);
    return {
      subject: t('activityFund.reminder.subject', { organization: organization.name, deadline }),
      preheader: t('activityFund.reminder.preheader'),
      title: t('activityFund.reminder.title'),
      paragraphs: [t('activityFund.reminder.body', { amount, deadline }), t('activityFund.how')],
      facts: [
        { label: t('activityFund.amount'), value: amount },
        { label: t('activityFund.deadline'), value: deadline }
      ],
      button: { label: t('activityFund.cta'), url: fundUrl(context, organization.slug) },
      footnote: t('activityFund.reminder.footnote'),
      footer: 'organization'
    };
  }
};

const paidPayload = z.object({ payoutId: z.number().int().positive(), amountCents: cents });
export const activityFundPaid: TemplateDefinition<z.infer<typeof paidPayload>> = {
  schema: paidPayload,
  needs: 'organization',
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'activityFund.paid');
    const amount = context.formatMoney(payload.amountCents);
    return {
      subject: t('activityFund.paid.subject', { organization: organization.name, amount }),
      preheader: t('activityFund.paid.preheader'),
      title: t('activityFund.paid.title'),
      paragraphs: [t('activityFund.paid.body', { amount, reference: `FA-${payload.payoutId}` }), t('activityFund.paid.receipt')],
      facts: [
        { label: t('activityFund.amount'), value: amount },
        { label: t('activityFund.paid.reference'), value: `FA-${payload.payoutId}` }
      ],
      button: { label: t('activityFund.paid.cta'), url: fundUrl(context, organization.slug) },
      footer: 'organization'
    };
  }
};

// `late`: el pago llegó con la campaña ya cerrada. Desde el Sprint 5.16c, `deadline` es el final de los 14 días: si la entidad calla, queda admitido (decisión 78).
const awaitingPayload = z.object({ sponsorId: z.number().int().positive(), amountCents: cents, deadline: z.iso.datetime(), late: z.boolean().optional() });
export const sponsorAwaitingDecision: TemplateDefinition<z.infer<typeof awaitingPayload>> = {
  schema: awaitingPayload,
  needs: 'organization',
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'sponsor.awaitingDecision');
    const amount = context.formatMoney(payload.amountCents);
    const deadline = context.formatDate(payload.deadline);
    return {
      subject: t('sponsor.awaitingDecision.subject', { organization: organization.name }),
      preheader: t('sponsor.awaitingDecision.preheader'),
      title: t('sponsor.awaitingDecision.title'),
      paragraphs: [t(payload.late ? 'sponsor.awaitingDecision.bodyLate' : 'sponsor.awaitingDecision.body', { amount, deadline }), t('sponsor.awaitingDecision.what')],
      facts: [
        { label: t('activityFund.amount'), value: amount },
        { label: t('sponsor.awaitingDecision.deadline'), value: deadline }
      ],
      button: { label: t('sponsor.awaitingDecision.cta'), url: context.url(`/panel/${organization.slug}/aprobaciones#comercios`) },
      footer: 'organization'
    };
  }
};
