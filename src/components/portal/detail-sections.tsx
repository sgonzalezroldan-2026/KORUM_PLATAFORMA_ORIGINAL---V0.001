import { useLocale, useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import { CurrencyText } from '@/components/ui/currency-text';
import { Icon } from '@/components/ui/icon';
import type { IconName } from '@/components/ui/icon-paths';
import { formatBps, type MoneyLocale } from '@/core/finance/money';
import type { BreakdownData, TicketInfoData } from '@/core/public/view-model';
import { isLocale } from '@/i18n/routing';
import { useMoney } from './use-money';

function Row({ label, cents, strong = false }: { label: string; cents: number; strong?: boolean }) {
  return (
    <div className={`flex items-baseline justify-between gap-4 py-3 ${strong ? 'text-base font-extrabold text-varsity-navy' : 'border-b-[1.5px] border-dashed border-varsity-line text-ink'}`}>
      <dt className="leading-snug">{label}</dt>
      <dd className="shrink-0">
        <CurrencyText cents={cents} className={strong ? 'text-xl font-extrabold' : 'font-extrabold text-varsity-navy'} />
      </dd>
    </div>
  );
}

/** Cabecera marino de una tarjeta de cifras de la ficha (propuesta C): el título y, a la derecha, una marca opcional. */
function FiguresHeader({ id, icon, title, aside }: { id: string; icon?: IconName; title: string; aside?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 bg-varsity-navy px-5 py-3.5">
      <h2 id={id} className="flex items-center gap-2 font-extrabold text-white">
        {icon ? <Icon name={icon} /> : null}
        {title}
      </h2>
      {aside}
    </div>
  );
}

/**
 * Desglose público de la iniciativa: **4 líneas que suman exactamente la meta** (QA-F03, Regla 02 §1). Sin tramos internos ni comisiones. El pie
 * es el texto oficial (Regla 03 §3) y no se cambia sin aprobación.
 *
 * Con lo recaudado por encima de la meta (Sprint 5.17b), una **quinta línea** debajo: la reserva adicional del proyecto, con lo que lleva de comisión de la
 * plataforma y de pasarela de esos pagos (decisiones 128 y 129), y el total recaudado. Las 4 líneas siguen sumando la meta.
 */
export function PublicBreakdown({ breakdown, surplus = null }: { breakdown: BreakdownData; surplus?: { surplusCents: number; costsCents: number; gatewayCovered: boolean } | null }) {
  const t = useTranslations('portal.detail.breakdown');
  const money = useMoney();
  const current = useLocale();
  const locale: MoneyLocale = isLocale(current) ? current : 'es';

  return (
    <section aria-labelledby="breakdown-heading" className="text-sm" data-testid="public-breakdown">
      <FiguresHeader
        id="breakdown-heading"
        title={t('heading')}
        aside={
          <span className="inline-flex items-center gap-1.5 text-xs font-extrabold text-emerald-200">
            <Icon name="check" size={14} strokeWidth={2.4} />
            {t('exact')}
          </span>
        }
      />
      <div className="space-y-3 px-5 pt-1 pb-5">
      <dl className="tabular-nums">
        <Row label={t('provider')} cents={breakdown.providerCents} />
        <Row label={t('install')} cents={breakdown.installCents} />
        <Row label={t('contingency', { percent: formatBps(breakdown.contingencyBps, locale) })} cents={breakdown.contingencyCents} />
        <Row label={t('gateway')} cents={breakdown.escrowAndGuaranteeCents} />
        <Row label={t('total')} cents={breakdown.totalGoalCents} strong />
      </dl>
      {surplus ? (
        <div className="space-y-2 rounded-[var(--radius-control)] border-2 border-varsity-emerald bg-white px-3 pb-3" data-testid="public-breakdown-surplus">
          <dl className="tabular-nums">
            <Row label={t('surplus')} cents={surplus.surplusCents} />
            <Row label={t('totalRaised')} cents={breakdown.totalGoalCents + surplus.surplusCents} strong />
          </dl>
          <p className="leading-relaxed text-emerald-950">{t(surplus.gatewayCovered ? 'surplusNoteCovered' : 'surplusNote', { costs: money(surplus.costsCents) })}</p>
        </div>
      ) : null}
      <p className="border-s-4 border-varsity-gold bg-amber-50 p-3 leading-relaxed text-ink">{t('footnote')}</p>
      </div>
    </section>
  );
}

export function HiddenBreakdownNotice({ goalCents }: { goalCents: number }) {
  const t = useTranslations('portal.detail.breakdown');
  const money = useMoney();
  return (
    <p className="flex items-start gap-2.5 p-5 text-sm leading-relaxed text-emerald-950" data-testid="hidden-breakdown">
      <Icon name="shieldCheck" className="mt-0.5 text-varsity-emerald" />
      <span>{t('hidden', { goal: money(goalCents) })}</span>
    </p>
  );
}

/** Taquilla: lo que paga quien compra y lo que recibe la entidad, con la misma fórmula que el Estudio. */
export function TicketDetails({ ticket }: { ticket: TicketInfoData }) {
  const t = useTranslations('portal.detail');

  return (
    <section aria-labelledby="tickets-heading" className="text-sm">
      <FiguresHeader id="tickets-heading" icon="ticket" title={t('ticketsHeading')} />
      <div className="space-y-2 px-5 pt-1 pb-5">
      <dl className="tabular-nums">
        {ticket.mode === 'ADD' ? (
          <>
            <Row label={t('ticketLines.price')} cents={ticket.priceCents} />
            <Row label={t('ticketLines.fee')} cents={ticket.feeUnitCents} />
            <Row label={t('ticketLines.total')} cents={ticket.buyerUnitCents} strong />
          </>
        ) : (
          <>
            <Row label={t('ticketLines.priceInc')} cents={ticket.priceCents} />
            <Row label={t('ticketLines.feeInc')} cents={ticket.feeUnitCents} />
            <Row label={t('ticketLines.center')} cents={ticket.centerUnitCents} strong />
          </>
        )}
      </dl>
      {ticket.maintenanceDeducted ? <p className="text-ink-soft">{t('ticketLines.maintenance')}</p> : null}
      {ticket.venue ? <p className="text-ink-soft">{t('ticketLines.venue', { venue: ticket.venue })}</p> : null}
      </div>
    </section>
  );
}
