import { z } from 'zod';
import { CHARGEBACK_EXPLANATION_MAX, explanationLength } from '@/core/finance/chargeback-review-rules';
import { formatBps } from '@/core/finance/money';
import { debtReference } from '@/core/finance/entity-debt-rules';
import type { EmailContent, TemplateContext, TemplateDefinition } from './email-content';

/**
 * Deudas de la entidad con KORUM (Sprint 5.20c, decisiones 190 a 194; condiciones para entidades §7.6). Salen de KORUM (`sender: platform`), van a quienes firman
 * (con el botón a Liquidaciones) y al email general de la entidad (`general`, sin botón: lo puede leer alguien sin cuenta). Nunca llevan datos de quien pagó.
 *
 * - `debt.created`: nace una deuda (el cargo por las devoluciones que la venta no cubrió, lo reclamado tras un contracargo o, desde el Sprint 5.20c3, la que pone
 *   KORUM por un incumplimiento, con su tipo y su explicación), con su plazo.
 * - `debt.reminder`: a los 15 días del aviso, y 7 días y 1 día antes del plazo.
 * - `debt.overdue`: ha vencido: no se publica nada nuevo y cada liquidación descuenta más.
 * - `debt.fullCollection`: desde hoy, cada liquidación la cobra entera.
 * - `debt.collected`: una liquidación aprobada ha descontado algo de las deudas.
 * - `debt.adjusted`: el Super-Admin la ha rebajado, ha dejado de reclamar una parte, ha ampliado el plazo o ha levantado el bloqueo.
 * - `debt.paymentReceived` (Sprint 5.20c2, decisión 188): el justificante de un pago desde el panel, con lo que bajó cada deuda y, si sobraba algo, que se devuelve.
 * - `debt.paymentChargedBack` (Sprint 5.20c2, decisión 203): el banco devolvió un pago y la deuda vuelve a como estaba, con su plazo.
 * - `debt.rulesChanged` (Sprint 5.20c2b, decisiones 209 y 210): KORUM ha dejado a la entidad unos umbrales de deuda más exigentes (los suyos o los generales que
 *   sigue), con el motivo.
 *
 * La deuda se paga desde el panel (Liquidaciones), se descuenta de las liquidaciones (entera, si la entidad lo pide) y para un acuerdo o un desacuerdo se escribe a
 * KORUM desde el buzón prioritario. Si la entidad debe otra deuda más antigua (`older`), no prometen cuánto se descuenta, porque lo decide esa (decisión 191); si
 * el Super-Admin levantó el bloqueo de esta (`blockLifted`), no dicen que no se pueda publicar.
 */

const ORIGINS = ['REFUND_CHARGE', 'CHARGEBACK_CLAIM', 'BREACH'] as const;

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
  // Solo al nacer una deuda por incumplimiento: comisión que correspondía o penalización, y la explicación de KORUM.
  breachKind: z.enum(['COMMISSION', 'PENALTY']).optional(),
  // Solo al nacer lo reclamado tras un contracargo que incluye la tasa de PAYCOMET con su IVA (Sprint 5.20c3d, decisión 225).
  claimFee: z.boolean().optional(),
  explanation: z
    .string()
    .min(1)
    .refine((value) => explanationLength(value) <= CHARGEBACK_EXPLANATION_MAX)
    .optional(),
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
      ...(stage === 'created' ? [t(`debt.origins.${payload.origin}`, { ...values, breachKind: payload.breachKind ?? 'COMMISSION', claimFee: payload.claimFee ? 'yes' : 'no' })] : []),
      ...(stage === 'created' && payload.explanation ? [t('debt.breachExplanation', { explanation: payload.explanation })] : []),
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

const fundCollectedPayload = z.object({
  fundPayoutId: z.number().int().positive(),
  collectedCents: z.number().int().positive(),
  netPaidCents: z.number().int().min(0),
  outstandingCents: z.number().int().min(0),
  general: z.boolean().optional()
});

/** Lo mismo al liquidar el Fondo de actividades (Sprint 5.20c2b, decisión 191 en el Fondo): sin campaña, con la referencia `FA-n` de la liquidación. */
export const debtFundCollected: TemplateDefinition<z.infer<typeof fundCollectedPayload>> = {
  schema: fundCollectedPayload,
  needs: 'organization',
  sender: 'platform',
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'debt.fundCollected');
    const values = { collected: context.formatMoney(payload.collectedCents), net: context.formatMoney(payload.netPaidCents), outstanding: context.formatMoney(payload.outstandingCents) };
    return {
      subject: t('debt.collected.subject', values),
      preheader: t('debt.fundCollected.preheader'),
      title: t('debt.collected.title'),
      paragraphs: [
        t(payload.netPaidCents > 0 ? 'debt.fundCollected.body' : 'debt.fundCollected.bodyAll', values),
        t(payload.outstandingCents > 0 ? 'debt.collected.remaining' : 'debt.collected.settled', values),
        ...(payload.general ? [t('debt.generalWhy')] : [])
      ],
      facts: [
        { label: t('debt.facts.payout'), value: `FA-${payload.fundPayoutId}` },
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

const paymentReceivedPayload = z.object({
  paymentId: z.number().int().positive(),
  order: z.string().regex(/^KE[0-9A-F]{16}$/),
  method: z.enum(['CARD', 'BIZUM']),
  amountCents: z.number().int().positive(),
  appliedCents: z.number().int().min(0),
  excessCents: z.number().int().min(0),
  outstandingCents: z.number().int().min(0),
  debts: z.array(z.object({ debtId: z.number().int().positive(), cents: z.number().int().positive() })).max(100),
  general: z.boolean().optional()
});

/**
 * Justificante de un pago de deuda desde el panel. No es una factura: un cargo ya lleva su IVA en su factura y lo reclamado tras un contracargo no lo lleva
 * (decisión 188). Si sobró algo (otro pago o una liquidación pagaron antes), se dice que se devuelve entero al mismo medio de pago.
 */
export const debtPaymentReceived: TemplateDefinition<z.infer<typeof paymentReceivedPayload>> = {
  schema: paymentReceivedPayload,
  needs: 'organization',
  sender: 'platform',
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'debt.paymentReceived');
    const values = {
      amount: context.formatMoney(payload.amountCents),
      applied: context.formatMoney(payload.appliedCents),
      excess: context.formatMoney(payload.excessCents),
      outstanding: context.formatMoney(payload.outstandingCents),
      method: t(`debt.paymentReceived.methods.${payload.method}`),
      order: payload.order
    };
    return {
      subject: t('debt.paymentReceived.subject', values),
      preheader: t(payload.outstandingCents > 0 ? 'debt.paymentReceived.preheader' : 'debt.paymentReceived.preheaderSettled', values),
      title: t('debt.paymentReceived.title'),
      paragraphs: [
        t(payload.appliedCents > 0 ? 'debt.paymentReceived.body' : 'debt.paymentReceived.bodyNothing', values),
        ...(payload.excessCents > 0 ? [t('debt.paymentReceived.excess', values)] : []),
        ...(payload.appliedCents > 0 ? [t(payload.outstandingCents > 0 ? 'debt.paymentReceived.remaining' : 'debt.paymentReceived.settled', values)] : []),
        t('debt.paymentReceived.notInvoice'),
        ...(payload.general ? [t('debt.generalWhy')] : [])
      ],
      facts: [
        { label: t('debt.facts.receipt'), value: payload.order },
        { label: t('debt.facts.method'), value: values.method },
        { label: t('debt.facts.paid'), value: values.amount },
        ...payload.debts.map((debt) => ({ label: t('debt.facts.paidDebt', { reference: debtReference(debt.debtId) }), value: context.formatMoney(debt.cents) })),
        ...(payload.excessCents > 0 ? [{ label: t('debt.facts.refunded'), value: values.excess }] : []),
        { label: t('debt.facts.outstandingAll'), value: values.outstanding }
      ],
      ...(payload.general ? {} : { button: { label: t('debt.cta'), url: payoutsUrl(context, organization.slug) } }),
      footer: 'organization'
    };
  }
};

const paymentChargedBackPayload = z.object({
  paymentId: z.number().int().positive(),
  order: z.string().regex(/^KE[0-9A-F]{16}$/),
  amountCents: z.number().int().positive(),
  reversedCents: z.number().int().min(0),
  /** Lo que baja de la transferencia que KORUM tenía que hacer tras revisar un contracargo a favor de la entidad (Sprint 5.20c3c, N35). */
  reviewOffsetCents: z.number().int().positive().optional(),
  /** Lo que aún queda por transferir de esas revisiones tras bajarlo: a 0, ya no llegará ninguna transferencia. */
  reviewPendingCents: z.number().int().min(0).optional(),
  paidAt: z.string().datetime(),
  outstandingCents: z.number().int().min(0),
  blocked: z.boolean().optional(),
  /** Ese pago saldó la deuda y quitó «Descontad toda la deuda», que no vuelve sola. */
  fullDeductionOff: z.boolean().optional(),
  general: z.boolean().optional()
});

/** El banco de la entidad devolvió un pago de deuda (decisión 203): lo pagado vuelve a deberse, con el plazo de cada deuda, y se puede volver a pagar. */
export const debtPaymentChargedBack: TemplateDefinition<z.infer<typeof paymentChargedBackPayload>> = {
  schema: paymentChargedBackPayload,
  needs: 'organization',
  sender: 'platform',
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'debt.paymentChargedBack');
    const values = {
      amount: context.formatMoney(payload.amountCents),
      reversed: context.formatMoney(payload.reversedCents),
      offset: context.formatMoney(payload.reviewOffsetCents ?? 0),
      outstanding: context.formatMoney(payload.outstandingCents),
      date: context.formatDate(payload.paidAt),
      order: payload.order
    };
    // Lo que el aviso dice arriba sale de las cifras: vuelve a deberse (todo o una parte, si otra parte bajó la transferencia de una revisión) o no cambia nada.
    const reversed = payload.reversedCents > 0;
    const offset = payload.reviewOffsetCents !== undefined;
    const preheader = reversed ? (offset ? 'preheaderPartial' : 'preheader') : offset ? 'preheaderOffset' : 'preheaderNothing';
    return {
      subject: t('debt.paymentChargedBack.subject', values),
      preheader: t(`debt.paymentChargedBack.${preheader}`, values),
      title: t('debt.paymentChargedBack.title'),
      paragraphs: [
        t('debt.paymentChargedBack.body', values),
        ...(payload.reversedCents > 0 ? [t('debt.paymentChargedBack.back', values)] : payload.reviewOffsetCents === undefined ? [t('debt.paymentChargedBack.nothingBack', values)] : []),
        ...(offset ? [t('debt.paymentChargedBack.reviewOffset', values)] : []),
        ...(offset && payload.reviewPendingCents === 0 ? [t('debt.paymentChargedBack.reviewOffsetNone')] : []),
        ...(payload.blocked ? [t('debt.paymentChargedBack.blocked')] : []),
        ...(payload.fullDeductionOff ? [t('debt.paymentChargedBack.fullDeductionOff')] : []),
        // Volver a pagar solo tiene sentido si algo vuelve a deberse.
        ...(reversed ? [t('debt.paymentChargedBack.next')] : []),
        ...(payload.general ? [t('debt.generalWhy')] : [])
      ],
      facts: [
        { label: t('debt.facts.receipt'), value: payload.order },
        { label: t('debt.facts.paid'), value: values.amount },
        { label: t('debt.facts.outstandingAll'), value: values.outstanding }
      ],
      ...(payload.general ? {} : { button: { label: t('debt.cta'), url: payoutsUrl(context, organization.slug) } }),
      footer: 'organization'
    };
  }
};

const RULE_KEYS = ['termDays', 'fullCollectionDays', 'smallCents', 'inTermBps', 'overdueBps'] as const;
const rulesValues = z.object({
  termDays: z.number().int().min(0),
  fullCollectionDays: z.number().int().min(0),
  smallCents: z.number().int().min(0),
  inTermBps: z.number().int().min(0).max(10_000),
  overdueBps: z.number().int().min(0).max(10_000)
});
const rulesChangedPayload = z.object({
  before: rulesValues,
  after: rulesValues,
  stricter: z.array(z.enum(RULE_KEYS)).min(1).max(RULE_KEYS.length),
  own: z.boolean(),
  globalRules: z.boolean().optional(),
  explanation: z.string().min(1).refine((value) => explanationLength(value) <= CHARGEBACK_EXPLANATION_MAX),
  general: z.boolean().optional()
});

function ruleValue(key: (typeof RULE_KEYS)[number], value: number, context: TemplateContext): string {
  if (key === 'smallCents') return context.formatMoney(value);
  if (key === 'inTermBps' || key === 'overdueBps') return formatBps(value, context.locale);
  return context.t('debt.rulesChanged.days', { days: value });
}

/**
 * KORUM ha dejado a la entidad unos umbrales de deuda más exigentes que los que se le aplicaban (Sprint 5.20c2b, decisión 209; condiciones para entidades §7.6):
 * cada umbral con su valor de antes y el de ahora (marcando los que endurecen), desde cuándo vale cada uno y el motivo. Se puede pedir que se revisen por el buzón
 * prioritario.
 */
export const debtRulesChanged: TemplateDefinition<z.infer<typeof rulesChangedPayload>> = {
  schema: rulesChangedPayload,
  needs: 'organization',
  sender: 'platform',
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'debt.rulesChanged');
    const stricter = new Set(payload.stricter);
    const changed = RULE_KEYS.filter((key) => payload.before[key] !== payload.after[key]);
    const termsChanged = stricter.has('termDays') || stricter.has('fullCollectionDays');
    const collectionChanged = stricter.has('smallCents') || stricter.has('inTermBps') || stricter.has('overdueBps');
    return {
      subject: t('debt.rulesChanged.subject'),
      preheader: t('debt.rulesChanged.preheader'),
      title: t('debt.rulesChanged.title'),
      paragraphs: [
        t(payload.own ? 'debt.rulesChanged.bodyOwn' : payload.globalRules ? 'debt.rulesChanged.bodyGlobalRules' : 'debt.rulesChanged.bodyGeneral'),
        ...(termsChanged ? [t('debt.rulesChanged.whenTerms')] : []),
        ...(collectionChanged ? [t('debt.rulesChanged.whenCollection')] : []),
        t('debt.rulesChanged.explanation', { explanation: payload.explanation }),
        t('debt.rulesChanged.review'),
        ...(payload.general ? [t('debt.generalWhy')] : [])
      ],
      facts: changed.map((key) => ({
        label: t(stricter.has(key) ? `debt.rulesChanged.stricterLabels.${key}` : `debt.rulesChanged.labels.${key}`),
        value: t('debt.rulesChanged.fromTo', { from: ruleValue(key, payload.before[key], context), to: ruleValue(key, payload.after[key], context) })
      })),
      ...(payload.general ? {} : { button: { label: t('debt.cta'), url: payoutsUrl(context, organization.slug) } }),
      footer: 'organization'
    };
  }
};
