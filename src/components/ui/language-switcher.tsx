'use client';

import clsx from 'clsx';
import { useLocale, useTranslations } from 'next-intl';
import NextLink from 'next/link';
import { getPathname, usePathname } from '@/i18n/navigation';
import { LOCALES } from '@/i18n/routing';

/**
 * Selector de idioma. Conserva la ruta actual y es una lista de enlaces reales (los buscadores los siguen). Si hay dos selectores en la misma
 * página (cabecera y pie), el segundo recibe un `label` propio: dos regiones de navegación no pueden llamarse igual.
 */
export function LanguageSwitcher({ className, label, tone = 'light' }: { className?: string; label?: string; /** `dark`: sobre el fondo azul de la portería. `panel`: claro en la hoja «Más» del móvil y oscuro en el menú lateral del panel (desde 1024 px). */ tone?: 'light' | 'dark' | 'panel' }) {
  const t = useTranslations('languageSwitcher');
  const current = useLocale();
  const pathname = usePathname();

  return (
    <nav aria-label={label ?? t('label')} className={className}>
      {/* Botones juntos en una caja (propuesta C, Sprint 5.28): el idioma actual, relleno. */}
      <ul className={clsx('flex items-center rounded-[var(--radius-control)] border-[1.5px]', tone === 'dark' ? 'border-varsity-ivory/45' : tone === 'panel' ? 'border-varsity-navy lg:border-varsity-ivory/45' : 'border-varsity-navy')}>
        {LOCALES.map((code, index) => {
          const active = code === current;
          return (
            <li key={code}>
              {/*
                Enlace con la ruta ya resuelta: el castellano va sin prefijo (`/precios`), no como `/es/precios`, que redirigiría. Sin precarga: desde
                `/ca/...`, Next resuelve mal la precarga por segmentos de la URL sin prefijo del castellano y devolvía 404 en la consola.
                Cambiar de idioma es poco frecuente, así que no la necesita.
              */}
              <NextLink
                href={getPathname({ href: pathname, locale: code })}
                prefetch={false}
                lang={code}
                hrefLang={code}
                aria-current={active ? 'true' : undefined}
                className={clsx(
                  // Sin `overflow-hidden` en la caja, que recortaría el anillo de foco: las esquinas se redondean en el primero y el último.
                  'inline-flex min-h-11 min-w-11 items-center justify-center px-2.5 text-sm font-extrabold uppercase tracking-wide',
                  index === 0 && 'rounded-s-[0.5rem]',
                  index === LOCALES.length - 1 && 'rounded-e-[0.5rem]',
                  tone === 'dark'
                    ? active
                      ? 'bg-varsity-ivory text-varsity-navy'
                      : 'text-varsity-ivory hover:bg-varsity-ivory/10'
                    : tone === 'panel'
                      ? active
                        ? 'bg-varsity-navy text-varsity-ivory lg:bg-varsity-ivory lg:text-varsity-navy'
                        : 'bg-white text-varsity-navy hover:bg-varsity-sand lg:bg-transparent lg:text-varsity-ivory lg:hover:bg-varsity-ivory/10'
                    : active
                      ? 'bg-varsity-navy text-varsity-ivory'
                      : 'bg-white text-varsity-navy hover:bg-varsity-sand'
                )}
              >
                <span aria-hidden="true">{code}</span>
                {/* Nombre completo para lectores de pantalla y voz: contiene el texto visible (WCAG 2.5.3). */}
                <span className="sr-only">{`${code.toUpperCase()}, ${t(code)}`}</span>
              </NextLink>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
