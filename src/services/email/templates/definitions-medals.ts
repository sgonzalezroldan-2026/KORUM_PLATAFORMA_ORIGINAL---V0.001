import { z } from 'zod';
import type { EmailContent, TemplateContext, TemplateDefinition } from './email-content';

/**
 * `medal.levelUp` (Sprint 5.18a, decisiones 132 y 134): a quienes firman, cuando la entidad sube de medalla al terminar de liquidar una campaña. Celebra el nivel
 * nuevo con las campañas del curso que lo han hecho posible y dice la beca sin comisión que suma (la diferencia con el nivel anterior) y la que tiene ahora para
 * sus próximas campañas. Botón al cuadro de mandos, donde está el kit para presumir de ella. Sin importes de nadie: el email puede reenviarse.
 */

const payload = z.object({
  rank: z.number().int().min(1).max(3),
  grantCents: z.number().int().nonnegative(),
  availableCents: z.number().int().nonnegative(),
  campaigns: z.number().int().positive(),
  period: z.string().max(20)
});

function organizationOf(context: TemplateContext): NonNullable<TemplateContext['organization']> {
  if (!context.organization) throw new Error('La plantilla medal.levelUp necesita una entidad.');
  return context.organization;
}

export const medalLevelUp: TemplateDefinition<z.infer<typeof payload>> = {
  schema: payload,
  needs: 'organization',
  build(input, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context);
    const tier = t(`medal.tiers.${input.rank}`);
    const paragraphs = [t('medal.levelUp.body', { organization: organization.name, tier, campaigns: input.campaigns })];
    paragraphs.push(input.grantCents > 0 ? t('medal.levelUp.grant', { grant: context.formatMoney(input.grantCents) }) : t('medal.levelUp.noGrant'));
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
