import { useLocale, useTranslations } from 'next-intl';
import { Icon } from '@/components/ui/icon';
import { formatCents, type MoneyLocale } from '@/core/finance/money';
import { Link } from '@/i18n/navigation';
import { isLocale } from '@/i18n/routing';
import { achievementsPath } from '@/lib/seo/portal-routes';
import type { VisibleHuchaMode } from '@/core/public/catalog';
import { EntityCrest, heroBackground } from './entity-crest';
import { HuchaPill } from './hucha-pill';
import { ImageRemovalLink } from './image-removal-link';
import { Laurels } from './laurels';

export interface PortalHeroProps {
  orgSlug: string;
  name: string;
  vertical: 'SCHOOL' | 'SPORTS_CLUB' | 'CULTURAL';
  /** Color de acento de la entidad (`#RRGGBB`): se valida antes de pintarlo. */
  accent: string;
  /** Logotipo y portada públicos de la entidad (`/api/files/public/{id}`), si los ha subido (Sprint 4.2e). */
  logoSrc?: string | null;
  bannerSrc?: string | null;
  /** Idioma en el que la entidad escribe su nombre, si no es el de la página. */
  contentLang?: string;
  huchaMode: VisibleHuchaMode | null;
  impact: { academicYear: string; raisedCents: number; achievementsCount: number };
}

/**
 * Cabecera de la comunidad (`id="school-hero-header"`; propuesta C, Sprint 5.28): bloque marino a sangre en el móvil, con el escudo de la entidad dentro de
 * su laurel, el tipo de entidad, su nombre como único `h1` (en Fredoka: es su portada), su lema, el doble filete dorado y el marcador del curso con lo
 * sumado (en Plus Jakarta y `tabular-nums`, nunca en Fredoka). Debajo, los logros y Mi Hucha como botones, y la promesa de custodia en lenguaje llano (el
 * dinero queda retenido en Paycomet; nunca «banco» ni «escrow»). Conserva el color de la entidad como brillo y filo inferior y, si la tiene, su portada
 * bajo un velo azul marino que mantiene el texto blanco por encima de 4.5:1.
 */
export function PortalHero({ orgSlug, name, vertical, accent, logoSrc = null, bannerSrc = null, contentLang, huchaMode, impact }: PortalHeroProps) {
  const t = useTranslations('portal');
  const current = useLocale();
  const locale: MoneyLocale = isLocale(current) ? current : 'es';
  const showImpact = impact.raisedCents > 0 || impact.achievementsCount > 0;
  const outline = 'inline-flex min-h-11 flex-1 basis-40 flex-wrap items-center justify-center gap-x-2 gap-y-1 rounded-[var(--radius-control)] border-[1.5px] border-white/45 px-3 py-1.5 text-center text-sm font-extrabold text-white hover:bg-white/10';

  return (
    <section
      id="school-hero-header"
      aria-labelledby="portal-name"
      className="relative -mx-4 -mt-6 overflow-hidden bg-varsity-navy px-4 pt-2 pb-6 text-white md:mx-0 md:mt-0 md:rounded-[var(--radius-card)] md:px-8 md:pt-4 md:pb-8"
      style={heroBackground(accent, bannerSrc)}
    >
      <div className="mx-auto flex max-w-3xl flex-col items-center gap-3.5 text-center">
        {/* Escudo dentro de su laurel: la corona se recorta por abajo para que el nombre quede cerca, como en la lámina. */}
        <div className="relative h-[8.5rem] w-[10.5rem]">
          <div className="absolute inset-x-0 top-0">
            <Laurels size={168} />
          </div>
          <div className="absolute top-[2.125rem] left-1/2 -translate-x-1/2">
            <EntityCrest name={name} logoSrc={logoSrc} />
          </div>
        </div>
        <p className="text-xs font-extrabold uppercase tracking-[0.12em] text-varsity-gold">{t(`hero.kind.${vertical}`)}</p>
        <h1 id="portal-name" lang={contentLang} className="font-joy text-[2rem] leading-tight font-semibold wrap-anywhere">
          {name}
        </h1>
        <p className="max-w-sm text-base text-slate-200">{t(`hero.tagline.${vertical}`)}</p>
        <div aria-hidden="true" className="korum-gold-rule w-full" />

        {/* Sin nada sumado ni logrado todavía, el marcador no dice nada: se quita y las iniciativas suben (Sprint 5.25a, R-09). */}
        {showImpact ? (
          <div className="flex w-full flex-col gap-1.5 rounded-[0.875rem] border border-white/20 bg-varsity-navy-deep p-4" data-testid="portal-impact">
            <p className="text-xs font-extrabold uppercase tracking-[0.12em] text-varsity-gold">{t(`impact.label.${vertical}`, { year: impact.academicYear })}</p>
            <p className="font-corp text-[2.5rem] leading-tight font-extrabold tabular-nums wrap-anywhere">{formatCents(impact.raisedCents, locale)}</p>
            <p className="text-sm text-slate-300">{t(`impact.raisedBy.${vertical}`)}</p>
          </div>
        ) : null}

        {impact.achievementsCount > 0 || huchaMode ? (
          <div className="flex w-full flex-wrap gap-2">
            {impact.achievementsCount > 0 ? (
              <Link href={achievementsPath(orgSlug)} className={outline}>
                <Icon name="trophy" className="text-varsity-gold" />
                {t('impact.achievements', { count: impact.achievementsCount })}
              </Link>
            ) : null}
            {huchaMode ? <HuchaPill mode={huchaMode} orgSlug={orgSlug} className={outline} /> : null}
          </div>
        ) : null}

        <p className="flex items-start gap-2 text-start text-sm leading-snug font-semibold text-emerald-200">
          <Icon name="lock" size={16} className="mt-0.5" />
          <span>{`${t('hero.vault')}. ${t('impact.refund')}.`}</span>
        </p>
      </div>
      {bannerSrc ? (
        <div className="mt-2 flex justify-end">
          <ImageRemovalLink orgSlug={orgSlug} about={name} onDark />
        </div>
      ) : null}
    </section>
  );
}
