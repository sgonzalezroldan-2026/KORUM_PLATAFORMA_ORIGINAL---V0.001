import { z } from 'zod';
import { legalPathOf } from '@/core/legal/legal-catalog';
import { HUCHA_PATH } from '@/lib/seo/portal-routes';
import type { EmailContent, TemplateContext, TemplateDefinition } from './email-content';

/**
 * Emails de la aportación mensual de Mi Hucha (`PLEDGE`, Sprint 3.8, EXPERIENCIA_DE_PRODUCTO §4): a qué campaña ha ido el mes, el mes sin
 * campaña que no se ha cobrado y el cobro rechazado. Siempre con el enlace para pausar o cambiar. Nunca hablan de un saldo: no existe.
 */

const centsSchema = z.number().int().nonnegative();
const cycleSchema = z.number().int().positive();

function organizationOf(context: TemplateContext, template: string): NonNullable<TemplateContext['organization']> {
  if (!context.organization) throw new Error(`La plantilla ${template} necesita una entidad.`);
  return context.organization;
}

const chargedPayload = z.object({
  initiativeId: z.number().int().positive(),
  amountCents: centsSchema,
  feeCents: centsSchema,
  totalCents: centsSchema,
  reference: z.string().min(1).max(64),
  cycle: cycleSchema,
  totalMonths: cycleSchema,
  fiscalCertificate: z.boolean(),
  /** Solo el primer mes (el email de bienvenida, Sprint 5.15): hasta cuándo cancelar devuelve la gestión cobrada. */
  withdrawalUntil: z.iso.datetime().optional(),
  /** Versión de las condiciones de la aportación mensual aceptadas al darse de alta. */
  termsVersion: z.string().regex(/^\d{4}-\d{2}-\d{2}(?:\.[1-9]\d{0,2})?$/).optional()
});

export const pledgeCharged: TemplateDefinition<z.infer<typeof chargedPayload>> = {
  schema: chargedPayload,
  needs: 'initiative',
  invoice: true,
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'pledge.charged');
    if (!context.initiative) throw new Error('La plantilla pledge.charged necesita una iniciativa.');
    const initiative = context.initiative;
    return {
      subject: t('pledge.charged.subject', { organization: organization.name }),
      preheader: t('pledge.charged.preheader', { initiative: initiative.title }),
      title: t('pledge.charged.title'),
      paragraphs: [
        t('pledge.charged.body', { amount: context.formatMoney(payload.amountCents), initiative: initiative.title, organization: organization.name }),
        // El primer mes es la bienvenida: lo que aplica a la aportación (primeras capas §7), con la fecha hasta la que cancelar devuelve la gestión.
        ...(payload.withdrawalUntil ? [t('pledge.charged.welcome', { date: context.formatDate(new Date(payload.withdrawalUntil)) })] : []),
        t('receipt.guarantee'),
        t(payload.fiscalCertificate ? 'pledge.charged.fiscalCertificate' : 'receipt.fiscalReceipt')
      ],
      facts: [
        { label: t('pledge.month'), value: t('pledge.monthValue', { cycle: payload.cycle, total: payload.totalMonths }) },
        { label: t('receipt.contribution'), value: context.formatMoney(payload.amountCents) },
        { label: t('pledge.fee'), value: context.formatMoney(payload.feeCents) },
        { label: t('receipt.total'), value: context.formatMoney(payload.totalCents) },
        { label: t('receipt.holder'), value: organization.legalName },
        { label: t('receipt.reference'), value: payload.reference },
        ...(payload.termsVersion ? [{ label: t('pledge.terms'), value: t('receipt.termsValue', { version: payload.termsVersion }) }] : [])
      ],
      button: { label: t('pledge.cta'), url: context.url(HUCHA_PATH) },
      footer: 'transactional'
    };
  }
};

/**
 * KORUM ha cancelado la aportación (Sprint 5.15): porque la persona lo pidió por email (decisión 107) o porque Mi Hucha deja de estar disponible (decisión 106).
 * Sin enlace a Mi Hucha, que puede no existir ya; con la gestión devuelta si la hay.
 */
/** `outcome`: aún no había primer pago, la gestión vuelve, no había nada cobrado que devolver o ya había pasado el plazo. */
const cancelledPayload = z.object({
  reason: z.enum(['WITHDRAWAL_REQUEST', 'SERVICE_DISABLED']),
  feeRefundCents: centsSchema,
  outcome: z.enum(['NOT_STARTED', 'REFUND', 'NOTHING', 'OUTSIDE']).optional()
});

export const pledgeCancelled: TemplateDefinition<z.infer<typeof cancelledPayload>> = {
  schema: cancelledPayload,
  needs: 'organization',
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'pledge.cancelled');
    const outcome = payload.outcome ?? (payload.feeRefundCents > 0 ? 'REFUND' : 'OUTSIDE');
    // Sin primer pago no había tarjeta guardada ni nada aportado: el aviso no habla de ellos.
    const started = outcome !== 'NOT_STARTED';
    return {
      subject: t('pledge.cancelled.subject', { organization: organization.name }),
      preheader: t('pledge.cancelled.preheader'),
      title: t('pledge.cancelled.title'),
      paragraphs: [
        t(!started ? 'pledge.cancelled.bodyNotStarted' : payload.reason === 'WITHDRAWAL_REQUEST' ? 'pledge.cancelled.bodyWithdrawal' : 'pledge.cancelled.bodyDisabled', { organization: organization.name }),
        outcome === 'REFUND' ? t('pledge.cancelled.feeRefund', { amount: context.formatMoney(payload.feeRefundCents) }) : t(`pledge.cancelled.${outcome === 'NOT_STARTED' ? 'notStarted' : outcome === 'NOTHING' ? 'nothing' : 'outside'}`),
        ...(started ? [t('pledge.cancelled.donations')] : [])
      ],
      facts: [],
      button: { label: t('pledge.cancelled.cta', { organization: organization.name }), url: context.url(`/${organization.slug}`) },
      footer: 'transactional'
    };
  }
};

/**
 * KORUM anula la devolución de la gestión de Mi Hucha que estaba retenida (Sprint 5.19c, decisión 160): quien pagó ya recuperó el cobro entero, gestión incluida,
 * porque lo reclamó con su tarjeta (`CHARGEBACK`) o porque se le devolvió entero (`REFUND`). Se le dice para que no espere otra devolución. Lo envía KORUM.
 */
const feeRefundCancelledPayload = z.object({ feeCents: centsSchema, chargedCents: centsSchema, via: z.enum(['CHARGEBACK', 'REFUND']) });

export const pledgeFeeRefundCancelled: TemplateDefinition<z.infer<typeof feeRefundCancelledPayload>> = {
  schema: feeRefundCancelledPayload,
  needs: 'organization',
  sender: 'platform',
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'pledge.feeRefundCancelled');
    const values = { organization: organization.name, fee: context.formatMoney(payload.feeCents), charged: context.formatMoney(payload.chargedCents) };
    return {
      subject: t('pledge.feeRefundCancelled.subject'),
      preheader: t('pledge.feeRefundCancelled.preheader', values),
      title: t('pledge.feeRefundCancelled.title'),
      paragraphs: [t(payload.via === 'CHARGEBACK' ? 'pledge.feeRefundCancelled.bodyChargeback' : 'pledge.feeRefundCancelled.bodyRefund', values), t('pledge.feeRefundCancelled.nothingElse')],
      facts: [
        { label: t('pledge.fee'), value: values.fee },
        { label: t('pledge.feeRefundCancelled.charged'), value: values.charged }
      ],
      button: { label: t('pledge.cancelled.cta', { organization: organization.name }), url: context.url(`/${organization.slug}`) },
      footer: 'transactional'
    };
  }
};

/** Cambian las condiciones de la aportación mensual (Sprint 5.15; condiciones §10): se aplican a los 30 días y antes se puede cancelar sin coste. */
const termsChangePayload = z.object({
  version: z.string().min(10).max(20),
  effectiveAt: z.iso.datetime(),
  changeSummary: z.string().min(1).max(500).optional()
});

export const pledgeTermsChange: TemplateDefinition<z.infer<typeof termsChangePayload>> = {
  schema: termsChangePayload,
  needs: 'organization',
  sender: 'platform',
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'pledge.termsChange');
    const date = context.formatDate(new Date(payload.effectiveAt));
    return {
      subject: t('pledge.termsChange.subject'),
      preheader: t('pledge.termsChange.preheader', { date }),
      title: t('pledge.termsChange.subject'),
      paragraphs: [
        t('pledge.termsChange.body', { organization: organization.name, date }),
        ...(payload.changeSummary ? [t('pledge.termsChange.summary', { summary: payload.changeSummary })] : []),
        t('pledge.termsChange.options', { date })
      ],
      facts: [
        { label: t('pledge.termsChange.version'), value: payload.version },
        { label: t('pledge.termsChange.effective'), value: date }
      ],
      button: { label: t('pledge.termsChange.cta'), url: context.url(legalPathOf('condiciones-aportacion-mensual')) },
      footer: 'transactional'
    };
  }
};

/** `last`: era el último mes, así que no habrá «mes que viene». */
const skippedPayload = z.object({ amountCents: centsSchema, cycle: cycleSchema, totalMonths: cycleSchema, last: z.boolean().default(false) });

export const pledgeSkipped: TemplateDefinition<z.infer<typeof skippedPayload>> = {
  schema: skippedPayload,
  needs: 'organization',
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'pledge.skipped');
    return {
      subject: t('pledge.skipped.subject', { organization: organization.name }),
      preheader: t('pledge.skipped.preheader'),
      title: t('pledge.skipped.title'),
      paragraphs: [t('pledge.skipped.body', { organization: organization.name, amount: context.formatMoney(payload.amountCents) }), t(payload.last ? 'pledge.skipped.last' : 'pledge.skipped.next')],
      facts: [{ label: t('pledge.month'), value: t('pledge.monthValue', { cycle: payload.cycle, total: payload.totalMonths }) }],
      button: { label: t('pledge.cta'), url: context.url(HUCHA_PATH) },
      footer: 'transactional'
    };
  }
};

const failedPayload = z.object({ amountCents: centsSchema, cycle: cycleSchema, reason: z.enum(['CHARGE_FAILED', 'CARD_UNAVAILABLE']) });

export const pledgeFailed: TemplateDefinition<z.infer<typeof failedPayload>> = {
  schema: failedPayload,
  needs: 'organization',
  build(payload, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'pledge.failed');
    return {
      subject: t('pledge.failed.subject', { organization: organization.name }),
      preheader: t('pledge.failed.preheader'),
      title: t('pledge.failed.title'),
      paragraphs: [
        t('pledge.failed.body', { organization: organization.name, amount: context.formatMoney(payload.amountCents) }),
        t(payload.reason === 'CARD_UNAVAILABLE' ? 'pledge.failed.cardGone' : 'pledge.failed.paused')
      ],
      facts: [],
      button: { label: t('pledge.cta'), url: context.url(HUCHA_PATH) },
      footer: 'transactional'
    };
  }
};
