import clsx from 'clsx';
import { useTranslations } from 'next-intl';
import { Icon } from '@/components/ui/icon';
import type { IconName } from '@/components/ui/icon-paths';
import { Link } from '@/i18n/navigation';
import type { PortalSectionsShown } from '@/services/portal/portal-data';
import { achievementsPath, helpPath, ideasPath, portalPath, sponsorsPath } from '@/lib/seo/portal-routes';

export type PortalSection = 'initiatives' | 'ideas' | 'achievements' | 'sponsors' | 'help';

const SECTIONS: ReadonlyArray<{ id: PortalSection; icon: IconName; href: (orgSlug: string) => string }> = [
  { id: 'initiatives', icon: 'flag', href: portalPath },
  { id: 'ideas', icon: 'lightbulb', href: ideasPath },
  { id: 'achievements', icon: 'trophy', href: achievementsPath },
  { id: 'sponsors', icon: 'store', href: sponsorsPath },
  { id: 'help', icon: 'help', href: helpPath }
];

/**
 * Navegación entre los apartados del portal de la entidad (Entorno 1; propuesta C, Sprint 5.28): Iniciativas, Ideas, Logros, Comercios y Ayuda, con los
 * mismos nombres cortos en todas las pantallas. **Una sola región y una sola lista:** por debajo de 768 px es la barra fija de abajo (icono encima del
 * nombre, el apartado actual en oro con su raya) y desde 768 px, la fila de pestañas bajo la cabecera. Es de servidor y no lleva JavaScript. El apartado
 * actual no es un enlace y se marca con `aria-current`; cada apartado lleva `data-section`. «Logros» y «Comercios» solo salen si tienen algo que enseñar
 * (`loadPortalSections`, Sprint 5.25a, R-09), así que la barra tiene de 3 a 5 apartados; el actual sale siempre. Con la barra en pantalla, la página
 * reserva su alto abajo para que no tape el pie ni lo que tiene el foco (`.korum-bottom-bar` en `globals.css`).
 */
export function PortalNav({ orgSlug, current, shown }: { orgSlug: string; current: PortalSection; shown: PortalSectionsShown }) {
  const t = useTranslations('portal.nav');
  const sections = SECTIONS.filter((section) => section.id === current || (section.id !== 'achievements' && section.id !== 'sponsors') || shown[section.id]);

  return (
    <nav aria-label={t('label')} className="print:hidden max-md:mb-0!">
      <ul className="korum-bottom-bar md:flex md:flex-wrap md:gap-2 md:border-b md:border-varsity-line md:pb-2">
        {sections.map((section) => {
          const isCurrent = section.id === current;
          const content = (
            <>
              <Icon name={section.icon} size={22} className="md:size-[18px]" />
              <span className="whitespace-nowrap">{t(section.id)}</span>
            </>
          );
          const shape = clsx(
            // Móvil: icono encima del nombre, en toda la altura de la barra. Ordenador: pestaña con icono y nombre en fila.
            'relative flex min-h-13 min-w-11 flex-col items-center justify-center gap-1 rounded-lg px-1 text-xs md:min-h-11 md:flex-row md:gap-2 md:rounded-xl md:px-4 md:text-base',
            isCurrent
              ? 'font-extrabold text-varsity-gold before:absolute before:inset-x-[22%] before:-top-1.5 before:h-[3px] before:rounded-b before:bg-varsity-gold forced-colors:underline md:bg-white md:text-varsity-navy md:shadow-sm md:before:inset-x-3 md:before:top-auto md:before:-bottom-0.5 md:before:rounded-t md:before:rounded-b-none'
              : 'font-semibold text-slate-300 hover:text-white md:font-bold md:text-ink-soft md:hover:bg-white md:hover:text-varsity-navy'
          );
          return (
            <li key={section.id} className="flex-1 basis-auto md:flex-none" data-section={section.id}>
              {isCurrent ? (
                <span aria-current="page" className={shape}>
                  {content}
                </span>
              ) : (
                <Link href={section.href(orgSlug)} className={shape}>
                  {content}
                </Link>
              )}
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
