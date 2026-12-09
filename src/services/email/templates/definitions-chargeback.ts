import { z } from 'zod';
import { CHARGEBACK_REVIEW_OUTCOMES, REVIEW_RETURN_REFERENCE_MAX } from '@/core/finance/chargeback-case-review-rules';
import { CHARGEBACK_CLAIM_REASONS, CHARGEBACK_EXPLANATION_MAX, CHARGEBACK_KORUM_REASONS, CHARGEBACK_OUTCOMES, chargebackReference, explanationLength } from '@/core/finance/chargeback-review-rules';
import { debtReference } from '@/core/finance/entity-debt-rules';
import type { EmailContent, TemplateContext, TemplateDefinition } from './email-content';

/**
 * Contracargo de algo ya liquidado (Sprint 5.19b, decisión 53; condiciones para entidades §7.4). Los cuatro van a quienes firman, salen de KORUM (`sender:
 * platform`) y llevan la referencia del caso; los dos de la revisión (Sprint 5.20c3c) van también al email general. **Nunca** dicen quién pagó: solo la campaña,
 * la fecha del pago y el importe que llegó a la entidad.
 *
 * - `chargeback.caseOpened`: una persona ha disputado un pago con su banco; no se os descuenta nada; KORUM lo discute con el banco y os pide la información que
 *   ayude, que se envía desde el buzón prioritario del panel citando la referencia.
 * - `chargeback.caseResolved`: la conclusión, con su motivo y la explicación de KORUM: ganado ante el banco, lo asume KORUM o se os reclama ese importe (que se
 *   cobra como dicen las condiciones, §7.6). Si se os reclama, se puede pedir, una sola vez, que se revise de nuevo.
 * - `chargeback.caseReviewed` (Sprint 5.20c3c, N35): la revisión de un caso que se reclamó, una sola vez: se mantiene o a favor de la entidad (se perdona lo que
 *   queda de la deuda y KORUM le transfiere a su cuenta verificada lo que ya pagó de ella). Si con eso ya no debe nada, dice que «Descontad toda la deuda» se quitó.
 * - `chargeback.reviewReturnSent`: KORUM ha hecho esa transferencia, con su importe y su referencia; si su banco ya le devolvió parte de lo pagado (un contracargo
 *   de un pago de esa deuda), por qué es menos de lo anunciado.
 *
 * Los dos de la revisión van también al email general de la entidad (`general`, sin botón: lo puede leer alguien sin cuenta).
 *
 * **Desde el Sprint 5.20c3d (decisiones 224 a 227):** el aviso del caso dice hasta qué día (5 días naturales) se envía lo que acredite el pago y que se pueden
 * adjuntar documentos; dice que una disputa perdida la asume la entidad, salvo un fallo técnico o de gestión de KORUM. La conclusión dice por qué lo asume KORUM
 * o, si se reclama, la comisión de PAYCOMET con su IVA y su factura, el total y hasta qué día se puede pedir la revisión (15 días naturales). La revisión a favor
 * dice hasta qué día hará KORUM la transferencia (10 días hábiles) y si la comisión lleva una rectificativa.
 */
const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
/** Un día del calendario (AAAA-MM-DD) a mediodía UTC: en España cae el mismo día, sea invierno o verano. */
const dayOf = (value: string) => `${value}T12:00:00.000Z`;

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
// `evidenceDue` (desde el Sprint 5.20c3d): el último día para enviar lo que acredite el pago. Los anteriores no lo llevan.
const openedPayload = z.object({ caseId: z.number().int().positive(), initiativeId: z.number().int().positive(), amountCents: z.number().int().positive(), chargedAt: z.string().datetime(), sent: z.boolean().optional(), evidenceDue: isoDay.optional() });

export const chargebackCaseOpened: TemplateDefinition<z.infer<typeof openedPayload>> = {
  schema: openedPayload,
  needs: 'initiative',
  sender: 'platform',
  build(payload, context): EmailContent {
    const { t } = context;
    const initiative = initiativeOf(context, 'chargeback.caseOpened');
    const organization = organizationOf(context, 'chargeback.caseOpened');
    const reference = chargebackReference(payload.caseId);
    const values = { initiative: initiative.title, amount: context.formatMoney(payload.amountCents), date: context.formatDate(payload.chargedAt), reference, due: payload.evidenceDue ? context.formatDate(dayOf(payload.evidenceDue)) : '' };
    return {
      subject: t('chargeback.caseOpened.subject', values),
      preheader: t('chargeback.caseOpened.preheader'),
      title: t('chargeback.caseOpened.title'),
      paragraphs: [t(payload.sent === false ? 'chargeback.caseOpened.bodyPending' : 'chargeback.caseOpened.body', values), t('chargeback.caseOpened.nothingDeducted'), t(payload.evidenceDue ? 'chargeback.caseOpened.helpDue' : 'chargeback.caseOpened.help', values), t(payload.evidenceDue ? 'chargeback.caseOpened.nextLost' : 'chargeback.caseOpened.next')],
      facts: [
        { label: t('chargeback.facts.reference'), value: reference },
        { label: t('chargeback.facts.campaign'), value: initiative.title },
        { label: t('chargeback.facts.paidOn'), value: values.date },
        { label: t(payload.sent === false ? 'chargeback.facts.amountPending' : 'chargeback.facts.amount'), value: values.amount },
        ...(payload.evidenceDue ? [{ label: t('chargeback.facts.evidenceDue'), value: values.due }] : [])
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
  // Desde el Sprint 5.20c3d: por qué lo asume KORUM; si se reclama, la comisión de PAYCOMET y su IVA (si los hay), el total y el último día para pedir la revisión.
  korumReason: z.enum(CHARGEBACK_KORUM_REASONS).optional(),
  feeCents: z.number().int().positive().optional(),
  feeVatCents: z.number().int().min(0).optional(),
  totalCents: z.number().int().positive().optional(),
  reviewDeadline: isoDay.optional(),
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
    const claimed = payload.outcome === 'CLAIMED_FROM_ENTITY';
    const values = {
      initiative: initiative.title,
      amount: context.formatMoney(payload.amountCents),
      reference,
      fee: context.formatMoney(payload.feeCents ?? 0),
      vat: context.formatMoney(payload.feeVatCents ?? 0),
      total: context.formatMoney(payload.totalCents ?? payload.amountCents),
      deadline: payload.reviewDeadline ? context.formatDate(dayOf(payload.reviewDeadline)) : ''
    };
    const withFee = claimed && payload.feeCents !== undefined;
    return {
      subject: t(`chargeback.caseResolved.${payload.outcome}.subject`, values),
      preheader: t(`chargeback.caseResolved.${payload.outcome}.preheader`),
      title: t(`chargeback.caseResolved.${payload.outcome}.title`),
      paragraphs: [
        t(payload.outcome === 'ASSUMED_BY_KORUM' && payload.korumReason ? 'chargeback.caseResolved.ASSUMED_BY_KORUM.bodyReason' : `chargeback.caseResolved.${payload.outcome}.body`, values),
        ...(withFee ? [t('chargeback.caseResolved.CLAIMED_FROM_ENTITY.fee', values)] : []),
        t('chargeback.caseResolved.explanation', { explanation: payload.explanation }),
        ...(claimed ? [t('chargeback.caseResolved.CLAIMED_FROM_ENTITY.next')] : []),
        // Condiciones para entidades §7.4: la documentación en que se apoya la conclusión, a quien la pida.
        t('chargeback.caseResolved.documentation', { reference }),
        // Solo se revisa un caso que se reclamó a la entidad (Sprint 5.20c3c, decisión 218): ganado o asumido por KORUM, no hay nada que revisar.
        ...(claimed ? [t(payload.reviewDeadline ? 'chargeback.caseResolved.reviewUntil' : 'chargeback.caseResolved.review', values)] : [])
      ],
      facts: [
        { label: t('chargeback.facts.reference'), value: reference },
        { label: t('chargeback.facts.campaign'), value: initiative.title },
        { label: t('chargeback.facts.outcome'), value: t(`chargeback.outcomes.${payload.outcome}`) },
        ...(claimed && payload.reason ? [{ label: t('chargeback.facts.reason'), value: t(`chargeback.reasons.${payload.reason}`) }] : []),
        ...(payload.outcome === 'ASSUMED_BY_KORUM' && payload.korumReason ? [{ label: t('chargeback.facts.reason'), value: t(`chargeback.korumReasons.${payload.korumReason}`) }] : []),
        ...(claimed ? [{ label: t('chargeback.facts.claimed'), value: values.amount }] : []),
        ...(withFee ? [{ label: t('chargeback.facts.fee'), value: t('chargeback.facts.feeValue', values) }, { label: t('chargeback.facts.total'), value: values.total }] : []),
        ...(claimed && payload.reviewDeadline ? [{ label: t('chargeback.facts.reviewUntil'), value: values.deadline }] : [])
      ],
      button: { label: t('chargeback.cta'), url: supportUrl(context, organization.slug) },
      footer: 'organization'
    };
  }
};

const reviewedPayload = z.object({
  caseId: z.number().int().positive(),
  debtId: z.number().int().positive(),
  initiativeId: z.number().int().positive(),
  outcome: z.enum(CHARGEBACK_REVIEW_OUTCOMES),
  explanation: z.string().min(1).refine((value) => explanationLength(value) <= CHARGEBACK_EXPLANATION_MAX),
  forgivenCents: z.number().int().min(0),
  returnCents: z.number().int().min(0),
  /** Lo que queda de la deuda del caso tras la revisión y lo que queda de todas las deudas de la entidad. */
  debtOutstandingCents: z.number().int().min(0),
  outstandingCents: z.number().int().min(0),
  /** Con lo perdonado ya no debe nada y «Descontad toda la deuda» se quitó (decisión 202), que no vuelve sola. */
  fullDeductionOff: z.boolean().optional(),
  /** Desde el Sprint 5.20c3d: el último día para la transferencia (10 días hábiles) y la comisión de PAYCOMET que se rectifica (decisiones 225 y 227). */
  returnDueDate: isoDay.optional(),
  feeReversedCents: z.number().int().positive().optional(),
  general: z.boolean().optional()
});

export const chargebackCaseReviewed: TemplateDefinition<z.infer<typeof reviewedPayload>> = {
  schema: reviewedPayload,
  needs: 'initiative',
  sender: 'platform',
  build(payload, context): EmailContent {
    const { t } = context;
    const initiative = initiativeOf(context, 'chargeback.caseReviewed');
    const organization = organizationOf(context, 'chargeback.caseReviewed');
    const reference = chargebackReference(payload.caseId);
    const values = {
      initiative: initiative.title,
      reference,
      debt: debtReference(payload.debtId),
      forgiven: context.formatMoney(payload.forgivenCents),
      returned: context.formatMoney(payload.returnCents),
      outstanding: context.formatMoney(payload.outstandingCents),
      due: payload.returnDueDate ? context.formatDate(dayOf(payload.returnDueDate)) : '',
      fee: context.formatMoney(payload.feeReversedCents ?? 0)
    };
    const inFavor = payload.outcome === 'IN_FAVOR';
    return {
      subject: t(`chargeback.caseReviewed.${payload.outcome}.subject`, values),
      // A favor sin nada pagado no hay transferencia que anunciar.
      preheader: t(inFavor && payload.returnCents === 0 ? 'chargeback.caseReviewed.IN_FAVOR.preheaderNoReturn' : `chargeback.caseReviewed.${payload.outcome}.preheader`, values),
      title: t(`chargeback.caseReviewed.${payload.outcome}.title`),
      paragraphs: [
        t(`chargeback.caseReviewed.${payload.outcome}.body`, values),
        t('chargeback.caseResolved.explanation', { explanation: payload.explanation }),
        ...(inFavor && payload.forgivenCents > 0 ? [t('chargeback.caseReviewed.IN_FAVOR.forgiven', values)] : []),
        ...(inFavor && payload.returnCents > 0 ? [t(payload.returnDueDate ? 'chargeback.caseReviewed.IN_FAVOR.returnedBy' : 'chargeback.caseReviewed.IN_FAVOR.returned', values)] : []),
        ...(inFavor && payload.feeReversedCents ? [t('chargeback.caseReviewed.IN_FAVOR.feeRectified', values)] : []),
        ...(inFavor && payload.forgivenCents === 0 && payload.returnCents === 0 ? [t('chargeback.caseReviewed.IN_FAVOR.nothingToMove')] : []),
        ...(inFavor && payload.fullDeductionOff ? [t('chargeback.caseReviewed.IN_FAVOR.fullDeductionOff')] : []),
        // Se mantiene con la deuda ya pagada: nada sigue descontándose por ella.
        ...(inFavor ? [] : [t(payload.debtOutstandingCents > 0 ? 'chargeback.caseReviewed.UPHELD.next' : 'chargeback.caseReviewed.UPHELD.nextPaid', values)]),
        t('chargeback.caseReviewed.final', { reference }),
        ...(payload.general ? [t('debt.generalWhy')] : [])
      ],
      facts: [
        { label: t('chargeback.facts.reference'), value: reference },
        { label: t('chargeback.facts.campaign'), value: initiative.title },
        { label: t('chargeback.facts.debt'), value: values.debt },
        { label: t('chargeback.facts.review'), value: t(`chargeback.reviewOutcomes.${payload.outcome}`) },
        ...(inFavor && payload.forgivenCents > 0 ? [{ label: t('chargeback.facts.forgiven'), value: values.forgiven }] : []),
        ...(inFavor && payload.returnCents > 0 ? [{ label: t('chargeback.facts.toReturn'), value: values.returned }] : []),
        ...(inFavor && payload.returnCents > 0 && payload.returnDueDate ? [{ label: t('chargeback.facts.returnBy'), value: values.due }] : []),
        { label: t('chargeback.facts.outstandingAll'), value: values.outstanding }
      ],
      ...(payload.general ? {} : { button: { label: t('chargeback.cta'), url: supportUrl(context, organization.slug) } }),
      footer: 'organization'
    };
  }
};

const returnSentPayload = z.object({
  caseId: z.number().int().positive(),
  debtId: z.number().int().positive(),
  initiativeId: z.number().int().positive(),
  amountCents: z.number().int().positive(),
  reference: z.string().min(1).max(REVIEW_RETURN_REFERENCE_MAX),
  /** Lo anunciado al revisar y lo que el banco de la entidad ya le devolvió de un pago de esa deuda (contracargo): la transferencia es la diferencia. */
  returnCents: z.number().int().positive().optional(),
  offsetCents: z.number().int().positive().optional(),
  general: z.boolean().optional()
});

export const chargebackReviewReturnSent: TemplateDefinition<z.infer<typeof returnSentPayload>> = {
  schema: returnSentPayload,
  needs: 'initiative',
  sender: 'platform',
  build(payload, context): EmailContent {
    const { t } = context;
    const initiative = initiativeOf(context, 'chargeback.reviewReturnSent');
    const organization = organizationOf(context, 'chargeback.reviewReturnSent');
    const reference = chargebackReference(payload.caseId);
    const values = {
      initiative: initiative.title,
      reference,
      amount: context.formatMoney(payload.amountCents),
      transfer: payload.reference,
      returned: context.formatMoney(payload.returnCents ?? payload.amountCents),
      offset: context.formatMoney(payload.offsetCents ?? 0)
    };
    return {
      subject: t('chargeback.reviewReturnSent.subject', values),
      preheader: t('chargeback.reviewReturnSent.preheader', values),
      title: t('chargeback.reviewReturnSent.title'),
      paragraphs: [
        t('chargeback.reviewReturnSent.body', values),
        ...(payload.offsetCents ? [t('chargeback.reviewReturnSent.offset', values)] : []),
        t('chargeback.reviewReturnSent.next', values),
        ...(payload.general ? [t('debt.generalWhy')] : [])
      ],
      facts: [
        { label: t('chargeback.facts.reference'), value: reference },
        { label: t('chargeback.facts.campaign'), value: initiative.title },
        { label: t('chargeback.facts.transferred'), value: values.amount },
        { label: t('chargeback.facts.transferReference'), value: payload.reference }
      ],
      ...(payload.general ? {} : { button: { label: t('chargeback.cta'), url: supportUrl(context, organization.slug) } }),
      footer: 'organization'
    };
  }
};
