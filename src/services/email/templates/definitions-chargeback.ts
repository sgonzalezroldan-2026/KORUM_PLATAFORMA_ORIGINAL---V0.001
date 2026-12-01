import { z } from 'zod';
import { CHARGEBACK_CLAIM_REASONS, CHARGEBACK_EXPLANATION_MAX, CHARGEBACK_OUTCOMES, chargebackReference, explanationLength } from '@/core/finance/chargeback-review-rules';
import type { EmailContent, TemplateContext, TemplateDefinition } from './email-content';

/**
 * Contracargo de algo ya liquidado (Sprint 5.19b, decisión 53; condiciones para entidades §7.4). Los dos van a quienes firman, salen de KORUM (`sender: platform`)
 * y llevan la referencia del caso. **Nunca** dicen quién pagó: solo la campaña, la fecha del pago y el importe que llegó a la entidad.
 *
 * - `chargeback.caseOpened`: una persona ha disputado un pago con su banco; no se os descuenta nada; KORUM lo discute con el banco y os pide la información que
 *   ayude, que se envía desde el buzón prioritario del panel citando la referencia.
 * - `chargeback.caseResolved`: la conclusión, con su motivo y la explicación de KORUM: ganado ante el banco, lo asume KORUM o se os reclama ese importe (que se
 *   cobra como dicen las condiciones, §7.6). Se puede pedir que se revise de nuevo.
 */

function organizationOf(context: TemplateContext, template: string): NonNullable<TemplateContext['organization']> {
  if (!context.organization) throw new Error(`La plantilla ${template} necesita una entidad.`);
  return context.organization;
}

function initiativeOf(context: TemplateContext, template: string): NonNullable<TemplateContext['initiative']> {
  if (!context.initiative) throw new Error(`La plantilla ${template} necesita una iniciativa.`);
  return context.initiative;
}

const supportUrl = (context: TemplateContext, slug: string) => context.url(`/panel/${slug}/soporte#support-korum`);

// `sent`: ese dinero ya se envió a la entidad (o, `false`, su liquidación aún se está enviando). Los mensajes anteriores a ese campo se leen como enviados.
const openedPayload = z.object({ caseId: z.number().int().positive(), initiativeId: z.number().int().positive(), amountCents: z.number().int().positive(), chargedAt: z.string().datetime(), sent: z.boolean().optional() });

export const chargebackCaseOpened: TemplateDefinition<z.infer<typeof openedPayload>> = {
  schema: openedPayload,
  needs: 'initiative',
  sender: 'platform',
  build(payload, context): EmailContent {
    const { t } = context;
    const initiative = initiativeOf(context, 'chargeback.caseOpened');
    const organization = organizationOf(context, 'chargeback.caseOpened');
    const reference = chargebackReference(payload.caseId);
    const values = { initiative: initiative.title, amount: context.formatMoney(payload.amountCents), date: context.formatDate(payload.chargedAt), reference };
    return {
      subject: t('chargeback.caseOpened.subject', values),
      preheader: t('chargeback.caseOpened.preheader'),
      title: t('chargeback.caseOpened.title'),
      paragraphs: [t(payload.sent === false ? 'chargeback.caseOpened.bodyPending' : 'chargeback.caseOpened.body', values), t('chargeback.caseOpened.nothingDeducted'), t('chargeback.caseOpened.help', values), t('chargeback.caseOpened.next')],
      facts: [
        { label: t('chargeback.facts.reference'), value: reference },
        { label: t('chargeback.facts.campaign'), value: initiative.title },
        { label: t('chargeback.facts.paidOn'), value: values.date },
        { label: t(payload.sent === false ? 'chargeback.facts.amountPending' : 'chargeback.facts.amount'), value: values.amount }
      ],
      button: { label: t('chargeback.cta'), url: supportUrl(context, organization.slug) },
      footer: 'organization'
    };
  }
};

const resolvedPayload = z.object({
  caseId: z.number().int().positive(),
  initiativeId: z.number().int().positive(),
  outcome: z.enum(CHARGEBACK_OUTCOMES),
  amountCents: z.number().int().positive(),
  reason: z.enum(CHARGEBACK_CLAIM_REASONS).optional(),
  // Contada en caracteres, como la decisión y la base de datos (un emoji es uno).
  explanation: z.string().min(1).refine((value) => explanationLength(value) <= CHARGEBACK_EXPLANATION_MAX)
});

export const chargebackCaseResolved: TemplateDefinition<z.infer<typeof resolvedPayload>> = {
  schema: resolvedPayload,
  needs: 'initiative',
  sender: 'platform',
  build(payload, context): EmailContent {
    const { t } = context;
    const initiative = initiativeOf(context, 'chargeback.caseResolved');
    const organization = organizationOf(context, 'chargeback.caseResolved');
    const reference = chargebackReference(payload.caseId);
    const values = { initiative: initiative.title, amount: context.formatMoney(payload.amountCents), reference };
    const claimed = payload.outcome === 'CLAIMED_FROM_ENTITY';
    return {
      subject: t(`chargeback.caseResolved.${payload.outcome}.subject`, values),
      preheader: t(`chargeback.caseResolved.${payload.outcome}.preheader`),
      title: t(`chargeback.caseResolved.${payload.outcome}.title`),
      paragraphs: [
        t(`chargeback.caseResolved.${payload.outcome}.body`, values),
        t('chargeback.caseResolved.explanation', { explanation: payload.explanation }),
        ...(claimed ? [t('chargeback.caseResolved.CLAIMED_FROM_ENTITY.next')] : []),
        // Condiciones para entidades §7.4: la documentación en que se apoya la conclusión, a quien la pida.
        t('chargeback.caseResolved.documentation', { reference }),
        t('chargeback.caseResolved.review', { reference })
      ],
      facts: [
        { label: t('chargeback.facts.reference'), value: reference },
        { label: t('chargeback.facts.campaign'), value: initiative.title },
        { label: t('chargeback.facts.outcome'), value: t(`chargeback.outcomes.${payload.outcome}`) },
        ...(claimed && payload.reason ? [{ label: t('chargeback.facts.reason'), value: t(`chargeback.reasons.${payload.reason}`) }] : []),
        ...(claimed ? [{ label: t('chargeback.facts.claimed'), value: values.amount }] : [])
      ],
      button: { label: t('chargeback.cta'), url: supportUrl(context, organization.slug) },
      footer: 'organization'
    };
  }
};
