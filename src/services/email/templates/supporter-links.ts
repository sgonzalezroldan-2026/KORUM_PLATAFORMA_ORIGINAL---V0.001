import { paymentsOpen } from '@/core/checkout/payment-cutoff';
import { daysLeft, percentOf } from '@/core/public/catalog';
import { whatsappShareUrl } from '@/core/public/whatsapp';
import { helpPath, initiativePath } from '@/lib/seo/portal-routes';
import type { TemplateContext } from './email-content';

/**
 * Piezas comunes de los emails a quien aporta (Sprint 5.25a): el avance de la campaña con lo que falta (R-04, R-07), el enlace para compartir por WhatsApp,
 * el acceso a *Mi cuenta* con el mismo email (R-10) y «¿Algún problema con este pago?» (R-08). El avance se lee al enviar, con el estado de ese momento.
 *
 * El enlace de ayuda lleva a la página de ayuda de la entidad con el tema y la referencia ya puestos: no abre sesión ni da acceso a nada (un email se puede
 * reenviar); para escribir se entra como siempre, con el enlace o el código por email.
 */

type Initiative = NonNullable<TemplateContext['initiative']>;
type Organization = NonNullable<TemplateContext['organization']>;

export interface CampaignProgress {
  pct: number;
  missingCents: number;
  days: number;
}

/**
 * Avance de una campaña con presupuesto que sigue recaudando, con los pagos abiertos, sin haber llegado a su meta; `null` en cualquier otro caso (entradas,
 * vales, conseguida, cerrada, suspendida o en sus últimos 20 minutos, cuando ya no se puede aportar).
 */
export function openCampaignProgress(initiative: Initiative, now: Date): CampaignProgress | null {
  if (initiative.suspended === true || initiative.status !== 'FUNDRAISING' || initiative.format !== 'BUDGET' || initiative.ticketSubtype !== null) return null;
  if (initiative.goalCents <= 0 || initiative.raisedCents >= initiative.goalCents || !paymentsOpen(initiative.closesAt, now)) return null;
  return { pct: percentOf(initiative.raisedCents, initiative.goalCents), missingCents: initiative.goalCents - initiative.raisedCents, days: daysLeft(initiative.closesAt, now) };
}

export const initiativeUrl = (context: TemplateContext, organization: Organization, initiative: Initiative): string => context.url(initiativePath(organization.slug, initiative.id));

/** Botón «Compartir por WhatsApp» con el mensaje ya escrito y el enlace de la ficha. */
export function shareButton(context: TemplateContext, organization: Organization, initiative: Initiative): { label: string; url: string } {
  const { t } = context;
  return { label: t('supporterShare.cta'), url: whatsappShareUrl(t('supporterShare.message', { initiative: initiative.title, organization: organization.name }), initiativeUrl(context, organization, initiative)) };
}

/** «¿Algún problema con este pago?»: la ayuda de la entidad con el tema «pago» y la referencia ya escritos. */
export function paymentHelpLink(context: TemplateContext, organization: Organization, reference: string): { label: string; url: string } {
  const query = new URLSearchParams({ tema: 'pago', referencia: reference });
  return { label: context.t('supporterShare.problem'), url: context.url(`${helpPath(organization.slug)}?${query.toString()}#support-title`) };
}

/** Enlace a *Mi cuenta*, donde se entra con el mismo email. */
export const accountLink = (context: TemplateContext): { label: string; url: string } => ({ label: context.t('supporterShare.account'), url: context.url('/mi-cuenta') });
