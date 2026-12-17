import { z } from 'zod';
import type { EmailContent, TemplateDefinition } from './email-content';
import { dayOf, isoDay, organizationOf } from './template-guards';

/**
 * Exención por recomendación (Sprint 5.25e, decisión 84), a quienes firman en la entidad que recomendó:
 *
 * - `referral.exemptionGranted`: la entidad que recomendaron ha publicado su primera iniciativa y ya tienen un importe sin comisión para una campaña con presupuesto,
 *   con hasta qué día vale. Lo escribe KORUM: es su comisión.
 * - `referral.exemptionChanged` / `referral.exemptionCancelled`: KORUM cambia su importe o la anula mientras estaba sin usar, con su explicación.
 *
 * Nunca es dinero: es comisión que KORUM deja de cobrar. Sin datos de personas: solo el nombre de la entidad recomendada, que es pública.
 */

const grantedPayload = z.object({ referredName: z.string().min(1).max(200), cents: z.number().int().positive(), lastDay: isoDay });

export const referralExemptionGranted: TemplateDefinition<z.infer<typeof grantedPayload>> = {
  schema: grantedPayload,
  needs: 'organization',
  sender: 'platform',
  build(input, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'referral.exemptionGranted');
    const values = { referred: input.referredName, amount: context.formatMoney(input.cents), date: context.formatDate(dayOf(input.lastDay)) };
    return {
      subject: t('referral.exemptionGranted.subject', values),
      preheader: t('referral.exemptionGranted.preheader', values),
      title: t('referral.exemptionGranted.title'),
      paragraphs: [t('referral.exemptionGranted.body', { ...values, organization: organization.name }), t('referral.notMoney'), t('exemption.publishInTime'), t('exemption.capNote')],
      facts: [
        { label: t('referral.facts.referred'), value: input.referredName },
        { label: t('exemption.kinds.REFERRAL'), value: t('exemption.partValue', { amount: values.amount, date: values.date }) }
      ],
      button: { label: t('exemption.cta'), url: context.url(`/panel/${organization.slug}/estudio`) },
      footer: 'organization'
    };
  }
};

const decisionPayload = z.object({
  referredName: z.string().min(1).max(200),
  beforeCents: z.number().int().positive(),
  cents: z.number().int().nonnegative(),
  lastDay: isoDay,
  explanation: z.string().min(1).max(4000)
});

export const referralExemptionChanged: TemplateDefinition<z.infer<typeof decisionPayload>> = {
  schema: decisionPayload,
  needs: 'organization',
  sender: 'platform',
  build(input, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'referral.exemptionChanged');
    const values = { referred: input.referredName, before: context.formatMoney(input.beforeCents), amount: context.formatMoney(input.cents), date: context.formatDate(dayOf(input.lastDay)) };
    return {
      subject: t('referral.exemptionChanged.subject'),
      preheader: t('referral.exemptionChanged.preheader', values),
      title: t('referral.exemptionChanged.title'),
      paragraphs: [t('referral.exemptionChanged.body', values), t('referral.explanation', { explanation: input.explanation }), t('referral.notMoney')],
      facts: [
        { label: t('referral.facts.referred'), value: input.referredName },
        { label: t('referral.facts.before'), value: values.before },
        { label: t('exemption.kinds.REFERRAL'), value: t('exemption.partValue', { amount: values.amount, date: values.date }) }
      ],
      button: { label: t('exemption.cta'), url: context.url(`/panel/${organization.slug}/estudio`) },
      footer: 'organization'
    };
  }
};

export const referralExemptionCancelled: TemplateDefinition<z.infer<typeof decisionPayload>> = {
  schema: decisionPayload,
  needs: 'organization',
  sender: 'platform',
  build(input, context): EmailContent {
    const { t } = context;
    organizationOf(context, 'referral.exemptionCancelled');
    const values = { referred: input.referredName, before: context.formatMoney(input.beforeCents) };
    return {
      subject: t('referral.exemptionCancelled.subject'),
      preheader: t('referral.exemptionCancelled.preheader', values),
      title: t('referral.exemptionCancelled.title'),
      paragraphs: [t('referral.exemptionCancelled.body', values), t('referral.explanation', { explanation: input.explanation })],
      facts: [
        { label: t('referral.facts.referred'), value: input.referredName },
        { label: t('referral.facts.before'), value: values.before }
      ],
      footer: 'organization'
    };
  }
};
