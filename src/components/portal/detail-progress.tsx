import { useTranslations } from 'next-intl';
import { CurrencyText } from '@/components/ui/currency-text';
import { Icon } from '@/components/ui/icon';
import type { IconName } from '@/components/ui/icon-paths';
import { ProgressRing } from '@/components/ui/progress-ring';
import type { InitiativeDetailData } from '@/core/public/view-model';
import { Link } from '@/i18n/navigation';
import { checkoutPath } from '@/lib/seo/portal-routes';
import { canPay, ctaKey } from './initiative-card';
import { StickyCta } from './sticky-cta';
import { VoucherStock } from './voucher-sections';
import { useMoney } from './use-money';

/**
 * Avance de la ficha sobre el bloque marino (propuesta C, Sprint 5.28): el anillo con el porcentaje, lo recaudado (o lo vendido) en grande, la meta, las
 * aportaciones y los días, y el botón de aportar. El botón va siempre en su sitio, dentro del bloque (también en escritorio y en pantallas bajas); cuando no se
 * ve, en el móvil aparece la barra fija de abajo (`StickyCta`), con la cifra y el mismo botón. Sin JavaScript propio: la ficha sigue siendo de servidor.
 */
export function DetailProgress({ orgSlug, detail, selfBoostShown }: { orgSlug: string; detail: InitiativeDetailData; selfBoostShown: boolean }) {
  const t = useTranslations('portal');
  const money = useMoney();
  const { card } = detail;
  const ticketing = card.format === 'TICKETING';
  const voucher = card.voucher;
  const checkoutHref = checkoutPath(orgSlug, card.id);
  const ctaIcon: IconName = voucher ? (voucher.noProduct ? 'heart' : 'receipt') : ticketing ? 'ticket' : 'heart';
  const ctaLabel = (
    <>
      <Icon name={ctaIcon} size={20} />
      {t(`detail.cta.${ctaKey(card)}`)}
    </>
  );
  // La barra fija lleva la cifra que importa a quien va a pagar: lo recaudado de la meta o el precio de una entrada o de un vale.
  const stickySummary = voucher ? (
    <strong className="block text-lg font-extrabold text-white">{t('card.voucherPrice', { price: money(voucher.priceCents) })}</strong>
  ) : ticketing ? (
    <strong className="block text-lg font-extrabold text-white">{t('card.price', { price: money(card.ticketBuyerCents) })}</strong>
  ) : (
    <>
      <CurrencyText cents={card.raisedCents} className="block text-lg font-extrabold text-white" />
      {t('detail.stickyOf', { goal: money(card.goalCents) })}
    </>
  );
  const status = card.achieved && !card.surpassed && !card.heldOnly ? t(selfBoostShown ? 'detail.goalMet' : 'detail.completedFull') : card.closed ? t(card.paymentsClosed ? 'card.paymentsClosed' : 'card.closed') : card.lessThanADay ? t('card.lessThanADay') : t('card.daysLeft', { count: card.daysLeft });

  return (
    <div className="space-y-4" data-testid="detail-progress-panel">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
        <ProgressRing pct={card.pct} label={t('card.progress', { title: card.title })} valueText={t('card.percent', { pct: card.pct })} />
        <div className="flex min-w-0 flex-1 basis-40 flex-col gap-1 tabular-nums">
          {voucher ? (
            <VoucherStock voucher={voucher} sold={card.ticketsSold} />
          ) : ticketing ? (
            <>
              <p className="text-xs font-extrabold uppercase tracking-[0.12em] text-varsity-gold">{t('detail.label.tickets')}</p>
              <p className="font-corp text-[1.75rem] leading-tight font-extrabold text-white">{t('detail.ticketsOf', { sold: card.ticketsSold, max: card.ticketMax })}</p>
              <p className="text-sm text-slate-300">
                {t('detail.ticketsAvailable', { count: card.ticketsAvailable })}{' ('}
                <CurrencyText cents={card.ticketBuyerCents} />
                {')'}
              </p>
            </>
          ) : (
            <>
              <p className="text-xs font-extrabold uppercase tracking-[0.12em] text-varsity-gold">{t('detail.label.raised')}</p>
              <CurrencyText cents={card.raisedCents} className="font-corp text-[1.75rem] leading-tight font-extrabold text-white wrap-anywhere" />
              <p className="text-sm text-slate-300" data-testid="detail-goal">
                {card.surpassed ? t('detail.goalSurpassed', { goal: money(card.goalCents) }) : selfBoostShown ? t('detail.goalPlain', { goal: money(card.goalCents) }) : t('detail.goal', { goal: money(card.goalCents), pct: card.pct })}
              </p>
            </>
          )}
          <p className="text-sm font-bold text-white">
            <span aria-hidden="true">{'💛 '}</span>
            {t('detail.contributionsDone', { count: card.contributions })}
          </p>
          {/* Con la bonificación del Auto-Impulso la barra enseña solo el dinero real (decisión 240) y no llega al 100 %: «Meta conseguida» (promotor, 2026-12-10). */}
          <p className="flex items-center gap-1.5 text-sm font-bold text-varsity-gold" data-testid="detail-status">
            <Icon name="clock" size={16} />
            {status}
          </p>
        </div>
      </div>

      {card.surpassed ? (
        <p className="rounded-[var(--radius-control)] border border-emerald-300/60 bg-white/10 p-3 text-sm text-slate-100" data-testid="detail-goal-surpassed">
          <strong className="font-joy text-base text-white">{`🎉 ${t('card.goalSurpassed')}`}</strong>{' '}
          {t('detail.surpassedNote')}
        </p>
      ) : null}
      {selfBoostShown ? (
        <p className="flex gap-2 rounded-[var(--radius-control)] bg-white/10 px-3 py-2 text-sm text-amber-100" data-testid="self-boost-note">
          <Icon name="award" className="mt-0.5 text-varsity-gold" />
          {t('detail.selfBoost')}
        </p>
      ) : null}

      {!canPay(card) ? (
        <p className="flex min-h-12 items-center justify-center rounded-[var(--radius-control)] bg-white/10 px-4 py-2 text-center font-extrabold text-white" data-testid="detail-closed">
          {card.heldOnly
            ? t('detail.allHeld')
            : voucher
              ? card.achieved
                ? t('detail.vouchersSoldOut')
                : t('detail.voucherSalesClosed')
              : card.achieved
                ? ticketing
                  ? t('detail.ticketsSoldOut')
                  : t(selfBoostShown ? 'detail.closedGoalMet' : 'detail.closed')
                : ticketing
                  ? t('detail.ticketSalesClosed')
                  : t('detail.contributionsClosed')}
        </p>
      ) : (
        <>
          <Link id="detail-main-cta" href={checkoutHref} prefetch={false} className="tactile-btn w-full gap-2 py-3.5! text-base" data-testid="detail-cta">
            {ctaLabel}
          </Link>
          <StickyCta watchId="detail-main-cta" href={checkoutHref} summary={stickySummary}>
            {ctaLabel}
          </StickyCta>
        </>
      )}
    </div>
  );
}
