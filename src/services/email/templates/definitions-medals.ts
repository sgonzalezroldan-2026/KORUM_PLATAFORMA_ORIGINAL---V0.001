import { z } from 'zod';
import type { EmailContent, TemplateContext, TemplateDefinition } from './email-content';
import { dayOf, isoDay, organizationOf } from './template-guards';

/**
 * `medal.levelUp` (Sprint 5.18a, decisiones 132 y 134): a quienes firman, cuando la entidad sube de medalla al terminar de liquidar una campaña. Celebra el nivel
 * nuevo con las campañas del curso que lo han hecho posible y dice la beca sin comisión que suma (la diferencia con el nivel anterior) y la que tiene ahora para
 * sus próximas campañas. Botón al cuadro de mandos, donde está el kit para presumir de ella. Sin importes de nadie: el email puede reenviarse.
 * Desde el Sprint 5.18a2 dice también hasta qué día vale la beca nueva (`grantLastDay`, decisión 135).
 *
 * `exemption.granted` y `exemption.expiringSoon` (Sprint 5.18a2, decisiones 135 y 137): a quienes firman, lo que tienen sin comisión y hasta cuándo, al empezar el
 * curso y al darse de alta, y el recordatorio 15 días antes de que caduque lo que no se ha usado. Basta con publicar la campaña antes de la fecha.
 */

const payload = z.object({
  rank: z.number().int().min(1).max(3),
  grantCents: z.number().int().nonnegative(),
  availableCents: z.number().int().nonnegative(),
  campaigns: z.number().int().positive(),
  period: z.string().max(20),
  grantLastDay: isoDay.optional()
});

export const medalLevelUp: TemplateDefinition<z.infer<typeof payload>> = {
  schema: payload,
  needs: 'organization',
  build(input, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'medal.levelUp');
    const tier = t(`medal.tiers.${input.rank}`);
    const paragraphs = [t('medal.levelUp.body', { organization: organization.name, tier, campaigns: input.campaigns })];
    paragraphs.push(input.grantCents > 0 ? t('medal.levelUp.grant', { grant: context.formatMoney(input.grantCents) }) : t('medal.levelUp.noGrant'));
    if (input.grantCents > 0 && input.grantLastDay) paragraphs.push(t('medal.levelUp.grantUntil', { date: context.formatDate(dayOf(input.grantLastDay)) }));
    paragraphs.push(t('medal.levelUp.kit'));
    const facts: EmailContent['facts'] = [{ label: t('medal.levelUp.facts.tier'), value: tier }];
    if (input.period) facts.push({ label: t('medal.levelUp.facts.period'), value: input.period });
    facts.push({ label: t('medal.levelUp.facts.available'), value: context.formatMoney(input.availableCents) });
    return {
      subject: t('medal.levelUp.subject', { tier }),
      preheader: t('medal.levelUp.preheader', { tier }),
      title: t('medal.levelUp.title', { tier }),
      paragraphs,
      facts,
      button: { label: t('medal.levelUp.cta'), url: context.url(`/panel/${organization.slug}`) },
      footer: 'organization'
    };
  }
};

const partsPayload = z.object({
  parts: z
    .array(z.object({ kind: z.enum(['DEFAULT', 'MEDAL']), cents: z.number().int().positive(), lastDay: isoDay }))
    .min(1)
    .max(10),
  /** Inicio de curso con la invitación a preparar la campaña (Sprint 5.25d): con su enlace de baja. */
  courseStart: z.boolean().optional()
});

function partFacts(input: z.infer<typeof partsPayload>, context: TemplateContext): EmailContent['facts'] {
  return input.parts.map((part) => ({
    label: context.t(`exemption.kinds.${part.kind}`),
    value: context.t('exemption.partValue', { amount: context.formatMoney(part.cents), date: context.formatDate(dayOf(part.lastDay)) })
  }));
}

export const exemptionGranted: TemplateDefinition<z.infer<typeof partsPayload>> = {
  schema: partsPayload,
  needs: 'organization',
  reminderOptOut: true,
  // Lo escribe KORUM (su comisión y, al empezar el curso, su invitación): no sale con el nombre de la entidad.
  sender: 'platform',
  build(input, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'exemption.granted');
    const courseStart = input.courseStart === true;
    const paragraphs = [t('exemption.granted.body', { organization: organization.name }), t('exemption.publishInTime'), t('exemption.capNote')];
    if (courseStart) paragraphs.unshift(t('exemption.granted.courseStart'));
    const unsubscribe = courseStart && context.reminderOptOutPath ? { label: t('reminders.optOut'), url: context.url(context.reminderOptOutPath) } : undefined;
    return {
      subject: t(courseStart ? 'exemption.granted.courseSubject' : 'exemption.granted.subject'),
      preheader: t('exemption.granted.preheader'),
      title: t('exemption.granted.title'),
      paragraphs,
      facts: partFacts(input, context),
      button: { label: t('exemption.cta'), url: context.url(`/panel/${organization.slug}/estudio`) },
      ...(unsubscribe ? { unsubscribe } : {}),
      footer: courseStart ? 'reminder' : 'organization'
    };
  }
};

export const exemptionExpiringSoon: TemplateDefinition<z.infer<typeof partsPayload>> = {
  schema: partsPayload,
  needs: 'organization',
  build(input, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'exemption.expiringSoon');
    const first = input.parts[0];
    const date = first ? context.formatDate(dayOf(first.lastDay)) : '';
    return {
      subject: t('exemption.expiringSoon.subject', { date }),
      preheader: t('exemption.expiringSoon.preheader'),
      title: t('exemption.expiringSoon.title'),
      paragraphs: [t('exemption.expiringSoon.body', { organization: organization.name, date }), t('exemption.publishInTime'), t('exemption.capNote')],
      facts: partFacts(input, context),
      button: { label: t('exemption.cta'), url: context.url(`/panel/${organization.slug}/estudio`) },
      footer: 'organization'
    };
  }
};
