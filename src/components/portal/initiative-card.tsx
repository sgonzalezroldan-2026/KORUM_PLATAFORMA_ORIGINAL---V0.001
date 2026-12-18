import { useFormatter, useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import { DelayedTooltip } from '@/components/ui/delayed-tooltip';
import { Icon } from '@/components/ui/icon';
import { Link } from '@/i18n/navigation';
import { CLOSING_FORMAT } from '@/lib/closing-format';
import { checkoutPath, initiativePath } from '@/lib/seo/portal-routes';
import type { InitiativeCardData } from '@/core/public/view-model';
import { ProgressBar } from './progress-bar';
import { useCategoryLabel } from './use-category-label';
import { useMoney } from './use-money';

export interface InitiativeCardProps {
  orgSlug: string;
  card: InitiativeCardData;
  /** Idioma del texto de la entidad si no es el de la página (`lang` del título). */
  contentLang?: string;
  /** Botón de compartir: lo gestiona quien pinta el listado (un único diálogo para todas las tarjetas). */
  shareButton?: ReactNode;
}

/** Texto del botón principal según el tipo de campaña: aportar, comprar entradas, comprar vales o, con los vales agotados, aportar «sin producto». */
export function ctaKey(card: Pick<InitiativeCardData, 'format' | 'voucher'>): 'contribute' | 'buyTickets' | 'buyVouchers' | 'noProduct' {
  if (card.voucher) return card.voucher.noProduct ? 'noProduct' : 'buyVouchers';
  return card.format === 'TICKETING' ? 'buyTickets' : 'contribute';
}

/**
 * ¿Se puede pagar desde la tarjeta o la ficha? Abierta y sin agotar o, con los vales agotados, si se ofrece «sin producto». Una campaña que superó su meta sigue
 * admitiendo aportaciones hasta su fecha (Sprint 5.17b, decisión 68).
 */
export function canPay(card: Pick<InitiativeCardData, 'achieved' | 'closed' | 'voucher' | 'surpassed'>): boolean {
  if (card.closed) return false;
  return !card.achieved || card.surpassed || card.voucher?.noProduct === true;
}

/**
 * Tarjeta de una iniciativa abierta (`FUNDRAISING`). Un único enlace por tarjeta (el título) abre la ficha; el botón de aportar es otro
 * enlace distinto, así que cada elemento interactivo tiene un nombre claro y ninguno está anidado dentro de otro.
 */
export function InitiativeCard({ orgSlug, card, contentLang, shareButton }: InitiativeCardProps) {
  const t = useTranslations('portal.card');
  const money = useMoney();
  const format = useFormatter();
  const ticketing = card.format === 'TICKETING';
  const voucher = card.voucher;
  const category = useCategoryLabel(contentLang)(card.category);
  const href = initiativePath(orgSlug, card.id);

  return (
    <article className="korum-card relative flex flex-col justify-between gap-4 overflow-hidden p-0! motion-safe:transition-shadow hover:shadow-md" data-testid="initiative-card" data-initiative-id={card.id}>
      <div className="flex flex-col gap-3">
        {card.coverFileId ? (
          // Imagen representativa de la campaña (Sprint 4.4c): decorativa (el título va justo debajo), reducida en el servidor y cargada al hacer scroll.
          // eslint-disable-next-line @next/next/no-img-element -- imagen pública servida por /api/files/public, ya reducida a 1.600 px
          <img src={`/api/files/public/${card.coverFileId}`} alt="" width={640} height={360} loading="lazy" decoding="async" className="h-32 w-full object-cover" data-testid="initiative-card-cover" />
        ) : null}
        <div className="flex flex-col gap-3 px-5 pt-5">
          {/* Tarjeta blanca de la propuesta C (Sprint 5.28): el banderín de la categoría, los distintivos y compartir arriba; el azul marino queda para las cifras. */}
          <div className="flex items-start justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span lang={category.lang} className="korum-flag">
                {category.text}
              </span>
              {card.matching ? (
                <DelayedTooltip content={t('matchingTip')}>
                  <span tabIndex={0} className="die-cut-sticker relative z-10 text-xs uppercase tracking-wide">
                    <Icon name="star" size={14} />
                    {t('matching')}
                  </span>
                </DelayedTooltip>
              ) : null}
              {voucher ? (
                <span className="font-corp inline-flex items-center gap-1.5 rounded-md border-[1.5px] border-varsity-navy px-2 py-0.5 text-xs font-extrabold uppercase tracking-wide tabular-nums text-varsity-navy" data-testid="voucher-price">
                  <Icon name="ticket" size={14} />
                  {t(voucher.feeMode === 'ADD' ? 'voucherPriceAdd' : 'voucherPrice', { price: money(voucher.priceCents) })}
                </span>
              ) : ticketing ? (
                <span className="font-corp inline-flex items-center gap-1.5 rounded-md border-[1.5px] border-varsity-navy px-2 py-0.5 text-xs font-extrabold uppercase tracking-wide tabular-nums text-varsity-navy">
                  <Icon name="ticket" size={14} />
                  {t('price', { price: money(card.ticketBuyerCents) })}
                </span>
              ) : card.zeroCommission ? (
                <span className="rounded-md bg-varsity-emerald px-2 py-0.5 text-xs font-extrabold text-white">{t('zeroCommission')}</span>
              ) : null}
              {card.socialReviewed ? (
                <span className="korum-stamp-badge text-xs" data-testid="card-social-reviewed">
                  {t('socialReviewed')}
                </span>
              ) : null}
            </div>
            <span className="relative z-10 shrink-0">{shareButton}</span>
          </div>

          <h3 lang={contentLang} className="font-corp text-lg font-extrabold leading-snug text-varsity-navy wrap-anywhere">
            <Link href={href} className="-my-2.5 inline-block rounded py-2.5 underline-offset-4 after:absolute after:inset-0 after:content-[''] hover:underline" aria-label={t('open', { title: card.title })}>
              {card.title}
            </Link>
          </h3>
          <p className="flex items-center gap-2 text-sm text-ink-soft">
            <Icon name="book" size={16} />
            <span lang={contentLang}>{t('stage', { stage: card.stage })}</span>
          </p>

          <div className="space-y-2">
            <div className="flex items-end justify-between gap-2 text-sm font-extrabold tabular-nums">
              {voucher ? (
                <>
                  <span className="text-varsity-navy">{voucher.capped ? t('vouchersSold', { sold: card.ticketsSold, max: voucher.units }) : t('vouchersSoldOpen', { sold: card.ticketsSold })}</span>
                  <span className="text-varsity-navy">{card.heldOnly ? t('vouchersHeld') : voucher.capped ? t('vouchersLeft', { count: voucher.available ?? 0 }) : t('vouchersTarget', { count: voucher.units })}</span>
                </>
              ) : ticketing ? (
                <>
                  <span className="text-varsity-navy">{t('ticketsSold', { sold: card.ticketsSold, max: card.ticketMax })}</span>
                  <span className="text-varsity-navy">{card.heldOnly ? t('ticketsHeld') : t('ticketsLeft', { count: card.ticketsAvailable })}</span>
                </>
              ) : (
                <>
                  <span className="font-corp text-base text-varsity-navy">{t('raisedOf', { raised: money(card.raisedCents), goal: money(card.goalCents) })}</span>
                  {card.surpassed ? (
                    <span className="text-emerald-900" data-testid="card-goal-surpassed">
                      {t('goalSurpassed')}
                    </span>
                  ) : (
                    <span className="font-corp text-xl text-varsity-navy">{t('percent', { pct: card.pct })}</span>
                  )}
                </>
              )}
            </div>
            <ProgressBar pct={card.pct} label={t('progress', { title: card.title })} />
            <div className="flex justify-between gap-2 text-sm text-ink tabular-nums">
              <span>
                <span aria-hidden="true">{'💛 '}</span>
                {t('contributions', { count: card.contributions })}
              </span>
              <span className="text-ink-soft">{card.achieved && !card.surpassed && !card.heldOnly ? t('completed') : card.lessThanADay ? t('lessThanADay') : t('daysLeft', { count: card.daysLeft })}</span>
            </div>
            {canPay(card) || card.heldOnly || card.paymentsClosed ? (
              <p className="flex items-start gap-2 text-sm text-ink-soft tabular-nums" data-testid="card-closes-at">
                <Icon name="clock" size={16} className="mt-0.5" />
                {t('closesAt', { when: format.dateTime(new Date(card.closesAtIso), CLOSING_FORMAT) })}
              </p>
            ) : null}
            {/* Entradas y vales no llevan frase de devolución (decisiones 83 y 105): solo las campañas y el aviso de la aportación «sin producto» (decisión 64). */}
            {!ticketing || voucher?.noProduct ? (
              <p className="flex items-start gap-2 text-sm font-bold text-emerald-900">
                <Icon name="shieldCheck" size={16} className="mt-0.5" />
                {t(voucher ? 'refundNoProduct' : 'refund')}
              </p>
            ) : null}
          </div>
        </div>
      </div>

      <div className="flex flex-col items-center gap-1 px-5 pb-4">
        {!canPay(card) ? (
          <p className="flex min-h-11 w-full items-center justify-center rounded-[var(--radius-control)] bg-emerald-50 px-3 text-center text-sm font-extrabold text-emerald-950 ring-1 ring-emerald-800/30">
            {card.paymentsClosed ? t('paymentsClosed') : card.heldOnly ? t('allHeld') : card.achieved ? (voucher ? t('vouchersSoldOut') : ticketing ? t('soldOut') : t('goalReached')) : t('closed')}
          </p>
        ) : (
          <Link href={checkoutPath(orgSlug, card.id)} prefetch={false} className="tactile-btn relative z-10 min-h-12! w-full text-base">
            <Icon name={voucher && !voucher.noProduct ? 'ticket' : ticketing && !voucher ? 'ticket' : 'heart'} size={20} />
            {t(ctaKey(card))}
            <Icon name="arrowRight" size={18} />
          </Link>
        )}
        <span aria-hidden="true" className="inline-flex min-h-9 items-center gap-1 text-sm font-bold text-varsity-navy underline underline-offset-4">
          {t('viewDetails')}
          <Icon name="arrowRight" size={14} />
        </span>
      </div>
    </article>
  );
}
