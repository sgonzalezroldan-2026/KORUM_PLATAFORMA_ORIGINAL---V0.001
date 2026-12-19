import { useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import { Icon } from '@/components/ui/icon';
import type { InitiativeDetailData } from '@/core/public/view-model';
import { Link } from '@/i18n/navigation';
import { portalPath } from '@/lib/seo/portal-routes';
import { ImageRemovalLink } from './image-removal-link';
import { ShareButton } from './share-button';
import type { ShareGroup } from './share-modal';
import { useCategoryLabel } from './use-category-label';

/** Distintivo sobre el bloque marino: borde y texto en oro, mayúsculas pequeñas (contraste 8:1). */
const CHIP = 'inline-flex min-h-7 items-center gap-1.5 rounded border-[1.5px] border-varsity-gold px-2.5 text-xs font-extrabold uppercase tracking-[0.06em] text-varsity-gold';

/**
 * Cabecera de la ficha (propuesta C, Sprint 5.28): bloque marino a sangre en el móvil con «Volver» y «Compartir», la imagen de la campaña si la tiene, el banderín de
 * la categoría y los distintivos, el título como único `h1` (en Plus Jakarta: es el nombre de una iniciativa, no una celebración) y los avisos del Matching 2x y de
 * la placa. El avance y el botón (`progress`) van justo después en el móvil y a la derecha en escritorio. El sello «Causa solidaria revisada por KORUM» lleva su
 * explicación al lado: revisado, nunca garantizado (auditoría antifraude del 5.18a3, H5).
 */
export function DetailHero({
  orgSlug,
  entityName,
  detail,
  shareUrl,
  groups,
  contentLang,
  progress
}: {
  orgSlug: string;
  entityName: string;
  detail: InitiativeDetailData;
  shareUrl: string;
  groups: ShareGroup[];
  contentLang?: string;
  progress: ReactNode;
}) {
  const t = useTranslations('portal');
  const { card } = detail;
  const category = useCategoryLabel(contentLang)(card.category);

  return (
    <section aria-labelledby="detail-title" className="-mx-4 -mt-6 bg-varsity-navy px-4 pt-2 pb-6 text-white md:mx-0 md:mt-0 md:rounded-[var(--radius-card)] md:px-8 md:pt-4 md:pb-8">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Link href={portalPath(orgSlug)} className="inline-flex min-h-11 items-center gap-2 font-extrabold text-white hover:text-varsity-gold">
          <Icon name="arrowLeft" />
          {t('detail.back')}
        </Link>
        <ShareButton target={{ title: card.title, entityName, url: shareUrl, groups, initiativeId: card.id }} onDark />
      </div>

      <div className="mt-4 grid gap-6 lg:grid-cols-12 lg:items-start">
        <div className="space-y-3.5 lg:col-span-7">
          {card.coverFileId ? (
            <div>
              {/* Imagen de la campaña (Sprint 4.4c): decorativa, el título va justo debajo; es la primera imagen de la página (carga con prioridad). En el móvil, más
                  baja: el avance y el botón tienen que verse sin bajar (R-01). */}
              {/* eslint-disable-next-line @next/next/no-img-element -- imagen pública servida por /api/files/public, ya reducida a 1.600 px */}
              <img src={`/api/files/public/${card.coverFileId}`} alt="" width={1200} height={675} fetchPriority="high" decoding="async" className="aspect-video max-h-40 w-full rounded-[var(--radius-control)] object-cover sm:max-h-72" data-testid="initiative-detail-cover" />
              <ImageRemovalLink orgSlug={orgSlug} about={card.title} onDark />
            </div>
          ) : null}
          <div className="-ms-4 flex flex-wrap items-center gap-2 md:-ms-8">
            <span lang={category.lang} className="korum-flag ps-4! md:ps-8!">
              {category.text}
            </span>
            {card.matching ? (
              <span className={CHIP}>
                <Icon name="star" size={13} strokeWidth={2.2} />
                {t('card.matching')}
              </span>
            ) : null}
            {card.zeroCommission ? <span className={CHIP}>{t('card.zeroCommission')}</span> : null}
          </div>
          <h1 id="detail-title" lang={contentLang} className="font-corp text-2xl leading-tight font-extrabold wrap-anywhere sm:text-[1.75rem]">
            {card.title}
          </h1>
          {card.socialReviewed ? (
            <div className="space-y-1.5">
              <span className="korum-stamp-badge border-emerald-300! text-sm text-emerald-200!" aria-describedby="social-reviewed-note" data-testid="detail-social-reviewed">
                {t('card.socialReviewed')}
              </span>
              <p id="social-reviewed-note" className="text-sm text-slate-300" data-testid="detail-social-reviewed-note">
                {t('detail.socialReviewedNote')}
              </p>
            </div>
          ) : null}
          {card.matching ? (
            <p className="flex items-start gap-2.5 text-sm leading-relaxed text-amber-100">
              <Icon name="star" className="mt-0.5 text-varsity-gold" />
              <span>{detail.matchingSponsorName ? t('detail.matchingBy', { sponsor: detail.matchingSponsorName }) : t('detail.matching')}</span>
            </p>
          ) : null}
          {detail.plaque ? (
            <p className="flex items-start gap-2.5 text-sm leading-relaxed text-slate-300">
              <Icon name="award" className="mt-0.5" />
              <span>{t('detail.plaque')}</span>
            </p>
          ) : null}
        </div>
        <div className="lg:col-span-5">{progress}</div>
      </div>
      <div aria-hidden="true" className="korum-gold-rule mt-6" />
    </section>
  );
}
