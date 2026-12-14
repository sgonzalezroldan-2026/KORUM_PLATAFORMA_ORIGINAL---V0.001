import clsx from 'clsx';
import { useFormatter, useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import { DelayedTooltip } from '@/components/ui/delayed-tooltip';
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
    <article className="relative flex flex-col justify-between overflow-hidden rounded-3xl border border-patio-rule-strong bg-white shadow-sm motion-safe:transition-shadow hover:shadow-md" data-testid="initiative-card" data-initiative-id={card.id}>
      <div>
        {card.coverFileId ? (
          // Imagen representativa de la campaña (Sprint 4.4c): decorativa (el título va justo debajo), reducida en el servidor y cargada al hacer scroll.
          // eslint-disable-next-line @next/next/no-img-element -- imagen pública servida por /api/files/public, ya reducida a 1.600 px
          <img src={`/api/files/public/${card.coverFileId}`} alt="" width={640} height={360} loading="lazy" decoding="async" className="h-32 w-full object-cover" data-testid="initiative-card-cover" />
        ) : null}
        <div
          className={clsx(
            'flex min-h-36 flex-col justify-between gap-4 p-5',
            ticketing ? 'bg-gradient-to-br from-sky-100 via-indigo-50 to-amber-50' : 'bg-gradient-to-br from-amber-100 via-orange-50 to-sky-100'
          )}
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <span lang={category.lang} className="die-cut-sticker px-3! text-sm">
              {category.text}
            </span>
            <div className="flex items-center gap-2">
              {card.matching ? (
                <DelayedTooltip content={t('matchingTip')}>
                  <span tabIndex={0} className="die-cut-sticker relative z-10 px-3! text-sm">
                    <span aria-hidden="true">{'✨'}</span> {t('matching')}
                  </span>
                </DelayedTooltip>
              ) : null}
              {voucher ? (
                <span className="font-corp rounded-full bg-sky-800 px-3 py-1 text-sm font-extrabold tabular-nums text-white" data-testid="voucher-price">
                  <span aria-hidden="true">{'🧾 '}</span>
                  {t(voucher.feeMode === 'ADD' ? 'voucherPriceAdd' : 'voucherPrice', { price: money(voucher.priceCents) })}
                </span>
              ) : ticketing ? (
                <span className="font-corp rounded-full bg-sky-800 px-3 py-1 text-sm font-extrabold tabular-nums text-white">
                  <span aria-hidden="true">{'🎟️ '}</span>
                  {t('price', { price: money(card.ticketBuyerCents) })}
                </span>
              ) : card.zeroCommission ? (
                <span className="rounded-full bg-emerald-800 px-3 py-1 text-sm font-extrabold text-white">
                  <span aria-hidden="true">{'💚 '}</span>
                  {t('zeroCommission')}
                </span>
              ) : null}
              {card.socialReviewed ? (
                <span className="korum-stamp-badge text-xs" data-testid="card-social-reviewed">
                  <span aria-hidden="true">{'✅ '}</span>
                  {t('socialReviewed')}
                </span>
              ) : null}
              <span className="relative z-10">{shareButton}</span>
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm font-bold text-varsity-navy">
            <p>
              <span aria-hidden="true">{'🎒 '}</span>
              <span lang={contentLang}>{t('stage', { stage: card.stage })}</span>
            </p>
            <span aria-hidden="true" className="underline underline-offset-4">
              {`${t('viewDetails')} →`}
            </span>
          </div>
        </div>

        <div className="space-y-3 p-5 pb-3">
          <h3 lang={contentLang} className="font-joy text-lg font-bold leading-snug text-varsity-navy wrap-anywhere">
            <Link href={href} className="-my-2.5 inline-block rounded py-2.5 underline-offset-4 after:absolute after:inset-0 after:content-[''] hover:underline" aria-label={t('open', { title: card.title })}>
              {card.title}
            </Link>
          </h3>
          <div className="space-y-1.5">
            <div className="flex justify-between gap-2 text-sm font-extrabold tabular-nums">
              {voucher ? (
                <>
                  <span className="text-sky-900">{voucher.capped ? t('vouchersSold', { sold: card.ticketsSold, max: voucher.units }) : t('vouchersSoldOpen', { sold: card.ticketsSold })}</span>
                  <span className="text-varsity-navy">{card.heldOnly ? t('vouchersHeld') : voucher.capped ? t('vouchersLeft', { count: voucher.available ?? 0 }) : t('vouchersTarget', { count: voucher.units })}</span>
                </>
              ) : ticketing ? (
                <>
                  <span className="text-sky-900">{t('ticketsSold', { sold: card.ticketsSold, max: card.ticketMax })}</span>
                  <span className="text-varsity-navy">{card.heldOnly ? t('ticketsHeld') : t('ticketsLeft', { count: card.ticketsAvailable })}</span>
                </>
              ) : (
                <>
                  <span className="font-corp text-emerald-900">{t('raisedOf', { raised: money(card.raisedCents), goal: money(card.goalCents) })}</span>
                  {card.surpassed ? (
                    <span className="text-emerald-900" data-testid="card-goal-surpassed">
                      <span aria-hidden="true">{'🎉 '}</span>
                      {t('goalSurpassed')}
                    </span>
                  ) : (
                    <span className="text-varsity-navy">{t('percent', { pct: card.pct })}</span>
                  )}
                </>
              )}
            </div>
            <ProgressBar pct={card.pct} label={t('progress', { title: card.title })} tone={card.achieved ? 'emerald' : ticketing ? 'sky' : 'brand'} />
            <div className="flex justify-between gap-2 text-sm text-ink-soft tabular-nums">
              <span>
                <span aria-hidden="true">{'💛 '}</span>
                {t('contributions', { count: card.contributions })}
              </span>
              <span>{card.achieved && !card.surpassed && !card.heldOnly ? t('completed') : card.lessThanADay ? t('lessThanADay') : t('daysLeft', { count: card.daysLeft })}</span>
            </div>
            {canPay(card) || card.heldOnly || card.paymentsClosed ? (
              <p className="text-xs text-ink-soft tabular-nums" data-testid="card-closes-at">
                <span aria-hidden="true">{'⏰ '}</span>
                {t('closesAt', { when: format.dateTime(new Date(card.closesAtIso), CLOSING_FORMAT) })}
              </p>
            ) : null}
          </div>
        </div>
      </div>

      <div className="space-y-2 px-5 pb-5 pt-1">
        {/* Entradas y vales no llevan frase de devolución (decisiones 83 y 105): solo las campañas y el aviso de la aportación «sin producto» (decisión 64). */}
        {!ticketing || voucher?.noProduct ? (
          <p className="px-1 text-sm font-bold text-emerald-900">
            <span aria-hidden="true">{'🛡️ '}</span>
            {t(voucher ? 'refundNoProduct' : 'refund')}
          </p>
        ) : null}
        {!canPay(card) ? (
          <p className="flex min-h-11 items-center justify-center rounded-2xl bg-emerald-100 px-3 text-center font-joy text-sm font-bold text-emerald-950">
            {card.paymentsClosed ? t('paymentsClosed') : card.heldOnly ? t('allHeld') : card.achieved ? (voucher ? t('vouchersSoldOut') : ticketing ? t('soldOut') : t('goalReached')) : t('closed')}
          </p>
        ) : (
          <Link href={checkoutPath(orgSlug, card.id)} prefetch={false} className="tactile-btn relative z-10 w-full rounded-2xl! font-joy">
            <span aria-hidden="true">{voucher ? (voucher.noProduct ? '💛' : '🧾') : ticketing ? '🎟️' : '💛'}</span>
            {t(ctaKey(card))}
          </Link>
        )}
      </div>
    </article>
  );
}
