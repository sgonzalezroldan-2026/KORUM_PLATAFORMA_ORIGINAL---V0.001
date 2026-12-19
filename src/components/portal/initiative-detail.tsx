import { useFormatter, useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import { Icon } from '@/components/ui/icon';
import type { InitiativeDetailData } from '@/core/public/view-model';
import { CLOSING_FORMAT, CLOSING_TIME_FORMAT } from '@/lib/closing-format';
import { PAYMENTS_CLOSE_MINUTES_BEFORE } from '@/core/checkout/payment-cutoff';
import { CourseChallengeCard } from './course-challenge-card';
import { HiddenBreakdownNotice, PublicBreakdown, TicketDetails } from './detail-sections';
import { DetailHero } from './detail-hero';
import { DetailProgress } from './detail-progress';
import { canPay } from './initiative-card';
import type { ShareGroup } from './share-modal';
import { VoucherDetails } from './voucher-sections';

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

/** Línea de la hucha: icono de línea y texto, con el color del aviso. */
function VaultLine({ icon, tone = 'text-ink-soft', children, testId }: { icon: 'lock' | 'calendar' | 'clock' | 'info'; tone?: string; children: ReactNode; testId?: string }) {
  return (
    <p className={`flex items-start gap-2.5 text-sm leading-relaxed ${tone}`} data-testid={testId}>
      <Icon name={icon} className="mt-0.5" />
      <span>{children}</span>
    </p>
  );
}

/**
 * Ficha de una iniciativa (`id="fview-detail"`; propuesta C, Sprint 5.28). Arriba, el bloque marino con el título, el anillo de avance y el botón de aportar; debajo,
 * tarjetas blancas. Sin la barra de 6 estados de la entidad: solo la hucha de la iniciativa y la fecha límite (QA-F03). El reto por curso y la placa son bloques
 * independientes. Componente de servidor: el único JavaScript es el de la barra fija, el reto y compartir.
 *
 * Orden en el móvil (Sprint 5.25a, R-01): título, avance y días, el botón, el reto, la hucha y la fecha, el desglose y, al final, la descripción. Es el orden del
 * HTML (el de lectura y el del teclado); en escritorio, bajo el bloque marino, la columna de la derecha reúne el reto, la hucha y el desglose, y la izquierda, la
 * descripción. Al bajar, el botón queda fijo abajo en el móvil (`StickyCta`). La ficha no lleva la barra inferior del portal: abajo va la de aportar.
 *
 * Entradas y vales (Sprint 5.15, decisiones 83 y 105): sin frase de devolución (sus condiciones las acepta quien compra, con la casilla del pago), sin
 * «Independencia total de proveedores» y con «Venta hasta el…» en lugar de la fecha límite. La aportación «sin producto» conserva su aviso (decisión 64).
 */
export function InitiativeDetail({ orgSlug, entityName, vertical, detail, shareUrl, groups, contentLang, selfBoostShown = false, challengeGroup = null }: InitiativeDetailProps) {
  const t = useTranslations('portal');
  const format = useFormatter();
  const { card } = detail;
  const ticketing = card.format === 'TICKETING';
  const voucher = card.voucher;
  // La hora va siempre junto a la fecha, con la hora de España (Sprint 5.17b, decisión 79).
  const deadline = `${format.dateTime(new Date(detail.closesAtIso), CLOSING_FORMAT)} (${t('detail.vault.spanishTime')})`;
  const paymentsClose = format.dateTime(new Date(detail.paymentsCloseAtIso), CLOSING_TIME_FORMAT);
  const hasFigures = Boolean(voucher) || (ticketing && detail.ticket !== null) || detail.breakdown.kind === 'shown' || detail.breakdown.kind === 'hidden';

  return (
    <article id="fview-detail" className="space-y-6 max-lg:pb-4">
      <DetailHero
        orgSlug={orgSlug}
        entityName={entityName}
        detail={detail}
        shareUrl={shareUrl}
        groups={groups}
        contentLang={contentLang}
        progress={<DetailProgress orgSlug={orgSlug} detail={detail} selfBoostShown={selfBoostShown} />}
      />

      {/* Móvil: una columna en el orden del HTML. Escritorio: la descripción a la izquierda y el reto, la hucha y el desglose a la derecha. */}
      <div className="mobile-stack grid gap-6 lg:grid-cols-12">
        <div className="space-y-6 lg:col-span-5 lg:col-start-8 lg:row-start-1">
          {detail.challenge.enabled ? <CourseChallengeCard key={challengeGroup ?? ''} lines={detail.challenge.lines} rewardText={detail.challenge.rewardText} target={detail.challenge.target} vertical={vertical} closed={card.closed} initialGroup={challengeGroup} /> : null}

          <section aria-labelledby="detail-vault-title" className="korum-card space-y-2.5" data-testid="detail-vault">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 id="detail-vault-title" className="flex items-center gap-2 text-xs font-extrabold uppercase tracking-[0.12em] text-amber-900">
                <Icon name="shieldCheck" />
                {t('detail.vault.label')}
              </h2>
              <code className="rounded-md bg-varsity-navy px-2.5 py-1 font-mono text-sm font-bold text-white" data-testid="wallet-escrow-id">
                {detail.walletEscrowId}
              </code>
            </div>
            {!ticketing || voucher?.noProduct ? (
              <VaultLine icon="lock" tone="font-bold text-varsity-emerald">
                {t(voucher ? 'detail.vault.refundNoProduct' : 'detail.vault.refund')}
              </VaultLine>
            ) : null}
            <VaultLine icon="calendar" tone="text-ink">
              {ticketing ? (
                t.rich('detail.vault.saleUntil', { date: deadline, strong: (chunks) => <strong className="font-extrabold text-varsity-navy">{chunks}</strong> })
              ) : (
                <>
                  {`${t('detail.vault.deadline')}: `}
                  <strong className="font-extrabold text-varsity-navy">{deadline}</strong>
                </>
              )}
            </VaultLine>
            {canPay(card) || card.heldOnly || card.paymentsClosed ? (
              <VaultLine icon="clock" testId="payments-close-note">
                {t(card.paymentsClosed ? 'detail.vault.paymentsClosed' : 'detail.vault.paymentsClose', { minutes: PAYMENTS_CLOSE_MINUTES_BEFORE, time: paymentsClose })}
              </VaultLine>
            ) : null}
            {ticketing ? null : <VaultLine icon="info">{t('detail.vault.independence')}</VaultLine>}
          </section>

          {hasFigures ? (
            <div className="korum-card overflow-hidden p-0!">
              {voucher ? <VoucherDetails voucher={voucher} /> : null}
              {ticketing && detail.ticket ? <TicketDetails ticket={detail.ticket} /> : null}
              {detail.breakdown.kind === 'shown' ? <PublicBreakdown breakdown={detail.breakdown.data} surplus={detail.surplus} /> : null}
              {detail.breakdown.kind === 'hidden' ? <HiddenBreakdownNotice goalCents={card.goalCents} /> : null}
            </div>
          ) : null}
        </div>

        <section aria-labelledby="detail-about" className="korum-card space-y-2 lg:col-span-7 lg:col-start-1 lg:row-start-1 lg:self-start">
          <h2 id="detail-about" className="font-corp text-xl font-extrabold text-varsity-navy">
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
