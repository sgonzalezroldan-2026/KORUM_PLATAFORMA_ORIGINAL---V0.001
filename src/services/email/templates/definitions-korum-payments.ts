import { z } from 'zod';
import { DEBT_PAYMENT_ORDER_PATTERN } from '@/core/finance/entity-debt-payment-rules';
import { serviceReference } from '@/core/finance/korum-payment-rules';
import type { EmailContent, TemplateContext, TemplateDefinition } from './email-content';
import { organizationOf } from './template-guards';

/**
 * Emails de los pagos a KORUM que no son una deuda (Sprint 5.20c4, decisiones 232 a 234), a quienes firman y al email general de la entidad:
 *
 * - `korum.paymentReceived`: el justificante de una aportación voluntaria (sin IVA ni factura) o del pago de un servicio (con su factura); si ya no se podía
 *   aplicar (un servicio ya pagado o retirado, o la entidad cerrada), que se devuelve entero.
 * - `korum.paymentChargedBack`: el banco devolvió el pago; un servicio vuelve a estar pendiente de pago y su factura se anula con una rectificativa.
 * - `korum.serviceRequested`: KORUM pide el pago de un servicio, con su base, su IVA encima y su total. No es una deuda.
 * - `korum.serviceWithdrawn`: KORUM retira un servicio pendiente de pago, con su explicación.
 */

const korumUrl = (context: TemplateContext, slug: string) => context.url(`/panel/${slug}/liquidaciones#pagos-korum`);
const ORDER = z.string().regex(DEBT_PAYMENT_ORDER_PATTERN);
const PURPOSE = z.enum(['VOLUNTARY', 'SERVICE']);

const paymentReceivedPayload = z.object({
  paymentId: z.number().int().positive(),
  order: ORDER,
  purpose: PURPOSE,
  method: z.enum(['CARD', 'BIZUM']),
  amountCents: z.number().int().positive(),
  appliedCents: z.number().int().min(0),
  excessCents: z.number().int().min(0),
  serviceId: z.number().int().positive().optional(),
  concept: z.string().min(1).max(400).optional(),
  baseCents: z.number().int().positive().optional(),
  vatCents: z.number().int().min(0).optional(),
  invoiceIssued: z.boolean().optional(),
  general: z.boolean().optional()
});

/** Justificante de un pago a KORUM desde el panel. La aportación no lleva IVA ni factura (decisión 232); el servicio, su factura completa con el IVA (decisión 233). */
export const korumPaymentReceived: TemplateDefinition<z.infer<typeof paymentReceivedPayload>> = {
  schema: paymentReceivedPayload,
  needs: 'organization',
  sender: 'platform',
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'korum.paymentReceived');
    const service = payload.purpose === 'SERVICE';
    const values = {
      amount: context.formatMoney(payload.amountCents),
      method: t(`korum.methods.${payload.method}`),
      order: payload.order,
      reference: payload.serviceId ? serviceReference(payload.serviceId) : '',
      concept: payload.concept ?? ''
    };
    const applied = payload.appliedCents > 0;
    // Una aportación que no se aplica solo existe con la entidad ya cerrada, que no recibe avisos: `bodyNothingSupport` no llega a enviarse hoy y queda de
    // respaldo, para no dejar sin texto un aviso que algún día sí salga (N110).
    return {
      subject: t(service ? 'korum.paymentReceived.subjectService' : 'korum.paymentReceived.subjectSupport', values),
      preheader: t(applied ? (service ? (payload.invoiceIssued ? 'korum.paymentReceived.preheaderService' : 'korum.paymentReceived.preheaderServiceLater') : 'korum.paymentReceived.preheaderSupport') : 'korum.paymentReceived.preheaderNothing', values),
      title: t('korum.paymentReceived.title'),
      paragraphs: [
        t(applied ? (service ? 'korum.paymentReceived.bodyService' : 'korum.paymentReceived.bodySupport') : service ? 'korum.paymentReceived.bodyNothingService' : 'korum.paymentReceived.bodyNothingSupport', values),
        ...(applied ? [t(service ? (payload.invoiceIssued ? 'korum.paymentReceived.invoice' : 'korum.paymentReceived.invoiceLater') : 'korum.paymentReceived.supportNote')] : []),
        t('korum.feeOnKorum'),
        ...(payload.general ? [t('korum.generalWhy')] : [])
      ],
      facts: [
        { label: t('korum.facts.receipt'), value: payload.order },
        { label: t('korum.facts.method'), value: values.method },
        { label: t('korum.facts.paid'), value: values.amount },
        ...(service && payload.serviceId ? [{ label: t('korum.facts.service'), value: `${values.reference} · ${values.concept}` }] : []),
        // Base e IVA solo de un servicio aplicado: uno que no se aplicó se devuelve entero y no lleva IVA.
        ...(service && applied && payload.baseCents !== undefined ? [{ label: t('korum.facts.base'), value: context.formatMoney(payload.baseCents) }] : []),
        ...(service && applied && payload.vatCents !== undefined ? [{ label: t('korum.facts.vat'), value: context.formatMoney(payload.vatCents) }] : []),
        ...(payload.excessCents > 0 ? [{ label: t('korum.facts.refunded'), value: context.formatMoney(payload.excessCents) }] : [])
      ],
      ...(payload.general ? {} : { button: { label: t('korum.cta'), url: korumUrl(context, organization.slug) } }),
      footer: 'organization'
    };
  }
};

const paymentChargedBackPayload = z.object({
  paymentId: z.number().int().positive(),
  order: ORDER,
  purpose: PURPOSE,
  amountCents: z.number().int().positive(),
  paidAt: z.string().datetime(),
  serviceId: z.number().int().positive().optional(),
  concept: z.string().min(1).max(400).optional(),
  totalCents: z.number().int().positive().optional(),
  serviceReopened: z.boolean().optional(),
  // Si el pago llegó a aplicarse (un servicio ya pagado o retirado no lo aplica: no había factura ni nada que reabrir) y qué pasó con su factura: anulada con una
  // rectificativa, la rectificativa por emitir o ninguna porque no llegó a emitirse. Sin ellos (avisos anteriores), lo de siempre: aplicado y anulada.
  applied: z.boolean().optional(),
  invoice: z.enum(['RECTIFIED', 'PENDING', 'NONE', 'OUTSIDE']).optional(),
  general: z.boolean().optional()
});

/**
 * El banco de la entidad devolvió un pago a KORUM: una aportación ya no cuenta; un servicio vuelve a estar pendiente de pago y su factura se anula (o no había
 * factura). Un pago que no llegó a aplicarse lo dice así: el servicio no cambia. Con la entidad cerrada no se avisa.
 */
export const korumPaymentChargedBack: TemplateDefinition<z.infer<typeof paymentChargedBackPayload>> = {
  schema: paymentChargedBackPayload,
  needs: 'organization',
  sender: 'platform',
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'korum.paymentChargedBack');
    const service = payload.purpose === 'SERVICE';
    const applied = payload.applied !== false;
    const invoice = payload.invoice ?? 'RECTIFIED';
    const values = {
      amount: context.formatMoney(payload.amountCents),
      date: context.formatDate(payload.paidAt),
      order: payload.order,
      reference: payload.serviceId ? serviceReference(payload.serviceId) : '',
      concept: payload.concept ?? ''
    };
    return {
      subject: t('korum.paymentChargedBack.subject', values),
      preheader: t(!service ? 'korum.paymentChargedBack.preheaderSupport' : applied ? 'korum.paymentChargedBack.preheaderService' : 'korum.paymentChargedBack.preheaderNotApplied', values),
      title: t('korum.paymentChargedBack.title'),
      paragraphs: [
        t(!service ? 'korum.paymentChargedBack.bodySupport' : applied ? 'korum.paymentChargedBack.bodyService' : 'korum.paymentChargedBack.bodyNotApplied', values),
        ...(service && applied ? [t(`korum.paymentChargedBack.invoice${invoice}`)] : []),
        ...(service && payload.serviceReopened ? [t('korum.paymentChargedBack.reopened')] : []),
        t('korum.paymentChargedBack.contact'),
        ...(payload.general ? [t('korum.generalWhy')] : [])
      ],
      facts: [
        { label: t('korum.facts.receipt'), value: payload.order },
        { label: t('korum.facts.paid'), value: values.amount },
        ...(service && payload.serviceId ? [{ label: t('korum.facts.service'), value: `${values.reference} · ${values.concept}` }] : [])
      ],
      ...(payload.general || (service && !payload.serviceReopened) ? {} : { button: { label: t('korum.cta'), url: korumUrl(context, organization.slug) } }),
      footer: 'organization'
    };
  }
};

const serviceRequestedPayload = z.object({
  serviceId: z.number().int().positive(),
  concept: z.string().min(1).max(400),
  baseCents: z.number().int().positive(),
  vatCents: z.number().int().min(0),
  totalCents: z.number().int().positive(),
  general: z.boolean().optional()
});

/** KORUM pide el pago de un servicio (decisión 233): concepto, base, IVA encima y total; se paga entero desde Liquidaciones. No es una deuda (decisión 234). */
export const korumServiceRequested: TemplateDefinition<z.infer<typeof serviceRequestedPayload>> = {
  schema: serviceRequestedPayload,
  needs: 'organization',
  sender: 'platform',
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'korum.serviceRequested');
    const values = {
      reference: serviceReference(payload.serviceId),
      concept: payload.concept,
      base: context.formatMoney(payload.baseCents),
      vat: context.formatMoney(payload.vatCents),
      total: context.formatMoney(payload.totalCents)
    };
    return {
      subject: t('korum.serviceRequested.subject', values),
      preheader: t('korum.serviceRequested.preheader', values),
      title: t('korum.serviceRequested.title'),
      paragraphs: [
        t('korum.serviceRequested.body', values),
        t('korum.serviceRequested.notDebt'),
        t('korum.serviceRequested.disagree'),
        ...(payload.general ? [t('korum.generalWhy')] : [])
      ],
      facts: [
        { label: t('korum.facts.service'), value: `${values.reference} · ${values.concept}` },
        { label: t('korum.facts.base'), value: values.base },
        { label: t('korum.facts.vat'), value: values.vat },
        { label: t('korum.facts.total'), value: values.total }
      ],
      ...(payload.general ? {} : { button: { label: t('korum.ctaPay'), url: korumUrl(context, organization.slug) } }),
      footer: 'organization'
    };
  }
};

const serviceWithdrawnPayload = z.object({
  serviceId: z.number().int().positive(),
  concept: z.string().min(1).max(400),
  totalCents: z.number().int().positive(),
  explanation: z.string().min(1).max(4000),
  general: z.boolean().optional()
});

/** KORUM retira un servicio pendiente de pago, con su explicación: ya no hay que pagarlo, y un pago que se estuviera cobrando se devuelve entero. */
export const korumServiceWithdrawn: TemplateDefinition<z.infer<typeof serviceWithdrawnPayload>> = {
  schema: serviceWithdrawnPayload,
  needs: 'organization',
  sender: 'platform',
  build(payload, context): EmailContent {
    const { t } = context;
    organizationOf(context, 'korum.serviceWithdrawn');
    const values = { reference: serviceReference(payload.serviceId), concept: payload.concept, total: context.formatMoney(payload.totalCents) };
    return {
      subject: t('korum.serviceWithdrawn.subject', values),
      preheader: t('korum.serviceWithdrawn.preheader', values),
      title: t('korum.serviceWithdrawn.title'),
      paragraphs: [t('korum.serviceWithdrawn.body', values), t('korum.serviceWithdrawn.explanation', { explanation: payload.explanation }), t('korum.serviceWithdrawn.inFlight'), ...(payload.general ? [t('korum.generalWhy')] : [])],
      facts: [
        { label: t('korum.facts.service'), value: `${values.reference} · ${values.concept}` },
        { label: t('korum.facts.total'), value: values.total }
      ],
      footer: 'organization'
    };
  }
};
