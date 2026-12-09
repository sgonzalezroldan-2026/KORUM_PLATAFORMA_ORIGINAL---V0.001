import { z } from 'zod';
import { formatBps } from '@/core/finance/money';
import { TARIFF_NOTICE_FORMAT, TARIFF_NOTICE_KEYS, type TariffNoticeKey } from '@/core/admin/tariff-notice';
import type { EmailContent, TemplateContext, TemplateDefinition } from './email-content';

/**
 * Tarifas (Sprint 5.18, decisión 87). Los dos van a quienes firman, sin datos de ninguna familia.
 *
 * - `tariff.accepted`: una campaña, un evento o una venta de vales se ha publicado con las condiciones económicas que aceptó quien firma, con sus importes en
 *   euros y el día en que se aceptaron. Así la otra persona firmante sabe con qué salió, y la entidad conserva lo aceptado: no cambia hasta el final. Desde el
 *   Sprint 5.19 dice también el compromiso de quien publicó: destinar lo recaudado solo a lo que describe (decisión 150).
 * - `tariff.changed`: el Super-Admin ha cambiado tarifas que afectan a la entidad. Valen desde ese momento para lo que se publique; lo ya publicado conserva
 *   lo que aceptó y lo concedido (exento del curso, beca de medalla, tope del mantenimiento) se respeta durante su plazo.
 */

const cents = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

function organizationOf(context: TemplateContext, template: string): NonNullable<TemplateContext['organization']> {
  if (!context.organization) throw new Error(`La plantilla ${template} necesita una entidad.`);
  return context.organization;
}

const acceptedPayload = z.object({
  title: z.string().min(1).max(200),
  initiativeId: z.number().int().positive(),
  acceptedAt: z.string().datetime(),
  kind: z.enum(['BUDGET', 'EVENT', 'VOUCHER']),
  feeMode: z.enum(['ADD', 'INC']).nullable(),
  bracketBps: z.number().int().min(0).max(10_000).nullable(),
  digitalFeeUnitCents: cents.nullable(),
  units: cents.nullable(),
  capped: z.boolean().nullable().optional(),
  goalCents: cents,
  exemptUsedCents: cents,
  commissionCents: cents,
  maintFeeCents: cents,
  gatewayCents: cents,
  totalRetainedCents: cents,
  purposeCommitment: z.boolean().optional()
});

export const tariffAccepted: TemplateDefinition<z.infer<typeof acceptedPayload>> = {
  schema: acceptedPayload,
  needs: 'organization',
  build(input, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'tariff.accepted');
    const money = context.formatMoney;
    const kind = input.kind;
    // Una venta de vales sin tope habla de su objetivo, que se puede superar (auditoría financiera del 5.18).
    const totals = kind === 'VOUCHER' && input.capped === false ? 'VOUCHER_TARGET' : kind;
    const facts: EmailContent['facts'] = [
      { label: t('tariff.facts.campaign'), value: input.title },
      { label: t('tariff.facts.acceptedAt'), value: context.formatDateTime(input.acceptedAt) },
      { label: t('tariff.facts.goal'), value: money(input.goalCents) }
    ];
    if (kind === 'BUDGET') {
      if (input.exemptUsedCents > 0) facts.push({ label: t('tariff.facts.exempt'), value: money(input.exemptUsedCents) });
      facts.push({ label: t('tariff.facts.commission', { rate: formatBps(input.bracketBps ?? 0, context.locale) }), value: money(input.commissionCents) });
    } else {
      facts.push({ label: t(`tariff.facts.digitalFee.${kind}`), value: money(input.digitalFeeUnitCents ?? 0) });
      facts.push({ label: t(`tariff.facts.digitalFeeTotal.${totals}`, { units: input.units ?? 0 }), value: money(input.commissionCents) });
    }
    facts.push({ label: t('tariff.facts.maint'), value: money(input.maintFeeCents) });
    facts.push({ label: t(kind === 'BUDGET' ? 'tariff.facts.gateway' : 'tariff.facts.gatewayCovered'), value: money(input.gatewayCents) });
    facts.push({ label: t(kind === 'BUDGET' ? 'tariff.facts.total' : `tariff.facts.totalSale.${totals}`), value: money(input.totalRetainedCents) });
    const paragraphs = [t(`tariff.accepted.body.${kind}`, { title: input.title }), t('tariff.accepted.kept')];
    if (kind !== 'BUDGET' && input.feeMode) paragraphs.push(t(`tariff.accepted.feeMode.${input.feeMode}`));
    if (input.purposeCommitment) paragraphs.push(t(`tariff.accepted.commitment.${kind}`));
    return {
      subject: t('tariff.accepted.subject', { title: input.title }),
      preheader: t('tariff.accepted.preheader'),
      title: t('tariff.accepted.title'),
      paragraphs,
      facts,
      button: { label: t('tariff.accepted.cta'), url: context.url(`/panel/${organization.slug}/estudio?iniciativa=${input.initiativeId}`) },
      footer: 'organization'
    };
  }
};

const noticeValue = z.union([z.number().int(), z.boolean(), z.enum(['FLAT', 'MARGINAL'])]);
const changedPayload = z.object({
  scope: z.enum(['GLOBAL', 'ENTITY']),
  effectiveAt: z.string().datetime(),
  changes: z
    .array(z.object({ key: z.enum(TARIFF_NOTICE_KEYS), from: noticeValue, to: noticeValue }))
    .min(1)
    .max(TARIFF_NOTICE_KEYS.length)
});

function formatNotice(key: TariffNoticeKey, value: number | boolean | string, context: TemplateContext): string {
  switch (TARIFF_NOTICE_FORMAT[key]) {
    case 'cents':
      return context.formatMoney(Number(value));
    case 'bps':
      return formatBps(Number(value), context.locale);
    case 'bool':
      return context.t(value === true ? 'tariff.changed.values.on' : 'tariff.changed.values.off');
    case 'mode':
      return context.t(`tariff.changed.values.${value === 'MARGINAL' ? 'MARGINAL' : 'FLAT'}`);
    case 'months':
      return context.t('tariff.changed.values.months', { months: Number(value) });
  }
}

export const tariffChanged: TemplateDefinition<z.infer<typeof changedPayload>> = {
  schema: changedPayload,
  needs: 'organization',
  build(input, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context, 'tariff.changed');
    const date = context.formatDateTime(input.effectiveAt);
    return {
      subject: t('tariff.changed.subject'),
      preheader: t('tariff.changed.preheader', { date }),
      title: t('tariff.changed.title'),
      // El coste de PAYCOMET (global o propio, decisión 172) se aplica a cada cobro: en lo ya publicado no cambia la meta, pero sí lo que se descuenta de lo recaudado
      // por encima de ella. Se dice justo después de «lo publicado no cambia».
      paragraphs: [
        t(`tariff.changed.body.${input.scope}`, { date }),
        t('tariff.changed.published'),
        ...(input.changes.some((change) => change.key === 'gatewayPctBps' || change.key === 'gatewayFixedCents') ? [t('tariff.changed.gatewayLive')] : []),
        // El coste por devolución (decisión 208) se aplica a cada devolución que provoca la entidad, también en lo ya publicado.
        ...(input.changes.some((change) => change.key === 'refundFeeCents') ? [t('tariff.changed.refundFeeLive')] : []),
        // La comisión por contracargo (decisión 231) se reclama con cada contracargo perdido: vale la que esté vigente cuando llega el contracargo.
        ...(input.changes.some((change) => change.key === 'chargebackFeeCents') ? [t('tariff.changed.chargebackFeeLive')] : []),
        t('tariff.changed.granted')
      ],
      facts: input.changes.map((change) => ({ label: t(`tariff.changed.keys.${change.key}`), value: t('tariff.changed.fromTo', { from: formatNotice(change.key, change.from, context), to: formatNotice(change.key, change.to, context) }) })),
      // Las generales están en la página de precios; las propias de la entidad, en su Estudio (la pizarra ya las usa).
      button: input.scope === 'GLOBAL' ? { label: t('tariff.changed.ctaGlobal'), url: context.url('/precios') } : { label: t('tariff.changed.ctaEntity'), url: context.url(`/panel/${organization.slug}/estudio`) },
      footer: 'organization'
    };
  }
};

