import { z } from 'zod';
import type { EmailContent, TemplateDefinition } from './email-content';
import { noteHasPersonalData } from '@/core/admin/org-360-rules';
import { paymentsCloseAt } from '@/core/checkout/payment-cutoff';
import { inFinalHoursRange } from '@/core/public/final-hours';
import { initiativeUrl, openCampaignProgress, shareButton } from './supporter-links';
import { percentOf } from '@/core/public/catalog';
import { initiativeOf, organizationOf } from './template-guards';

// Cualquier dominio, con la terminación que sea (los clientes de correo convierten solos «ampa.co» en un enlace): ante la duda, la frase de siempre.
// Los límites, con letras de cualquier alfabeto: \b solo entiende las ASCII y dejaba pasar «ampa.рф».
const LINK = /https?:\/\/|www\.|(?<![\p{L}\p{N}])[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}(?![\p{L}\p{N}])/iu;

/** El agradecimiento de la entidad viaja en el email solo si no lleva enlaces ni datos de contacto. */
const entityThanksFits = (message: string | null | undefined): message is string => Boolean(message) && !LINK.test(message!) && !noteHasPersonalData(message!);

/**
 * Liquidación y logros (Sprint 4.4a, EXPERIENCIA §3 y §4).
 *
 * - `payout.executed`: a quienes firman, cuando el dinero de la hucha ya se ha enviado. El siguiente paso: las fotos del Después y el agradecimiento.
 * - `payout.changed`: a la otra persona firmante, cuando una liquidación que espera firmas cambia (el justificante o las cifras; desde el Sprint 5.19 el
 *   destino es siempre la cuenta de la entidad): sus firmas ya no valen. Sin detalles (un email puede reenviarse): los ve en el panel.
 * - `initiative.goalReachedSupporter`: a quienes donaron, al llegar la campaña al 100 % («¡Lo hemos conseguido!», con *Compartir el logro*). Sin importes de
 *   nadie y sin nombres: el email puede reenviarse.
 * - `initiative.achievementPhotos`: a quienes donaron, cuando la campaña está cerrada y tiene el Antes y el Después («Mirad cómo ha quedado»).
 *
 * - `initiative.finalHoursSupporter` (Sprint 5.25a, decisión 82): a quienes donaron, cuando faltan 72 horas o menos y la campaña va entre el 50 % y el 99 %: lo
 *   que falta, hasta cuándo se puede aportar, qué pasa con su aportación si no se llega y el botón para compartir. Una sola vez por persona y campaña.
 *
 * Los tres últimos los reparte por lotes la tarea `SUPPORTER_BROADCAST`; son avisos sobre el destino de su propia donación (pie `transactional`).
 */

const executedPayload = z.object({
  initiativeId: z.number().int().positive(),
  payoutId: z.number().int().positive(),
  amountCents: z.number().int().positive(),
  destinationType: z.enum(['ORGANIZATION', 'PROVIDER'])
});
export const payoutExecuted: TemplateDefinition<z.infer<typeof executedPayload>> = {
  schema: executedPayload,
  needs: 'initiative',
  build(payload, context): EmailContent {
    const { t } = context;
    const initiative = initiativeOf(context, 'payout.executed');
    const organization = organizationOf(context, 'payout.executed');
    const amount = context.formatMoney(payload.amountCents);
    return {
      subject: t('payout.executed.subject', { amount, initiative: initiative.title }),
      preheader: t('payout.executed.preheader'),
      title: t('payout.executed.title'),
      paragraphs: [t(`payout.executed.body${payload.destinationType}`, { amount, initiative: initiative.title }), t('payout.executed.next')],
      facts: [
        { label: t('payout.executed.reference'), value: `LQ-${payload.payoutId}` },
        { label: t('payout.executed.amount'), value: amount },
        { label: t('payout.executed.destination'), value: t(`payout.executed.destinations.${payload.destinationType}`) }
      ],
      button: { label: t('payout.executed.cta'), url: context.url(`/panel/${organization.slug}/logros`) },
      footer: 'organization'
    };
  }
};

const changedPayload = z.object({ initiativeId: z.number().int().positive(), payoutId: z.number().int().positive() });
export const payoutChanged: TemplateDefinition<z.infer<typeof changedPayload>> = {
  schema: changedPayload,
  needs: 'initiative',
  build(payload, context): EmailContent {
    const { t } = context;
    const initiative = initiativeOf(context, 'payout.changed');
    const organization = organizationOf(context, 'payout.changed');
    return {
      subject: t('payout.changed.subject', { reference: `LQ-${payload.payoutId}`, initiative: initiative.title }),
      preheader: t('payout.changed.preheader'),
      title: t('payout.changed.title'),
      paragraphs: [t('payout.changed.body', { initiative: initiative.title }), t('payout.changed.check')],
      facts: [{ label: t('payout.executed.reference'), value: `LQ-${payload.payoutId}` }],
      button: { label: t('payout.changed.cta'), url: context.url(`/panel/${organization.slug}/liquidaciones`) },
      footer: 'organization'
    };
  }
};

const supporterPayload = z.object({ initiativeId: z.number().int().positive(), walletEscrowId: z.string().max(40).nullish() });
export const initiativeGoalReachedSupporter: TemplateDefinition<z.infer<typeof supporterPayload>> = {
  schema: supporterPayload,
  needs: 'initiative',
  build(_payload, context): EmailContent {
    const { t } = context;
    const initiative = initiativeOf(context, 'initiative.goalReachedSupporter');
    const organization = organizationOf(context, 'initiative.goalReachedSupporter');
    // Si KORUM completó la meta con su bonificación (Sprint 5.21, decisión 236), las familias no llegaron solas al 100 %: el texto no se lo atribuye y lo dice
    // siempre, sin importe.
    const boosted = (initiative.selfBoostCents ?? 0) > 0;
    return {
      subject: t('supporter.goalReached.subject', { initiative: initiative.title }),
      preheader: t(boosted ? 'supporter.goalReached.preheaderBoosted' : 'supporter.goalReached.preheader', { organization: organization.name }),
      title: t('supporter.goalReached.title'),
      paragraphs: [
        t(boosted ? 'supporter.goalReached.bodyBoosted' : 'supporter.goalReached.body', { initiative: initiative.title, organization: organization.name, count: initiative.totalContributions }),
        // El texto sale del estado al enviarse: en el plan gratuito la tarea de avisos corre una vez al día y la campaña puede estar ya liquidada (Sprint 5.5b).
        t(initiative.status === 'CLOSED' ? 'supporter.goalReached.nextSettled' : 'supporter.goalReached.next', { organization: organization.name }),
        // Desde el Sprint 5.17b la campaña sigue abierta hasta su fecha (decisiones 68 y 131): quien quiera sumarse aún puede, y se le dice adónde va.
        ...(initiative.status === 'FUNDRAISING' && initiative.ticketSubtype === null ? [t('supporter.goalReached.stillOpen', { date: context.formatDateTime(initiative.closesAt) })] : []),
        ...(boosted ? [t('supporter.goalReached.selfBoost')] : [])
      ],
      facts: [],
      button: { label: t('supporter.goalReached.cta'), url: context.url(`/${organization.slug}/logros`) },
      footer: 'transactional'
    };
  }
};

export const initiativeAchievementPhotos: TemplateDefinition<z.infer<typeof supporterPayload>> = {
  schema: supporterPayload,
  needs: 'initiative',
  build(_payload, context): EmailContent {
    const { t } = context;
    const initiative = initiativeOf(context, 'initiative.achievementPhotos');
    const organization = organizationOf(context, 'initiative.achievementPhotos');
    return {
      subject: t('supporter.photos.subject', { initiative: initiative.title }),
      preheader: t('supporter.photos.preheader'),
      title: t('supporter.photos.title'),
      // Habla la entidad (Sprint 5.25a, R-06): su agradecimiento, entre comillas y a su nombre; sin él, o si lleva un enlace o un dato de contacto (que nadie
      // use el email de KORUM para llevar a quien donó a otra parte), la frase de siempre.
      paragraphs: [
        t('supporter.photos.body', { initiative: initiative.title, organization: organization.name }),
        entityThanksFits(initiative.thanksMessage)
          ? t('supporter.photos.entityThanks', { organization: organization.name, message: initiative.thanksMessage })
          : t('supporter.photos.thanks')
      ],
      facts: [],
      button: { label: t('supporter.photos.cta'), url: context.url(`/${organization.slug}/logros`) },
      footer: 'transactional'
    };
  }
};

export const initiativeFinalHoursSupporter: TemplateDefinition<z.infer<typeof supporterPayload>> = {
  schema: supporterPayload,
  needs: 'initiative',
  // Si al enviarlo la campaña ya llegó a su meta, bajó del 50 % o dejó de recaudar, no sale (decisión 82).
  stillRelevant: ({ initiative }, now) => initiative !== undefined && openCampaignProgress(initiative, now) !== null && inFinalHoursRange(initiative.raisedCents, initiative.goalCents),
  build(_payload, context): EmailContent {
    const { t } = context;
    const initiative = initiativeOf(context, 'initiative.finalHoursSupporter');
    const organization = organizationOf(context, 'initiative.finalHoursSupporter');
    // El reparto y `stillRelevant` ya comprueban que la campaña sigue recaudando entre el 50 % y el 99 %: aquí solo se cuentan el avance y lo que falta.
    const progress = { pct: percentOf(initiative.raisedCents, initiative.goalCents), missingCents: Math.max(0, initiative.goalCents - initiative.raisedCents) };
    return {
      subject: t('supporter.finalHours.subject', { initiative: initiative.title, pct: progress.pct }),
      preheader: t('supporter.finalHours.preheader', { missing: context.formatMoney(progress.missingCents) }),
      title: t('supporter.finalHours.title'),
      paragraphs: [
        t('supporter.finalHours.body', { initiative: initiative.title, organization: organization.name, pct: progress.pct, missing: context.formatMoney(progress.missingCents), date: context.formatDateTime(paymentsCloseAt(initiative.closesAt)) }),
        t('supporter.finalHours.guarantee', { organization: organization.name }),
        t('supporter.finalHours.share')
      ],
      facts: [],
      button: shareButton(context, organization, initiative),
      links: [{ label: t('receipt.cta'), url: initiativeUrl(context, organization, initiative) }],
      footnote: t('supporter.finalHours.footnote'),
      footer: 'transactional'
    };
  }
};
