import { z } from 'zod';
import type { EmailContent, TemplateContext, TemplateDefinition } from './email-content';

/**
 * «KORUM cubre la pasarela» (Sprint 5.20a2, decisión 174). A quienes firman, con el título de la campaña, el importe de la línea de la pasarela y la explicación
 * del Super-Admin (sin datos personales ni enlaces: lo comprueba el servicio). La meta y las cuatro líneas del desglose público no cambian.
 *
 * - `gateway.covered`: KORUM paga el coste de PAYCOMET de esta campaña; al liquidar, la entidad recibe también la línea de la pasarela.
 * - `gateway.uncovered`: lo deja de cubrir antes de que se pida la liquidación; la línea vuelve a retenerse al liquidar, como al publicarla.
 */

const payload = z.object({ title: z.string().min(1).max(200), initiativeId: z.number().int().positive(), amountCents: z.number().int().min(0), note: z.string().max(4002) });

function organizationOf(context: TemplateContext, template: string): NonNullable<TemplateContext['organization']> {
  if (!context.organization) throw new Error(`La plantilla ${template} necesita una entidad.`);
  return context.organization;
}

function build(kind: 'covered' | 'uncovered') {
  return (input: z.infer<typeof payload>, context: TemplateContext): EmailContent => {
    const { t } = context;
    const organization = organizationOf(context, `gateway.${kind}`);
    const amount = context.formatMoney(input.amountCents);
    const paragraphs = [t(`gatewayCover.${kind}.body`, { title: input.title, amount })];
    if (input.note.trim() !== '') paragraphs.push(t('gatewayCover.note', { note: input.note.trim() }));
    paragraphs.push(t('gatewayCover.goalUnchanged'));
    return {
      subject: t(`gatewayCover.${kind}.subject`, { title: input.title }),
      preheader: t(`gatewayCover.${kind}.preheader`),
      title: t(`gatewayCover.${kind}.title`),
      paragraphs,
      facts: [
        { label: t('gatewayCover.facts.campaign'), value: input.title },
        { label: t('gatewayCover.facts.gateway'), value: amount }
      ],
      button: { label: t('gatewayCover.cta'), url: context.url(`/panel/${organization.slug}/estudio?iniciativa=${input.initiativeId}`) },
      footer: 'organization'
    };
  };
}

export const gatewayCovered: TemplateDefinition<z.infer<typeof payload>> = { schema: payload, needs: 'organization', build: build('covered') };
export const gatewayUncovered: TemplateDefinition<z.infer<typeof payload>> = { schema: payload, needs: 'organization', build: build('uncovered') };
