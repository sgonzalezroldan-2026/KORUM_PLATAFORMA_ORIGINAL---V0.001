'use client';

import { useLocale, useTranslations } from 'next-intl';
import NextLink from 'next/link';
import { useEffect, useRef, type FocusEvent, type KeyboardEvent } from 'react';
import { getPathname, usePathname } from '@/i18n/navigation';
import { LOCALES } from '@/i18n/routing';
import { Icon } from './icon';

/**
 * Idioma desplegable de la cabecera (propuesta C, Sprint 5.28): un botón con el globo y el idioma actual que abre la lista de los tres. Es un
 * `<details>` nativo, así que abre y cierra sin JavaScript; lo poco que se añade es lo que el desplegable nativo no hace solo: cerrarse con Escape
 * (devolviendo el foco al botón), al pulsar fuera y cuando el foco sale de él. Los idiomas son enlaces reales que están en el HTML aunque el desplegable
 * esté cerrado (los buscadores los siguen) y conservan la ruta, como `LanguageSwitcher`, que sigue en el pie con los tres botones a la vista (Regla 03 §7).
 * `label` solo para una segunda copia en la misma página (la galería `/dev/ui`): dos regiones de navegación no pueden llamarse igual.
 */
export function LanguageMenu({ label }: { label?: string } = {}) {
  const t = useTranslations('languageSwitcher');
  const current = useLocale();
  const pathname = usePathname();
  const detailsRef = useRef<HTMLDetailsElement>(null);

  useEffect(() => {
    function closeOnOutsidePointer(event: PointerEvent) {
      const details = detailsRef.current;
      if (details?.open && event.target instanceof Node && !details.contains(event.target)) details.open = false;
    }
    document.addEventListener('pointerdown', closeOnOutsidePointer);
    return () => document.removeEventListener('pointerdown', closeOnOutsidePointer);
  }, []);

  function closeOnEscape(event: KeyboardEvent<HTMLDetailsElement>) {
    if (event.key !== 'Escape' || !event.currentTarget.open) return;
    event.currentTarget.open = false;
    event.currentTarget.querySelector('summary')?.focus();
  }

  function closeOnFocusOut(event: FocusEvent<HTMLDetailsElement>) {
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
    if (event.relatedTarget) event.currentTarget.open = false;
  }

  return (
    <nav aria-label={label ?? t('label')} className="relative">
      <details ref={detailsRef} className="group" onKeyDown={closeOnEscape} onBlur={closeOnFocusOut}>
        <summary className="inline-flex min-h-11 min-w-11 cursor-pointer list-none items-center gap-1.5 rounded-[var(--radius-control)] border-[1.5px] border-white/45 px-2.5 text-sm font-extrabold uppercase text-white hover:bg-white/10 group-open:border-varsity-gold [&::-webkit-details-marker]:hidden" data-testid="language-menu-toggle">
          <Icon name="globe" size={18} />
          <span aria-hidden="true">{current}</span>
          {/* El lector de pantalla oye «Idioma: Castellano» y el estado del desplegable; el código visible está dentro de su nombre (WCAG 2.5.3). */}
          <span className="sr-only">{`${current.toUpperCase()}, ${t('label')}: ${isKnown(current) ? t(current) : current}`}</span>
          <Icon name="chevronDown" size={14} className="motion-safe:transition-transform group-open:rotate-180" />
        </summary>
        <ul className="absolute end-0 top-full z-50 mt-2 w-52 rounded-xl border border-varsity-line bg-white p-1.5 text-varsity-navy shadow-[0_18px_40px_-18px_rgba(10,20,36,0.7)]">
          {LOCALES.map((code) => {
            const active = code === current;
            return (
              <li key={code}>
                {/* Ruta ya resuelta y sin precarga, por el mismo motivo que en `LanguageSwitcher` (la precarga desde `/ca/...` daba 404). */}
                <NextLink
                  href={getPathname({ href: pathname, locale: code })}
                  prefetch={false}
                  lang={code}
                  hrefLang={code}
                  aria-current={active ? 'true' : undefined}
                  className="flex min-h-11 items-center gap-3 rounded-lg px-2.5 font-bold hover:bg-varsity-sand aria-[current=true]:bg-varsity-sand"
                >
                  <span aria-hidden="true" className="w-6 text-xs font-extrabold uppercase tracking-wide text-ink-soft">
                    {code}
                  </span>
                  <span aria-hidden="true" className="flex-1">
                    {t(code)}
                  </span>
                  {active ? <Icon name="check" size={16} /> : null}
                  <span className="sr-only">{`${code.toUpperCase()}, ${t(code)}`}</span>
                </NextLink>
              </li>
            );
          })}
        </ul>
      </details>
    </nav>
  );
}

function isKnown(code: string): code is (typeof LOCALES)[number] {
  return (LOCALES as readonly string[]).includes(code);
}
