import { z } from 'zod';
import { paymentsCloseAt } from '@/core/checkout/payment-cutoff';
import { calendarDaysBetween } from '@/core/finance/entity-debt-rules';
import { percentOf } from '@/core/public/catalog';
import { whatsappShareUrl } from '@/core/public/whatsapp';
import type { EmailContent, TemplateContext, TemplateDefinition } from './email-content';
import { initiativeOf, organizationOf } from './template-guards';
import { openCampaignProgress } from './supporter-links';

/**
 * Recordatorios a las entidades y resumen diario al Super-Admin (Sprint 5.25d, R-26 y R-31).
 *
 * `entity.campaignPace` y `entity.noCampaign` pueden considerarse comunicaciones comerciales (LSSI art. 21), así que llevan siempre el enlace de baja y un pie
 * que no dice «no publicidad» (decisión del promotor, 2026-12-16). Lo que leerán las familias (el mensaje para compartir) dice «iniciativa», sin importes por
 * curso ni presión. `admin.dailySummary` solo lleva recuentos: ningún nombre ni texto de nadie.
 */

const unsubscribeOf = (context: TemplateContext): EmailContent['unsubscribe'] =>
  context.reminderOptOutPath ? { label: context.t('reminders.optOut'), url: context.url(context.reminderOptOutPath) } : undefined;

const campaign = z.object({
  initiativeId: z.number().int().positive(),
  title: z.string().min(1).max(200),
  raisedCents: z.number().int().nonnegative(),
  goalCents: z.number().int().positive(),
  closesAt: z.iso.datetime(),
  stage: z.enum(['CAMPAIGN_CLOSING', 'CAMPAIGN_MIDPOINT'])
});

const pacePayload = z.object({ initiativeId: z.number().int().positive(), campaigns: z.array(campaign).min(1).max(20) });

export const entityCampaignPace: TemplateDefinition<z.infer<typeof pacePayload>> = {
  schema: pacePayload,
  needs: 'initiative',
  reminderOptOut: true,
  sender: 'platform',
  // Si al enviarlo la campaña principal ya llegó a su meta, cerró o quedó suspendida, no sale.
  stillRelevant: ({ initiative }, now) => initiative !== undefined && openCampaignProgress(initiative, now) !== null,
  build(input, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'entity.campaignPace');
    const initiative = initiativeOf(context, 'entity.campaignPace');
    const stage = input.campaigns[0]?.stage ?? 'CAMPAIGN_CLOSING';
    const days = Math.max(0, calendarDaysBetween(context.sentAt, initiative.closesAt));
    const values = {
      initiative: initiative.title,
      pct: percentOf(initiative.raisedCents, initiative.goalCents),
      days,
      raised: context.formatMoney(initiative.raisedCents),
      goal: context.formatMoney(initiative.goalCents),
      missing: context.formatMoney(Math.max(0, initiative.goalCents - initiative.raisedCents)),
      date: context.formatDateTime(initiative.closesAt)
    };
    const fichaUrl = (id: number) => context.url(`/${organization.slug}/iniciativas/${id}`);
    // Lo que leen las familias: la hora a la que se cierran los pagos (20 minutos antes) y, sin nada recaudado aún, sin decir «vamos por el 0 %».
    const shareUrl = (title: string, id: number, pct: number, closesAt: Date | string) => {
      const share = { initiative: title, organization: organization.name, date: context.formatDateTime(paymentsCloseAt(new Date(closesAt))) };
      return whatsappShareUrl(pct === 0 ? t('reminders.share.messageStart', share) : t('reminders.share.message', { ...share, pct }), fichaUrl(id));
    };
    const others = input.campaigns.filter((c) => c.initiativeId !== input.initiativeId);
    const paragraphs = [t(`reminders.pace.${stage}.body`, values), t('reminders.pace.shareHint')];
    if (others.length > 0) paragraphs.push(t('reminders.pace.others', { count: others.length }));
    return {
      subject: t(`reminders.pace.${stage}.subject`, values),
      preheader: t('reminders.pace.preheader', values),
      title: t('reminders.pace.title'),
      paragraphs,
      facts: others.map((c) => ({ label: c.title, value: t('reminders.pace.fact', { pct: percentOf(c.raisedCents, c.goalCents), date: context.formatDateTime(c.closesAt) }) })),
      button: { label: t('reminders.share.cta'), url: shareUrl(initiative.title, initiative.id, values.pct, initiative.closesAt) },
      links: [
        { label: t('reminders.pace.view'), url: fichaUrl(initiative.id) },
        ...others.map((c) => ({ label: t('reminders.share.other', { initiative: c.title }), url: shareUrl(c.title, c.initiativeId, percentOf(c.raisedCents, c.goalCents), c.closesAt) }))
      ],
      footnote: t('reminders.footnote'),
      ...(unsubscribeOf(context) ? { unsubscribe: unsubscribeOf(context)! } : {}),
      footer: 'reminder'
    };
  }
};

const noCampaignPayload = z.object({ stage: z.enum(['NO_CAMPAIGN_FIRST', 'NO_CAMPAIGN_SECOND']), forProfitSchool: z.boolean(), documentsPending: z.boolean().optional() });

export const entityNoCampaign: TemplateDefinition<z.infer<typeof noCampaignPayload>> = {
  schema: noCampaignPayload,
  needs: 'organization',
  reminderOptOut: true,
  sender: 'platform',
  build(input, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'entity.noCampaign');
    // Un colegio con ánimo de lucro no publica campañas con presupuesto: se le habla de eventos y vales.
    const kind = input.forProfitSchool ? 'sales' : 'campaign';
    const stage = input.stage === 'NO_CAMPAIGN_FIRST' ? 'first' : 'second';
    return {
      subject: t(`reminders.noCampaign.${kind}.${stage}.subject`),
      preheader: t(`reminders.noCampaign.${kind}.preheader`),
      title: t(`reminders.noCampaign.${kind}.${stage}.title`),
      paragraphs: [
        t(`reminders.noCampaign.${kind}.${stage}.body`, { organization: organization.name }),
        t(`reminders.noCampaign.${kind}.how`),
        // Sin los documentos dados por buenos no se puede publicar: se dice antes de que lo intenten.
        ...(input.documentsPending ? [t('reminders.noCampaign.documents')] : []),
        t('reminders.noCampaign.help')
      ],
      facts: [],
      button: { label: t(`reminders.noCampaign.${kind}.cta`), url: context.url(`/panel/${organization.slug}/estudio`) },
      footnote: t('reminders.footnote'),
      ...(unsubscribeOf(context) ? { unsubscribe: unsubscribeOf(context)! } : {}),
      footer: 'reminder'
    };
  }
};

const count = z.number().int().nonnegative();
const summaryPayload = z.object({
  day: z.iso.date(),
  criticalAlerts: count,
  pricingCritical: count,
  splitsToResolve: count,
  documentsLate: count,
  supportWaiting: count,
  exemptReviews: count,
  exemptReviewsDueSoon: count,
  boost: count,
  negative: count
});

const SUMMARY_ITEMS = ['criticalAlerts', 'pricingCritical', 'splitsToResolve', 'documentsLate', 'supportWaiting', 'exemptReviews', 'negative', 'boost'] as const;

export const adminDailySummary: TemplateDefinition<z.infer<typeof summaryPayload>> = {
  schema: summaryPayload,
  sender: 'platform',
  build(input, context): EmailContent {
    const { t } = context;
    const pending = SUMMARY_ITEMS.filter((key) => input[key] > 0);
    const clear = pending.length === 0;
    const facts = pending.map((key) => ({
      label: t(`reminders.summary.items.${key}`),
      value: key === 'exemptReviews' && input.exemptReviewsDueSoon > 0 ? t('reminders.summary.dueSoon', { count: input[key], soon: input.exemptReviewsDueSoon }) : String(input[key])
    }));
    return {
      subject: clear ? t('reminders.summary.clearSubject') : t('reminders.summary.subject', { count: pending.length }),
      preheader: t(clear ? 'reminders.summary.clearSubject' : 'reminders.summary.preheader'),
      title: t(clear ? 'reminders.summary.clearTitle' : 'reminders.summary.title'),
      paragraphs: [t(clear ? 'reminders.summary.clearBody' : 'reminders.summary.body', { date: context.formatDate(`${input.day}T12:00:00Z`) })],
      facts,
      button: { label: t('reminders.summary.cta'), url: context.url('/admin') },
      footer: 'superadmin'
    };
  }
};
