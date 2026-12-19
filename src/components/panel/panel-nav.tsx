'use client';

import clsx from 'clsx';
import { useTranslations } from 'next-intl';
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { SignOutButton } from '@/components/auth/sign-out-button';
import { Icon } from '@/components/ui/icon';
import type { IconName } from '@/components/ui/icon-paths';
import { LanguageSwitcher } from '@/components/ui/language-switcher';
import { Link, usePathname } from '@/i18n/navigation';

type SectionKey = 'dashboard' | 'approvals' | 'studio' | 'payouts' | 'gate' | 'achievements' | 'expired' | 'fund' | 'courseReport' | 'audit' | 'settings' | 'support';

interface Section {
  key: SectionKey;
  path: string;
  icon: IconName;
}

/** Las cuatro de la barra del móvil (con «Más», cinco) y, en el ordenador, las primeras del menú lateral. */
const PRIMARY: readonly Section[] = [
  { key: 'dashboard', path: '', icon: 'grid' },
  { key: 'approvals', path: '/aprobaciones', icon: 'checkSquare' },
  { key: 'studio', path: '/estudio', icon: 'pen' },
  { key: 'payouts', path: '/liquidaciones', icon: 'banknote' }
];

/** El resto, por grupos: en la hoja «Más» del móvil y debajo en el menú lateral. */
const GROUPS: ReadonlyArray<{ key: 'campaigns' | 'money' | 'entity'; sections: readonly Section[] }> = [
  {
    key: 'campaigns',
    sections: [
      { key: 'gate', path: '/taquilla', icon: 'ticket' },
      { key: 'achievements', path: '/logros', icon: 'trophy' },
      { key: 'expired', path: '/vencidas', icon: 'clock' }
    ]
  },
  { key: 'money', sections: [{ key: 'fund', path: '/fondo', icon: 'wallet' }] },
  {
    key: 'entity',
    sections: [
      { key: 'courseReport', path: '/memoria', icon: 'book' },
      { key: 'audit', path: '/auditoria', icon: 'history' },
      { key: 'settings', path: '/ajustes', icon: 'sliders' },
      { key: 'support', path: '/soporte', icon: 'help' }
    ]
  }
];

/** Las que tienen nombre corto en la barra del móvil (WCAG 2.5.3: el nombre accesible es el que se ve en cada tamaño). */
const SHORT = new Set<SectionKey>(['dashboard', 'approvals', 'payouts']);

const COUNT_BADGE = 'inline-flex min-w-5 items-center justify-center rounded-full bg-varsity-gold px-1.5 text-xs font-extrabold tabular-nums text-varsity-navy';

/**
 * Secciones del panel de la entidad (propuesta C, Sprint 5.28, entrega 4). **Una sola región y cada sección una sola vez** (sin copias ocultas que
 * dupliquen enlaces ni `data-testid`):
 * - desde 1024 px, el menú lateral marino: las cuatro de uso diario con su nombre largo (Cuadro de mandos, Aprobaciones, Estudio, Liquidaciones) y
 *   las demás por grupos (Campañas, Dinero y Entidad), con el idioma y «Cerrar sesión» al final;
 * - por debajo, la barra fija de abajo con las cuatro de uso diario con su nombre corto (Hoy, Aprobar, Estudio, Liquidar) y «Más», que abre la hoja
 *   con los grupos, el idioma y «Cerrar sesión». La hoja se cierra con Escape (el foco vuelve a «Más»), con «Cerrar», al tocar fuera, cuando el foco
 *   sale de ella y al cambiar de página.
 * La sección actual es un enlace con `aria-current="page"`, marcada también con su raya (no solo con color). «Aprobaciones» y «Soporte» llevan cuántas
 * cosas esperan, con texto para el lector de pantalla; si «Soporte» está dentro de «Más», el número sale también en «Más». «Campañas vencidas» y
 * «Fondo de actividades» solo aparecen con algo dentro, salvo que se esté en ellas (se llega desde un email).
 */
export function PanelNav({ orgSlug, pendingApprovals = 0, pendingSupport = 0, hideExpired = false, hideFund = false }: { orgSlug: string; pendingApprovals?: number; pendingSupport?: number; hideExpired?: boolean; hideFund?: boolean }) {
  const t = useTranslations('panel.nav');
  const pathname = usePathname();
  const base = `/panel/${orgSlug}`;
  const sheetId = useId();
  // La hoja guarda en qué página se abrió: al cambiar de página queda cerrada sola.
  const [openOn, setOpenOn] = useState<string | null>(null);
  const open = openOn === pathname;
  const setOpen = (value: boolean) => setOpenOn(value ? pathname : null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);

  const isActive = (section: Section) => (section.path === '' ? pathname === base : pathname.startsWith(`${base}${section.path}`));
  const shown = (section: Section) => isActive(section) || !((hideExpired && section.key === 'expired') || (hideFund && section.key === 'fund'));
  const groups = GROUPS.map((group) => ({ ...group, sections: group.sections.filter(shown) })).filter((group) => group.sections.length > 0);
  const moreActive = groups.some((group) => group.sections.some(isActive));

  // Al abrirla, el foco entra en ella; al tocar fuera de la hoja y de «Más», se cierra.
  useEffect(() => {
    if (!open) return;
    sheetRef.current?.querySelector<HTMLElement>('a, button')?.focus();
    function closeOnOutsidePointer(event: PointerEvent) {
      if (!(event.target instanceof Node)) return;
      if (sheetRef.current?.contains(event.target) || moreRef.current?.contains(event.target)) return;
      setOpenOn(null);
    }
    document.addEventListener('pointerdown', closeOnOutsidePointer);
    return () => document.removeEventListener('pointerdown', closeOnOutsidePointer);
  }, [open]);

  function close(returnFocus: boolean) {
    setOpen(false);
    if (returnFocus) moreRef.current?.focus();
  }

  function closeOnEscape(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'Escape' || !open) return;
    event.stopPropagation();
    close(true);
  }

  const badge = (key: SectionKey) => {
    const count = key === 'approvals' ? pendingApprovals : key === 'support' ? pendingSupport : 0;
    if (count === 0) return null;
    return (
      <span className={clsx(COUNT_BADGE, 'lg:ms-auto', key === 'support' ? 'max-lg:ms-auto' : 'max-lg:absolute max-lg:-top-1 max-lg:start-[calc(50%+0.25rem)]')} data-testid={key === 'approvals' ? 'approvals-pending' : 'support-pending'}>
        <span aria-hidden="true">{count}</span>
        <span className="sr-only">{key === 'approvals' ? t('pending', { count }) : t('supportPending', { count })}</span>
      </span>
    );
  };

  return (
    <nav aria-label={t('label')} className="print:hidden lg:flex lg:flex-1 lg:flex-col lg:gap-5 lg:px-3 lg:pb-5">
      <ul className="korum-panel-bar lg:flex lg:flex-col lg:gap-1">
        {PRIMARY.map((section) => {
          const active = isActive(section);
          return (
            <li key={section.key} className="flex-1 basis-auto lg:flex-none" data-section={section.key}>
              <Link
                href={`${base}${section.path}`}
                aria-current={active ? 'page' : undefined}
                className={clsx(
                  // Móvil: icono encima del nombre corto. Ordenador: fila del menú lateral con el nombre largo.
                  'relative flex min-h-13 min-w-11 flex-col items-center justify-center gap-1 rounded-lg px-1 text-xs lg:min-h-11 lg:flex-row lg:justify-start lg:gap-3 lg:px-3 lg:text-[0.95rem]',
                  active
                    ? 'font-extrabold text-varsity-gold before:absolute before:inset-x-[22%] before:-top-1.5 before:h-[3px] before:rounded-b before:bg-varsity-gold forced-colors:underline lg:bg-white/10 lg:text-white lg:before:inset-x-auto lg:before:inset-y-1.5 lg:before:start-0 lg:before:top-1.5 lg:before:h-auto lg:before:w-[3px] lg:before:rounded-none lg:before:rounded-e'
                    : 'font-semibold text-slate-300 hover:text-white lg:font-bold lg:text-slate-200 lg:hover:bg-white/5'
                )}
              >
                <Icon name={section.icon} size={22} className="lg:size-5" />
                {SHORT.has(section.key) ? (
                  <>
                    <span className="whitespace-nowrap lg:hidden">{t(`short.${section.key as 'dashboard' | 'approvals' | 'payouts'}`)}</span>
                    <span className="max-lg:hidden">{t(section.key)}</span>
                  </>
                ) : (
                  <span className="whitespace-nowrap">{t(section.key)}</span>
                )}
                {badge(section.key)}
              </Link>
            </li>
          );
        })}
        <li className="flex-1 basis-auto lg:hidden" data-section="more">
          <button
            ref={moreRef}
            type="button"
            aria-expanded={open}
            aria-controls={sheetId}
            onClick={() => setOpen(!open)}
            className={clsx(
              'relative flex min-h-13 w-full min-w-11 flex-col items-center justify-center gap-1 rounded-lg px-1 text-xs',
              open || moreActive ? 'font-extrabold text-varsity-gold' : 'font-semibold text-slate-300 hover:text-white',
              moreActive && 'before:absolute before:inset-x-[22%] before:-top-1.5 before:h-[3px] before:rounded-b before:bg-varsity-gold forced-colors:underline'
            )}
            data-testid="panel-more"
          >
            <Icon name="menu" size={22} />
            <span className="whitespace-nowrap">{t('more')}</span>
            {pendingSupport > 0 ? (
              <span className={clsx(COUNT_BADGE, 'absolute -top-1 start-[calc(50%+0.25rem)]')}>
                <span aria-hidden="true">{pendingSupport}</span>
                <span className="sr-only">{t('supportPending', { count: pendingSupport })}</span>
              </span>
            ) : null}
          </button>
        </li>
      </ul>

      {/* Fondo de la hoja en el móvil: decorativo; tocarlo la cierra (lo hace el `pointerdown` de arriba). */}
      {open ? <div aria-hidden="true" className="fixed inset-x-0 top-0 bottom-[var(--korum-bar-offset)] z-[44] bg-varsity-navy-deep/60 lg:hidden" /> : null}

      <div
        id={sheetId}
        ref={sheetRef}
        onKeyDown={closeOnEscape}
        onBlur={(event) => {
          // Si el foco sale de la hoja (y no va a «Más»), se cierra: nada queda tapado detrás de ella.
          if (!open || !event.relatedTarget) return;
          if (event.currentTarget.contains(event.relatedTarget) || moreRef.current === event.relatedTarget) return;
          setOpen(false);
        }}
        className={clsx('korum-panel-sheet lg:flex lg:flex-1 lg:flex-col lg:gap-5', !open && 'max-lg:hidden')}
      >
        <div className="mb-2 flex items-center justify-between gap-3 lg:hidden">
          <span aria-hidden="true" className="absolute start-1/2 top-2 h-1 w-10 -translate-x-1/2 rounded-full bg-varsity-line" />
          <p className="pt-2 font-corp text-lg font-extrabold text-varsity-navy">{t('moreTitle')}</p>
          <button type="button" onClick={() => close(true)} className="korum-btn-outline mt-2 px-2.5" aria-label={t('close')}>
            <Icon name="close" size={20} />
          </button>
        </div>
        {groups.map((group) => (
          <div key={group.key} className="max-lg:mt-3">
            <p id={`${sheetId}-${group.key}`} className="px-0 pb-1 text-xs font-extrabold uppercase tracking-[0.12em] text-amber-800 lg:px-3 lg:text-varsity-gold">
              {t(`groups.${group.key}`)}
            </p>
            <ul aria-labelledby={`${sheetId}-${group.key}`} className="flex flex-col max-lg:divide-y max-lg:divide-varsity-line lg:gap-1">
              {group.sections.map((section) => {
                const active = isActive(section);
                return (
                  <li key={section.key} data-section={section.key}>
                    <Link
                      href={`${base}${section.path}`}
                      aria-current={active ? 'page' : undefined}
                      className={clsx(
                        'relative flex min-h-12 items-center gap-3 font-bold lg:min-h-11 lg:rounded-lg lg:px-3 lg:text-[0.95rem]',
                        active
                          ? 'text-varsity-navy underline decoration-varsity-gold decoration-[3px] underline-offset-4 lg:bg-white/10 lg:text-white lg:no-underline lg:before:absolute lg:before:inset-y-1.5 lg:before:start-0 lg:before:w-[3px] lg:before:rounded-e lg:before:bg-varsity-gold lg:forced-colors:underline'
                          : 'text-varsity-navy hover:bg-varsity-sand lg:text-slate-200 lg:hover:bg-white/5'
                      )}
                    >
                      <Icon name={section.icon} size={20} />
                      <span>{t(section.key)}</span>
                      {badge(section.key)}
                      <Icon name="chevronRight" size={16} className={clsx('lg:hidden', section.key === 'support' && pendingSupport > 0 ? '' : 'ms-auto')} />
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-varsity-line pt-4 lg:mt-auto lg:flex-col lg:items-stretch lg:border-white/15 lg:px-3">
          <LanguageSwitcher tone="panel" />
          <SignOutButton className="korum-btn-outline lg:border-varsity-ivory/45 lg:bg-transparent lg:text-varsity-ivory lg:hover:bg-varsity-ivory/10" />
        </div>
      </div>
    </nav>
  );
}
