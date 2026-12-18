import { useFormatter, useTranslations } from 'next-intl';
import { CurrencyText } from '@/components/ui/currency-text';
import { ImageRemovalLink } from './image-removal-link';
import type { InitiativeDetailData } from '@/core/public/view-model';
import { Link } from '@/i18n/navigation';
import { checkoutPath, portalPath } from '@/lib/seo/portal-routes';
import { CourseChallengeCard } from './course-challenge-card';
import { HiddenBreakdownNotice, PublicBreakdown, TicketDetails } from './detail-sections';
import { canPay, ctaKey } from './initiative-card';
import { CLOSING_FORMAT, CLOSING_TIME_FORMAT } from '@/lib/closing-format';
import { PAYMENTS_CLOSE_MINUTES_BEFORE } from '@/core/checkout/payment-cutoff';
import { VoucherDetails, VoucherStock } from './voucher-sections';
import { ProgressBar } from './progress-bar';
import { ShareButton } from './share-button';
import { StickyCta } from './sticky-cta';
import type { ShareGroup } from './share-modal';
import { useCategoryLabel } from './use-category-label';
import { useMoney } from './use-money';

export interface InitiativeDetailProps {
  orgSlug: string;
  entityName: string;
  vertical: string;
  detail: InitiativeDetailData;
  /** URL absoluta y canónica de esta ficha (la que se comparte). */
  shareUrl: string;
  groups: ShareGroup[];
  contentLang?: string;
  /** Si el Super-Admin decidió mostrar que la plataforma KORUM ayudó a conseguir la meta (Sprint 5.2); sin importe. */
  selfBoostShown?: boolean;
  /** Grupo con el que se llegó (`?grupo=`), ya abierto en la tarjeta del reto; nunca texto de la URL. */
  challengeGroup?: string | null;
}

/**
 * Ficha de una iniciativa (`id="fview-detail"`). Dos columnas en escritorio y **una sola en móvil** (`.mobile-stack`, QA-F06). Sin la barra de 6
 * estados de la entidad: solo la hucha de la iniciativa y la fecha límite (QA-F03). El reto por curso y la placa son bloques independientes.
 *
 * Orden en el móvil (Sprint 5.25a, R-01): título, avance y días, el botón, el reto, la hucha y la fecha, el desglose y, al final, la descripción. Es el orden del
 * HTML (el de lectura y el del teclado); en escritorio la columna de la derecha reúne del avance al desglose y la izquierda, el título y la descripción. Al bajar,
 * el botón queda fijo abajo en el móvil (`StickyCta`).
 *
 * Entradas y vales (Sprint 5.15, decisiones 83 y 105): sin frase de devolución (sus condiciones las acepta quien compra, con la casilla del pago), sin
 * «Independencia total de proveedores» y con «Venta hasta el…» en lugar de la fecha límite. La aportación «sin producto» conserva su aviso (decisión 64).
 */
export function InitiativeDetail({ orgSlug, entityName, vertical, detail, shareUrl, groups, contentLang, selfBoostShown = false, challengeGroup = null }: InitiativeDetailProps) {
  const t = useTranslations('portal');
  const format = useFormatter();
  const money = useMoney();
  const { card } = detail;
  const ticketing = card.format === 'TICKETING';
  const voucher = card.voucher;
  const category = useCategoryLabel(contentLang)(card.category);
  // La hora va siempre junto a la fecha, con la hora de España (Sprint 5.17b, decisión 79).
  const deadline = `${format.dateTime(new Date(detail.closesAtIso), CLOSING_FORMAT)} (${t('detail.vault.spanishTime')})`;
  const paymentsClose = format.dateTime(new Date(detail.paymentsCloseAtIso), CLOSING_TIME_FORMAT);

  const checkoutHref = checkoutPath(orgSlug, card.id);
  const ctaIcon = voucher ? (voucher.noProduct ? '💛' : '🧾') : ticketing ? '🎟️' : '💛';
  const ctaLabel = (
    <>
      <span aria-hidden="true">{ctaIcon}</span>
      {t(`detail.cta.${ctaKey(card)}`)}
    </>
  );

  return (
    <article id="fview-detail" className="space-y-6 max-lg:pb-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Link href={portalPath(orgSlug)} className="inline-flex min-h-11 items-center rounded-xl border-2 border-patio-rule-strong bg-white px-4 font-extrabold text-varsity-navy hover:bg-patio-cream">
          <span aria-hidden="true">{'← '}</span>
          {t('detail.back')}
        </Link>
        <ShareButton target={{ title: card.title, entityName, url: shareUrl, groups, initiativeId: card.id }} />
      </div>

      {/* Móvil: una columna en el orden del HTML. Escritorio: el título y la descripción a la izquierda; del avance al desglose, a la derecha (fila flexible
          debajo del título para que la descripción no quede separada de él). */}
      <div className="mobile-stack grid gap-6 lg:grid-cols-12 lg:grid-rows-[auto_1fr]">
        <div className="overflow-hidden rounded-3xl border border-patio-rule-strong bg-white lg:col-span-7 lg:col-start-1 lg:row-start-1">
          {card.coverFileId ? (
            // Imagen representativa de la campaña (Sprint 4.4c): decorativa, el título va justo debajo; es la primera imagen de la página (carga con prioridad).
            // En el móvil, más baja: el avance y el botón tienen que verse sin bajar (R-01).
            // eslint-disable-next-line @next/next/no-img-element -- imagen pública servida por /api/files/public, ya reducida a 1.600 px
            <img src={`/api/files/public/${card.coverFileId}`} alt="" width={1200} height={675} fetchPriority="high" decoding="async" className="aspect-video max-h-40 w-full object-cover sm:max-h-80" data-testid="initiative-detail-cover" />
          ) : null}
          {card.coverFileId ? (
            <div className="px-6 pt-2">
              <ImageRemovalLink orgSlug={orgSlug} about={card.title} />
            </div>
          ) : null}
          <div className="space-y-3 p-5 sm:p-6">
            <div className="flex flex-wrap gap-2">
              <span lang={category.lang} className="rounded-full bg-amber-100 px-3 py-0.5 text-sm font-bold text-amber-950">
                {category.text}
              </span>
              {card.zeroCommission ? <span className="rounded-full bg-emerald-800 px-3 py-0.5 text-sm font-bold text-white">{`💚 ${t('card.zeroCommission')}`}</span> : null}
              {card.socialReviewed ? (
                <span className="korum-stamp-badge text-sm" aria-describedby="social-reviewed-note" data-testid="detail-social-reviewed">
                  <span aria-hidden="true">{'✅ '}</span>
                  {t('card.socialReviewed')}
                </span>
              ) : null}
              {detail.plaque ? <span className="rounded-full bg-sky-100 px-3 py-0.5 text-sm font-bold text-sky-950">{`🏅 ${t('detail.plaque')}`}</span> : null}
              {card.matching ? <span className="die-cut-sticker px-3! text-sm">{`✨ ${t('card.matching')}`}</span> : null}
            </div>
            {/* Qué significa el sello y quién responde (auditoría antifraude del 5.18a3, H5): revisado, nunca garantizado. */}
            {card.socialReviewed ? (
              <p id="social-reviewed-note" className="text-sm text-ink-soft" data-testid="detail-social-reviewed-note">
                {t('detail.socialReviewedNote')}
              </p>
            ) : null}
            <h1 lang={contentLang} className="font-joy text-2xl font-bold text-varsity-navy wrap-anywhere">
              {card.title}
            </h1>
            {card.matching ? (
              <p className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm font-semibold text-amber-950">
                {detail.matchingSponsorName ? t('detail.matchingBy', { sponsor: detail.matchingSponsorName }) : t('detail.matching')}
              </p>
            ) : null}
          </div>
        </div>

        <div className="space-y-6 lg:col-span-5 lg:col-start-8 lg:row-span-2 lg:row-start-1">
          <div className="korum-trust-vault space-y-4 p-5 sm:p-6" data-testid="detail-progress-panel">
            {voucher ? (
              <VoucherStock voucher={voucher} sold={card.ticketsSold} />
            ) : ticketing ? (
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="font-joy text-2xl font-bold text-sky-900 tabular-nums">
                  <span aria-hidden="true">{'🎟️ '}</span>
                  {t('detail.ticketsOf', { sold: card.ticketsSold, max: card.ticketMax })}
                </span>
                <span className="text-sm font-bold text-ink-soft">
                  {t('detail.ticketsAvailable', { count: card.ticketsAvailable })}{' ('}
                  <CurrencyText cents={card.ticketBuyerCents} />
                  {')'}
                </span>
              </div>
            ) : (
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <CurrencyText cents={card.raisedCents} className="font-joy text-2xl font-bold text-emerald-800" />
                <span className="font-corp text-sm font-bold tabular-nums text-ink-soft" data-testid="detail-goal">{card.surpassed ? t('detail.goalSurpassed', { goal: money(card.goalCents) }) : selfBoostShown ? t('detail.goalPlain', { goal: money(card.goalCents) }) : t('detail.goal', { goal: money(card.goalCents), pct: card.pct })}</span>
              </div>
            )}
            {card.surpassed ? (
              <p className="rounded-xl border-2 border-varsity-emerald bg-emerald-50 p-3 text-sm text-emerald-950" data-testid="detail-goal-surpassed">
                <strong className="font-joy text-base">{`🎉 ${t('card.goalSurpassed')}`}</strong>{' '}
                {t('detail.surpassedNote')}
              </p>
            ) : null}
            <ProgressBar pct={card.pct} label={t('card.progress', { title: card.title })} size="lg" tone={card.achieved ? 'emerald' : 'brand'} />
            {selfBoostShown ? (
              <p className="rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-950" data-testid="self-boost-note">
                <span aria-hidden="true">{'💎 '}</span>
                {t('detail.selfBoost')}
              </p>
            ) : null}
            <div className="flex flex-wrap justify-between gap-2 text-sm text-ink-soft">
              <span>
                <span aria-hidden="true">{'💛 '}</span>
                {t('detail.contributionsDone', { count: card.contributions })}
              </span>
              {/* Con la bonificación del Auto-Impulso la barra enseña solo el dinero real (decisión 240) y no llega al 100 %: «Meta conseguida» (promotor, 2026-12-10). */}
              <span data-testid="detail-status">
                <span aria-hidden="true">{'⏳ '}</span>
                {card.achieved && !card.surpassed && !card.heldOnly ? t(selfBoostShown ? 'detail.goalMet' : 'detail.completedFull') : card.closed ? t(card.paymentsClosed ? 'card.paymentsClosed' : 'card.closed') : card.lessThanADay ? t('card.lessThanADay') : t('card.daysLeft', { count: card.daysLeft })}
              </span>
            </div>

            {!canPay(card) ? (
              <p className="flex min-h-12 items-center justify-center rounded-2xl bg-emerald-100 px-4 text-center font-joy font-bold text-emerald-950" data-testid="detail-closed">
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
                <Link id="detail-main-cta" href={checkoutHref} prefetch={false} className="tactile-btn w-full rounded-2xl! py-4! font-joy text-base" data-testid="detail-cta">
                  {ctaLabel}
                </Link>
                <StickyCta watchId="detail-main-cta" href={checkoutHref}>
                  {ctaLabel}
                </StickyCta>
              </>
            )}
          </div>

          {detail.challenge.enabled ? <CourseChallengeCard key={challengeGroup ?? ''} lines={detail.challenge.lines} rewardText={detail.challenge.rewardText} target={detail.challenge.target} vertical={vertical} closed={card.closed} initialGroup={challengeGroup} /> : null}

          <div className="korum-trust-vault space-y-2 px-5 py-3.5" data-testid="detail-vault">
            <p className="flex flex-wrap items-center gap-2 font-extrabold text-varsity-navy">
              <span aria-hidden="true">{'🛡️'}</span>
              <span>{`${t('detail.vault.label')}:`}</span>
              <code className="rounded border border-patio-rule-strong bg-slate-100 px-2 py-0.5 font-mono font-extrabold" data-testid="wallet-escrow-id">
                {detail.walletEscrowId}
              </code>
            </p>
            {!ticketing || voucher?.noProduct ? (
              <div className="flex flex-wrap gap-2">
                <span className="rounded-full border border-emerald-700 bg-emerald-50 px-2.5 py-0.5 text-sm font-extrabold text-emerald-900">
                  <span aria-hidden="true">{'🔒 '}</span>
                  {t(voucher ? 'detail.vault.refundNoProduct' : 'detail.vault.refund')}
                </span>
                {ticketing ? null : <span className="rounded-full border border-amber-600 bg-amber-50 px-2.5 py-0.5 text-sm font-bold text-amber-950">{t('detail.vault.independence')}</span>}
              </div>
            ) : null}
            <p className="font-bold text-ink-soft">
              <span aria-hidden="true">{'📅 '}</span>
              {ticketing ? (
                t.rich('detail.vault.saleUntil', { date: deadline, strong: (chunks) => <strong className="text-varsity-navy">{chunks}</strong> })
              ) : (
                <>
                  {`${t('detail.vault.deadline')}: `}
                  <strong className="text-varsity-navy">{deadline}</strong>
                </>
              )}
            </p>
            {canPay(card) || card.heldOnly || card.paymentsClosed ? (
              <p className="text-sm text-ink-soft" data-testid="payments-close-note">
                <span aria-hidden="true">{'⏰ '}</span>
                {t(card.paymentsClosed ? 'detail.vault.paymentsClosed' : 'detail.vault.paymentsClose', { minutes: PAYMENTS_CLOSE_MINUTES_BEFORE, time: paymentsClose })}
              </p>
            ) : null}
          </div>

          {voucher || (ticketing && detail.ticket) || detail.breakdown.kind === 'shown' || detail.breakdown.kind === 'hidden' ? (
            <div className="korum-trust-vault space-y-4 p-5 sm:p-6">
              {voucher ? <VoucherDetails voucher={voucher} /> : null}
              {ticketing && detail.ticket ? <TicketDetails ticket={detail.ticket} /> : null}
              {detail.breakdown.kind === 'shown' ? <PublicBreakdown breakdown={detail.breakdown.data} surplus={detail.surplus} /> : null}
              {detail.breakdown.kind === 'hidden' ? <HiddenBreakdownNotice goalCents={card.goalCents} /> : null}
            </div>
          ) : null}
        </div>

        <section aria-labelledby="detail-about" className="space-y-2 rounded-3xl border border-patio-rule-strong bg-white p-5 sm:p-6 lg:col-span-7 lg:col-start-1 lg:row-start-2 lg:self-start">
          <h2 id="detail-about" className="font-joy text-lg font-bold text-varsity-navy">
            {t('detail.about')}
          </h2>
          <p lang={contentLang} className="whitespace-pre-line leading-relaxed text-ink wrap-anywhere">
            {detail.description}
          </p>
        </section>
      </div>
    </article>
  );
}
