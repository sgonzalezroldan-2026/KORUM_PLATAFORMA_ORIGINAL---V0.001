import { z } from 'zod';
import { SUSPENSION_REASONS } from '@/core/entity/standing-rules';
import type { EmailContent, TemplateContext, TemplateDefinition } from './email-content';

/**
 * Avisos de la baja y de la suspensión de una entidad (Sprint 5.10d; condiciones para entidades §15), a las personas que firman y al email general de la entidad.
 * Salen de KORUM (`sender: platform`): no son del centro. **Sin nombres ni emails** de nadie.
 *
 * - `SUSPENDED`: en el momento de suspender, con el motivo, los hechos, el alcance (la entidad o una campaña), el plazo para corregirlo y cómo pedir la revisión
 *   (el formulario de ayuda del panel o el email de soporte), condiciones §15.2.
 * - `LIFTED`: la suspensión se levanta y todo vuelve a funcionar.
 * - `CLOSURE_ANNOUNCED` / `CLOSURE_CANCELLED`: KORUM anuncia el cierre (30 días antes, o menos con una de las tres excepciones) o lo anula.
 * - `EXIT_REQUESTED` / `EXIT_CANCELLED`: una persona firmante pide o anula la baja (decisiones 55 y 98). Si la pidió con deuda o con contracargos abiertos, el
 *   aviso dice lo que reconoció y que la baja no termina hasta quedar a 0 (decisión 197).
 * - `EXIT_OPERATIONAL`: terminó lo que estaba en marcha, pero la entidad aún debe algo a KORUM o tiene contracargos abiertos: «baja operativa» hasta quedar a 0
 *   (decisión 216), con lo que debe, los contracargos y cómo pagar desde el panel.
 * - `DOWNLOAD_WINDOW`: terminó lo que estaba en marcha; 30 días para descargar los datos (contrato de encargo §14.2).
 * - `CLOSED`: se ha cerrado el acceso y la página ya no es pública. Sin botón: ya no se entra.
 * - `FUNDS_REFUND` / `FUNDS_RELEASE`: lo decidido con el dinero de una campaña suspendida cerca de los 90 días (decisión 97): se devuelve a quienes aportaron, o la
 *   entidad puede liquidarla con sus firmas y solo a su cuenta verificada. `FUND_RELEASE`: lo mismo con su Fondo de actividades (decisión 100).
 */

const STAGES = ['SUSPENDED', 'LIFTED', 'CLOSURE_ANNOUNCED', 'CLOSURE_CANCELLED', 'EXIT_REQUESTED', 'EXIT_CANCELLED', 'EXIT_OPERATIONAL', 'DOWNLOAD_WINDOW', 'CLOSED', 'FUNDS_REFUND', 'FUNDS_RELEASE', 'FUND_RELEASE'] as const;

const payload = z.object({
  stage: z.enum(STAGES),
  occurredAt: z.string().datetime(),
  /** Solo en una suspensión de una campaña: su título, tal como lo publicó la entidad. */
  initiativeTitle: z.string().min(1).max(200).optional(),
  reason: z.enum(SUSPENSION_REASONS).optional(),
  facts: z.string().min(1).max(2000).optional(),
  correctionDeadline: z.string().datetime().optional(),
  effectiveAt: z.string().datetime().optional(),
  shortNotice: z.enum(['FRAUD', 'REPEATED_SERIOUS_BREACH', 'LAW_OR_AUTHORITY']).optional(),
  downloadEndsAt: z.string().datetime().optional(),
  supportEmail: z.string().email().max(254).optional(),
  /** Solo en `LIFTED`: se levantó sola al pagar la entidad toda su deuda vencida (decisión 206, Sprint 5.20c2), no por una decisión del Super-Admin. */
  liftedBy: z.enum(['DEBT_PAYMENT']).optional(),
  /** En `EXIT_REQUESTED` (si se reconoció) y en `EXIT_OPERATIONAL`: lo que la entidad debía a KORUM, en céntimos, y sus contracargos abiertos (Sprint 5.20c3b). */
  debtCents: z.string().regex(/^\d{1,10}$/).optional(),
  openCases: z.string().regex(/^\d{1,6}$/).optional()
});
type Payload = z.infer<typeof payload>;

function organizationOf(context: TemplateContext): NonNullable<TemplateContext['organization']> {
  if (!context.organization) throw new Error('La plantilla org.standing necesita una entidad.');
  return context.organization;
}

const KEY: Record<Payload['stage'], string> = {
  SUSPENDED: 'suspended',
  LIFTED: 'lifted',
  CLOSURE_ANNOUNCED: 'closureAnnounced',
  CLOSURE_CANCELLED: 'closureCancelled',
  EXIT_REQUESTED: 'exitRequested',
  EXIT_CANCELLED: 'exitCancelled',
  EXIT_OPERATIONAL: 'exitOperational',
  DOWNLOAD_WINDOW: 'downloadWindow',
  CLOSED: 'closed',
  FUNDS_REFUND: 'fundsRefund',
  FUNDS_RELEASE: 'fundsRelease',
  FUND_RELEASE: 'fundRelease'
};

/** Cómo pedir la revisión: el formulario de ayuda del panel y, si KORUM lo tiene configurado, su email de soporte. */
const review = (input: Payload, t: TemplateContext['t']): string => (input.supportEmail ? t('org.standing.review.withEmail', { email: input.supportEmail }) : t('org.standing.review.panelOnly'));

export const orgStanding: TemplateDefinition<Payload> = {
  schema: payload,
  needs: 'organization',
  sender: 'platform',
  build(input, context): EmailContent {
    const { t } = context;
    const organization = organizationOf(context);
    const key = `org.standing.${KEY[input.stage]}`;
    const values = { organization: organization.name };
    const facts: EmailContent['facts'] = [{ label: t('org.standing.facts.when'), value: context.formatDateTime(input.occurredAt) }];
    const paragraphs: string[] = [];

    if (input.stage === 'SUSPENDED') {
      paragraphs.push(t(input.initiativeTitle ? 'org.standing.suspended.bodyInitiative' : 'org.standing.suspended.bodyEntity', { ...values, initiative: input.initiativeTitle ?? '' }));
      if (input.reason) facts.push({ label: t('org.standing.facts.reason'), value: t(`org.standing.reasons.${input.reason}`) });
      if (input.facts) paragraphs.push(t('org.standing.suspended.factsIntro'), input.facts);
      paragraphs.push(t('org.standing.suspended.limits'));
      if (input.correctionDeadline) facts.push({ label: t('org.standing.facts.deadline'), value: context.formatDate(input.correctionDeadline) });
      paragraphs.push(review(input, t));
    } else if (input.stage === 'LIFTED') {
      const byDebt = input.liftedBy === 'DEBT_PAYMENT' ? 'Debt' : '';
      paragraphs.push(t(input.initiativeTitle ? `org.standing.lifted.bodyInitiative${byDebt}` : `org.standing.lifted.bodyEntity${byDebt}`, { ...values, initiative: input.initiativeTitle ?? '' }));
    } else if (input.stage === 'CLOSURE_ANNOUNCED') {
      paragraphs.push(t('org.standing.closureAnnounced.body', values));
      if (input.reason) facts.push({ label: t('org.standing.facts.reason'), value: t(`org.standing.reasons.${input.reason}`) });
      if (input.effectiveAt) facts.push({ label: t('org.standing.facts.effective'), value: context.formatDate(input.effectiveAt) });
      if (input.shortNotice) paragraphs.push(t(`org.standing.closureAnnounced.short.${input.shortNotice}`));
      paragraphs.push(t('org.standing.closureAnnounced.next'), review(input, t));
    } else if (input.stage === 'FUNDS_REFUND' || input.stage === 'FUNDS_RELEASE') {
      paragraphs.push(t(`${key}.body`, { ...values, initiative: input.initiativeTitle ?? '' }), t(`${key}.next`));
    } else if (input.stage === 'EXIT_REQUESTED' || input.stage === 'EXIT_OPERATIONAL') {
      paragraphs.push(t(`${key}.body`, values), t(`${key}.next`));
      // Lo que la entidad debe y sus contracargos abiertos (decisiones 197 y 216): la baja no termina hasta quedar a 0, y se paga desde el panel.
      const debtCents = Number(input.debtCents ?? '0');
      const openCases = Number(input.openCases ?? '0');
      if (debtCents > 0 || openCases > 0) {
        if (debtCents > 0) facts.push({ label: t('org.standing.facts.debt'), value: context.formatMoney(debtCents) });
        if (openCases > 0) facts.push({ label: t('org.standing.facts.openCases'), value: String(openCases) });
        paragraphs.push(t('org.standing.exitDebt.waits'));
        if (debtCents > 0) paragraphs.push(t('org.standing.exitDebt.pay'));
        if (openCases > 0) paragraphs.push(t('org.standing.exitDebt.cases'));
      }
    } else if (input.stage === 'DOWNLOAD_WINDOW' || input.stage === 'CLOSED') {
      paragraphs.push(t(`${key}.body`, values));
      if (input.downloadEndsAt) facts.push({ label: t('org.standing.facts.downloadUntil'), value: context.formatDate(input.downloadEndsAt) });
      paragraphs.push(t(`${key}.next`));
    } else {
      paragraphs.push(t(`${key}.body`, values), t(`${key}.next`));
    }

    return {
      subject: t(`${key}.subject`, values),
      preheader: t(`${key}.preheader`),
      title: t(`${key}.title`),
      paragraphs,
      facts,
      ...(input.stage === 'CLOSED' ? {} : { button: { label: t('org.standing.cta'), url: context.url(`/panel/${organization.slug}`) } }),
      footer: 'organization'
    };
  }
};
