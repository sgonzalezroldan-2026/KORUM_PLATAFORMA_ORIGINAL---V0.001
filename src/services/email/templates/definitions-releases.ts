import { z } from 'zod';
import type { EmailContent, TemplateContext, TemplateDefinition } from './email-content';

/**
 * Avisos al **email general de la entidad** (Sprint 5.19, decisión 37; condiciones para entidades §4.2 y §4.3). Salen de KORUM (`sender: platform`) y no van a una
 * persona, sino al buzón de la entidad: sin botón de entrar (quien lo lee puede no tener cuenta) y sin datos de quien aportó.
 *
 * - `payout.released`: con firma única, una sola persona ha aprobado la liquidación de una campaña. Dice el importe, la campaña y quién firmó.
 * - `activityFund.released`: lo mismo con una liquidación del Fondo de actividades.
 * - `org.generalEmailChanged`: a la dirección **anterior**, cuando la entidad cambia o quita su email general: deja de recibir estos avisos. Sin la dirección nueva.
 * - `payout.autoDelivered` y `activityFund.autoDelivered` (Sprint 5.19a2, decisión 148): la plataforma ha entregado sola, sin firmas, el dinero de una campaña
 *   o del Fondo, llegado su día de entrega automática (cinco días antes de que venza el plazo de PAYCOMET; una bloqueada sale después). A quienes firman, con el botón a su panel, y al email general (`general`), sin botón.
 */

function organizationOf(context: TemplateContext, template: string): NonNullable<TemplateContext['organization']> {
  if (!context.organization) throw new Error(`La plantilla ${template} necesita una entidad.`);
  return context.organization;
}

const released = { payoutId: z.number().int().positive(), amountCents: z.number().int().positive(), signedBy: z.string().trim().min(1).max(200).optional() };

/** Lo común de los dos avisos de liberación: solo cambian el asunto, la primera frase y la referencia. */
function releaseContent(context: TemplateContext, payload: { amountCents: number; signedBy?: string | undefined }, own: { subject: string; body: string; reference: string }): EmailContent {
  const { t } = context;
  return {
    subject: own.subject,
    preheader: t('payout.released.preheader'),
    title: t('payout.released.title'),
    paragraphs: [own.body, t('payout.released.why'), t('payout.released.unexpected')],
    facts: [
      { label: t('payout.executed.reference'), value: own.reference },
      { label: t('payout.executed.amount'), value: context.formatMoney(payload.amountCents) },
      { label: t('payout.executed.destination'), value: t('payout.executed.destinations.ORGANIZATION') },
      ...(payload.signedBy ? [{ label: t('payout.released.signedBy'), value: payload.signedBy }] : [])
    ],
    footer: 'organization'
  };
}

const releasedPayload = z.object({ ...released, initiativeId: z.number().int().positive() });
export const payoutReleased: TemplateDefinition<z.infer<typeof releasedPayload>> = {
  schema: releasedPayload,
  needs: 'initiative',
  sender: 'platform',
  build(payload, context): EmailContent {
    if (!context.initiative) throw new Error('La plantilla payout.released necesita una iniciativa.');
    const values = { amount: context.formatMoney(payload.amountCents), initiative: context.initiative.title, organization: organizationOf(context, 'payout.released').name };
    return releaseContent(context, payload, { subject: context.t('payout.released.subject', values), body: context.t('payout.released.body', values), reference: `LQ-${payload.payoutId}` });
  }
};

const fundReleasedPayload = z.object(released);
export const activityFundReleased: TemplateDefinition<z.infer<typeof fundReleasedPayload>> = {
  schema: fundReleasedPayload,
  needs: 'organization',
  sender: 'platform',
  build(payload, context): EmailContent {
    const values = { amount: context.formatMoney(payload.amountCents), organization: organizationOf(context, 'activityFund.released').name };
    return releaseContent(context, payload, { subject: context.t('activityFund.released.subject', values), body: context.t('activityFund.released.body', values), reference: `FA-${payload.payoutId}` });
  }
};

/** Lo común de los dos avisos de entrega automática: qué ha pasado, por qué, y que no hay nada que firmar ni que justificar después. */
function autoDeliveryContent(context: TemplateContext, payload: { amountCents: number; general?: boolean | undefined }, own: { subject: string; body: string; reference: string; next: string; button: NonNullable<EmailContent['button']> }): EmailContent {
  const { t } = context;
  return {
    subject: own.subject,
    preheader: t('payout.autoDelivered.preheader'),
    title: t('payout.autoDelivered.title'),
    paragraphs: [own.body, t('payout.autoDelivered.why'), t('payout.autoDelivered.nothingElse'), payload.general ? t('payout.autoDelivered.generalWhy') : own.next],
    facts: [
      { label: t('payout.executed.reference'), value: own.reference },
      { label: t('payout.executed.amount'), value: context.formatMoney(payload.amountCents) },
      { label: t('payout.executed.destination'), value: t('payout.executed.destinations.ORGANIZATION') }
    ],
    ...(payload.general ? {} : { button: own.button }),
    footer: 'organization'
  };
}

const autoDelivered = { payoutId: z.number().int().positive(), amountCents: z.number().int().positive(), general: z.boolean().optional() };

const autoDeliveredPayload = z.object({ ...autoDelivered, initiativeId: z.number().int().positive() });
export const payoutAutoDelivered: TemplateDefinition<z.infer<typeof autoDeliveredPayload>> = {
  schema: autoDeliveredPayload,
  needs: 'initiative',
  sender: 'platform',
  build(payload, context): EmailContent {
    if (!context.initiative) throw new Error('La plantilla payout.autoDelivered necesita una iniciativa.');
    const organization = organizationOf(context, 'payout.autoDelivered');
    const values = { amount: context.formatMoney(payload.amountCents), initiative: context.initiative.title, organization: organization.name };
    return autoDeliveryContent(context, payload, {
      subject: context.t('payout.autoDelivered.subject', values),
      body: context.t('payout.autoDelivered.body', values),
      reference: `LQ-${payload.payoutId}`,
      next: context.t('payout.executed.next'),
      button: { label: context.t('payout.executed.cta'), url: context.url(`/panel/${organization.slug}/logros`) }
    });
  }
};

const fundAutoDeliveredPayload = z.object(autoDelivered);
export const activityFundAutoDelivered: TemplateDefinition<z.infer<typeof fundAutoDeliveredPayload>> = {
  schema: fundAutoDeliveredPayload,
  needs: 'organization',
  sender: 'platform',
  build(payload, context): EmailContent {
    const organization = organizationOf(context, 'activityFund.autoDelivered');
    const values = { amount: context.formatMoney(payload.amountCents), organization: organization.name };
    return autoDeliveryContent(context, payload, {
      subject: context.t('activityFund.autoDelivered.subject', values),
      body: context.t('activityFund.autoDelivered.body', values),
      reference: `FA-${payload.payoutId}`,
      next: context.t('activityFund.autoDelivered.receipt'),
      button: { label: context.t('activityFund.paid.cta'), url: context.url(`/panel/${organization.slug}/fondo`) }
    });
  }
};

const generalEmailChangedPayload = z.object({ removed: z.boolean(), occurredAt: z.string().datetime() });
export const orgGeneralEmailChanged: TemplateDefinition<z.infer<typeof generalEmailChangedPayload>> = {
  schema: generalEmailChangedPayload,
  needs: 'organization',
  sender: 'platform',
  build(payload, context): EmailContent {
    const { t } = context;
    const values = { organization: organizationOf(context, 'org.generalEmailChanged').name };
    return {
      subject: t('org.generalEmailChanged.subject', values),
      preheader: t('org.generalEmailChanged.preheader'),
      title: t('org.generalEmailChanged.title'),
      paragraphs: [t(payload.removed ? 'org.generalEmailChanged.bodyRemoved' : 'org.generalEmailChanged.bodyChanged', values), t('org.generalEmailChanged.effect'), t('org.generalEmailChanged.unexpected')],
      facts: [{ label: t('org.standing.facts.when'), value: context.formatDateTime(payload.occurredAt) }],
      footer: 'organization'
    };
  }
};
