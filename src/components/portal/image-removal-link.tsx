import { useLocale, useTranslations } from 'next-intl';
import { clipText } from '@/core/support/support-text';
import { localizedPath } from '@/lib/seo/marketing-routes';
import { helpPath } from '@/lib/seo/portal-routes';
import type { Locale } from '@/i18n/routing';

/**
 * «Pedir que se retire esta imagen» (Sprint 5.24a, `L-008`): lleva a la ayuda de la entidad con la petición ya elegida y de qué imagen se trata. Es un enlace
 * normal (carga la página entera) para que el formulario lea la dirección al abrirse.
 */
export function ImageRemovalLink({ orgSlug, about, onDark = false }: { orgSlug: string; about: string; onDark?: boolean }) {
  const t = useTranslations('portal.imageRemoval');
  const locale = useLocale() as Locale;
  const href = `${localizedPath(locale, helpPath(orgSlug))}?tema=imagen&de=${encodeURIComponent(clipText(about, 120))}#support-title`;
  return (
    <a href={href} rel="nofollow" className={`inline-flex min-h-11 w-fit items-center text-sm font-semibold underline underline-offset-4 ${onDark ? 'text-varsity-ivory' : 'text-ink-soft'}`}>
      {t('link')}
      <span className="sr-only">{t('about', { name: about })}</span>
    </a>
  );
}
