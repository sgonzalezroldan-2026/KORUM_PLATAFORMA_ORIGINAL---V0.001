import { z } from 'zod';
import { CHARGEBACK_EXPLANATION_MAX, explanationLength } from '@/core/finance/chargeback-review-rules';
import { debtReference } from '@/core/finance/entity-debt-rules';
import type { EmailContent, TemplateContext, TemplateDefinition } from './email-content';

/**
 * Deudas de la entidad con KORUM (Sprint 5.20c, decisiones 190 a 194; condiciones para entidades §7.6). Salen de KORUM (`sender: platform`), van a quienes firman
 * (con el botón a Liquidaciones) y al email general de la entidad (`general`, sin botón: lo puede leer alguien sin cuenta). Nunca llevan datos de quien pagó.
 *
 * - `debt.created`: nace una deuda (el cargo por las devoluciones que la venta no cubrió, o lo reclamado tras un contracargo), con su plazo.
 * - `debt.reminder`: a los 15 días del aviso, y 7 días y 1 día antes del plazo.
 * - `debt.overdue`: ha vencido: no se publica nada nuevo y cada liquidación descuenta más.
 * - `debt.fullCollection`: desde hoy, cada liquidación la cobra entera.
 * - `debt.collected`: una liquidación aprobada ha descontado algo de las deudas.
 * - `debt.adjusted`: el Super-Admin la ha rebajado, ha dejado de reclamar una parte, ha ampliado el plazo o ha levantado el bloqueo.
 *
 * Solo dicen lo que existe hoy: la deuda se descuenta de las liquidaciones, y para otra forma de pago o un desacuerdo se escribe a KORUM desde el buzón prioritario
 * del panel. El pago desde el panel llega en el Sprint 5.20c2. Si la entidad debe otra deuda más antigua (`older`), no prometen cuánto se descuenta, porque lo
 * decide esa (decisión 191); si el Super-Admin levantó el bloqueo de esta (`blockLifted`), no dicen que no se pueda publicar.
 */

const ORIGINS = ['REFUND_CHARGE', 'CHARGEBACK_CLAIM'] as const;

function organizationOf(context: TemplateContext, template: string): NonNullable<TemplateContext['organization']> {
  if (!context.organization) throw new Error(`La plantilla ${template} necesita una entidad.`);
  return context.organization;
}

function initiativeOf(context: TemplateContext, template: string): NonNullable<TemplateContext['initiative']> {
  if (!context.initiative) throw new Error(`La plantilla ${template} necesita una iniciativa.`);
  return context.initiative;
}

const payoutsUrl = (context: TemplateContext, slug: string) => context.url(`/panel/${slug}/liquidaciones#deudas`);

const debtPayload = z.object({
  debtId: z.number().int().positive(),
  initiativeId: z.number().int().positive(),
  origin: z.enum(ORIGINS),
  amountCents: z.number().int().positive(),
  dueAt: z.string().datetime(),
  daysLeft: z.number().int().min(0).optional(),
  older: z.boolean().optional(),
  blockLifted: z.boolean().optional(),
  general: z.boolean().optional()
});
type DebtPayload = z.infer<typeof debtPayload>;

type Stage = 'created' | 'reminder' | 'overdue' | 'fullCollection';

/** Lo común de los avisos de una deuda: de dónde sale, cuánto queda, hasta cuándo y qué pasa; solo cambian el asunto, la entrada y lo que toca ahora. */
function debtContent(stage: Stage, payload: DebtPayload, context: TemplateContext): EmailContent {
  const { t } = context;
  const template = `debt.${stage}`;
  const initiative = initiativeOf(context, template);
  const organization = organizationOf(context, template);
  const reference = debtReference(payload.debtId);
  const values = { initiative: initiative.title, amount: context.formatMoney(payload.amountCents), date: context.formatDate(payload.dueAt), reference, days: payload.daysLeft ?? 0 };
  // En plazo: qué pasa si vence. Vencida o entera: cuánto se descuenta y si se puede publicar (dos frases, cada una con su caso).
  const what =
    stage === 'created' || stage === 'reminder'
      ? [t(payload.older ? `debt.${stage}.whatOlder` : `debt.${stage}.what`, values)]
      : [t(payload.older ? `debt.${stage}.rateOlder` : `debt.${stage}.rate`, values), t(payload.blockLifted ? `debt.${stage}.blockLifted` : `debt.${stage}.block`, values)];
  return {
    subject: t(`debt.${stage}.subject`, values),
    preheader: t(stage === 'overdue' && payload.blockLifted ? 'debt.overdue.preheaderLifted' : `debt.${stage}.preheader`, values),
    title: t(`debt.${stage}.title`),
    paragraphs: [
      t(`debt.${stage}.body`, values),
      ...(stage === 'created' ? [t(`debt.origins.${payload.origin}`, values)] : []),
      ...what,
      t('debt.disagree', { reference }),
      ...(payload.general ? [t('debt.generalWhy')] : [])
    ],
    facts: [
      { label: t('debt.facts.reference'), value: reference },
      { label: t('debt.facts.campaign'), value: initiative.title },
      { label: t('debt.facts.origin'), value: t(`debt.originLabels.${payload.origin}`) },
      { label: t('debt.facts.outstanding'), value: values.amount },
      { label: t('debt.facts.dueAt'), value: values.date }
    ],
    ...(payload.general ? {} : { button: { label: t('debt.cta'), url: payoutsUrl(context, organization.slug) } }),
    footer: 'organization'
  };
}

function debtTemplate(stage: Stage): TemplateDefinition<DebtPayload> {
  return { schema: debtPayload, needs: 'initiative', sender: 'platform', build: (payload, context) => debtContent(stage, payload, context) };
}

export const debtCreated = debtTemplate('created');
export const debtReminder = debtTemplate('reminder');
export const debtOverdue = debtTemplate('overdue');
export const debtFullCollection = debtTemplate('fullCollection');

const collectedPayload = z.object({
  initiativeId: z.number().int().positive(),
  payoutId: z.number().int().positive(),
  collectedCents: z.number().int().positive(),
  netPaidCents: z.number().int().min(0),
  outstandingCents: z.number().int().min(0),
  general: z.boolean().optional()
});

export const debtCollected: TemplateDefinition<z.infer<typeof collectedPayload>> = {
  schema: collectedPayload,
  needs: 'initiative',
  sender: 'platform',
  build(payload, context): EmailContent {
    const { t } = context;
    const initiative = initiativeOf(context, 'debt.collected');
    const organization = organizationOf(context, 'debt.collected');
    const values = { initiative: initiative.title, collected: context.formatMoney(payload.collectedCents), net: context.formatMoney(payload.netPaidCents), outstanding: context.formatMoney(payload.outstandingCents) };
    return {
      subject: t('debt.collected.subject', values),
      preheader: t('debt.collected.preheader', values),
      title: t('debt.collected.title'),
      paragraphs: [
        t(payload.netPaidCents > 0 ? 'debt.collected.body' : 'debt.collected.bodyAll', values),
        t(payload.outstandingCents > 0 ? 'debt.collected.remaining' : 'debt.collected.settled', values),
        ...(payload.general ? [t('debt.generalWhy')] : [])
      ],
      facts: [
        { label: t('debt.facts.payout'), value: `LQ-${payload.payoutId}` },
        { label: t('debt.facts.campaign'), value: initiative.title },
        { label: t('debt.facts.collected'), value: values.collected },
        { label: t('debt.facts.received'), value: values.net },
        { label: t('debt.facts.outstandingAll'), value: values.outstanding }
      ],
      ...(payload.general ? {} : { button: { label: t('debt.cta'), url: payoutsUrl(context, organization.slug) } }),
      footer: 'organization'
    };
  }
};

const adjustedPayload = z.object({
  debtId: z.number().int().positive(),
  initiativeId: z.number().int().positive(),
  change: z.enum(['REDUCED', 'EXTENDED', 'BLOCK_LIFTED']),
  explanation: z.string().min(1).refine((value) => explanationLength(value) <= CHARGEBACK_EXPLANATION_MAX),
  amountCents: z.number().int().positive().optional(),
  outstandingCents: z.number().int().min(0).optional(),
  writtenOff: z.boolean().optional(),
  dueAt: z.string().datetime().optional(),
  general: z.boolean().optional()
});

export const debtAdjusted: TemplateDefinition<z.infer<typeof adjustedPayload>> = {
  schema: adjustedPayload,
  needs: 'initiative',
  sender: 'platform',
  build(payload, context): EmailContent {
    const { t } = context;
    const initiative = initiativeOf(context, 'debt.adjusted');
    const organization = organizationOf(context, 'debt.adjusted');
    const reference = debtReference(payload.debtId);
    const kind = payload.change === 'REDUCED' ? (payload.writtenOff ? 'WRITTEN_OFF' : 'REDUCED') : payload.change;
    const values = {
      initiative: initiative.title,
      reference,
      amount: context.formatMoney(payload.amountCents ?? 0),
      outstanding: context.formatMoney(payload.outstandingCents ?? 0),
      date: payload.dueAt ? context.formatDate(payload.dueAt) : ''
    };
    const settled = payload.change === 'REDUCED' && payload.outstandingCents === 0;
    return {
      subject: t(`debt.adjusted.${kind}.subject`, values),
      preheader: t(`debt.adjusted.${kind}.preheader`, values),
      title: t(`debt.adjusted.${kind}.title`),
      paragraphs: [
        t(`debt.adjusted.${kind}.body`, values),
        ...(payload.change === 'REDUCED' ? [t(settled ? 'debt.adjusted.settled' : 'debt.adjusted.remaining', values)] : []),
        t('debt.adjusted.explanation', { explanation: payload.explanation }),
        t('debt.disagree', { reference }),
        ...(payload.general ? [t('debt.generalWhy')] : [])
      ],
      facts: [
        { label: t('debt.facts.reference'), value: reference },
        { label: t('debt.facts.campaign'), value: initiative.title },
        ...(payload.change === 'REDUCED' ? [{ label: t(payload.writtenOff ? 'debt.facts.writtenOff' : 'debt.facts.reduced'), value: values.amount }, { label: t('debt.facts.outstanding'), value: values.outstanding }] : []),
        ...(payload.change === 'EXTENDED' ? [{ label: t('debt.facts.dueAt'), value: values.date }] : [])
      ],
      ...(payload.general ? {} : { button: { label: t('debt.cta'), url: payoutsUrl(context, organization.slug) } }),
      footer: 'organization'
    };
  }
};
