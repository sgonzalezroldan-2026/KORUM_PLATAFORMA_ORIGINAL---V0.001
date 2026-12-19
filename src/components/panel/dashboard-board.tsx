'use client';

import { useTranslations } from 'next-intl';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { ON_DARK_OUTLINE } from '@/components/portal/portal-page-header';
import { useCategoryLabel } from '@/components/portal/use-category-label';
import { CurrencyText } from '@/components/ui/currency-text';
import { EmptyState } from '@/components/ui/empty-state';
import { Icon } from '@/components/ui/icon';
import {
  DASHBOARD_STATUSES,
  NO_FILTERS,
  activeFilterCount,
  computeKpis,
  filterInitiatives,
  filterOptions,
  type DashboardFilters,
  type DashboardInitiative,
  type DashboardStatus
} from '@/core/panel/dashboard';
import { Link } from '@/i18n/navigation';
import { DashboardInitiativeCard } from './dashboard-initiative-card';

/**
 * Cuadro de mandos de la entidad (Sprint 4.1, `renderSchoolDashboard`; propuesta C, Sprint 5.28, entrega 4). Es también el armazón de «Hoy»:
 * - arriba, el bloque marino con el saludo (`heading`, que trae su `h1` desde el servidor), «Nueva campaña» y «Nuevo evento» y el marcador de cifras
 *   (lo recaudado primero, en oro), que sigue a los filtros;
 * - debajo, a la izquierda (o primero en el móvil), lo que toca hoy (`afterHero`), la línea de estados y huchas con «Filtrar» (filtros ocultos, con
 *   contador si hay alguno activo) y lo que va después (`afterList`);
 * - a la derecha desde 1280 px (debajo de todo por debajo de ese ancho), el estado de la entidad (`aside`).
 * Sin iniciativas, el saludo sin cifras ni botones y un estado vacío que remite a «Vuestro camino en KORUM» (Sprint 5.27a). Los filtros se aplican en el
 * navegador sobre lo que la guardia del servidor ya entregó para esta entidad.
 */

export interface DashboardBoardProps {
  orgSlug: string;
  initiatives: DashboardInitiative[];
  activeSponsors: number;
  /** Quien mira firma por la entidad: puede cerrar ya una campaña que superó su meta (Sprint 5.17b). */
  canCloseEarly?: boolean;
  /** Colegio con ánimo de lucro: sus textos hablan de iniciativas, no de campañas (Sprint 5.24a, N133). */
  forProfitSchool?: boolean;
  /** `id` del `h1` del saludo, que da nombre al bloque marino. */
  headingId?: string;
  /** El saludo de la entidad con su `h1` y su introducción, pintado en el servidor. */
  heading?: ReactNode;
  afterHero?: ReactNode;
  afterList?: ReactNode;
  aside?: ReactNode;
}

const selectClass = 'min-h-11 rounded-xl border-2 border-varsity-navy bg-white px-3 text-base text-ink';

export function DashboardBoard({ orgSlug, initiatives, activeSponsors, canCloseEarly = false, forProfitSchool = false, headingId, heading, afterHero, afterList, aside }: DashboardBoardProps) {
  const t = useTranslations('panel.dashboard');
  const tStatus = useTranslations('panel.status');
  const categoryLabel = useCategoryLabel();
  const ids = { panel: useId(), year: useId(), category: useId(), status: useId(), aside: useId() };
  const [open, setOpen] = useState(false);
  const [filters, setFilters] = useState<DashboardFilters>(NO_FILTERS);
  const options = useMemo(() => filterOptions(initiatives), [initiatives]);
  const visible = useMemo(() => filterInitiatives(initiatives, filters), [initiatives, filters]);
  const kpis = useMemo(() => computeKpis(visible), [visible]);
  const count = activeFilterCount(filters);
  const empty = initiatives.length === 0;
  // Tras cerrar ya una campaña (Sprint 5.17b) la tarjeta se recarga sin el botón: el foco va a su enlace «Liquidar», que ya está (WCAG 2.4.3).
  const focusAfterClose = useRef<number | null>(null);
  useEffect(() => {
    if (focusAfterClose.current === null) return;
    const settle = document.querySelector<HTMLElement>(`[data-testid="settle-${focusAfterClose.current}"]`);
    if (!settle) return;
    settle.focus();
    focusAfterClose.current = null;
  });

  const kpiItems = [
    { key: 'raised', money: kpis.raisedCents },
    { key: 'total', value: String(kpis.total) },
    { key: 'active', value: String(kpis.active) },
    { key: 'achieved', value: String(kpis.achieved) },
    { key: 'sponsors', value: String(activeSponsors) }
  ] as const;

  const hero = (
    <section aria-labelledby={headingId} aria-label={headingId ? undefined : t('summaryTitle')} className="korum-navy-block relative -mx-4 -mt-6 flex flex-col gap-5 overflow-hidden rounded-none px-4 pt-6 pb-5 sm:mx-0 sm:mt-0 sm:rounded-[var(--radius-card)] sm:px-7 sm:pt-7 xl:col-span-2">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="max-w-2xl space-y-2">{heading}</div>
        {empty ? null : (
          <div className="flex flex-wrap gap-2">
            {forProfitSchool ? null : (
              <Link href={`/panel/${orgSlug}/estudio?nueva=presupuesto`} className="tactile-btn" data-testid="dashboard-new-initiative">
                {t('newInitiative')}
              </Link>
            )}
            <Link href={`/panel/${orgSlug}/estudio?nueva=taquilla`} className={ON_DARK_OUTLINE} data-testid="dashboard-new-ticketing">
              {t('newTicketing')}
            </Link>
          </div>
        )}
      </div>
      {empty ? null : (
        <>
          <h2 className="sr-only">{t('summaryTitle')}</h2>
          <dl className="grid grid-cols-2 overflow-hidden rounded-xl border border-white/15 sm:grid-cols-3 xl:grid-cols-5">
            {kpiItems.map((item) => (
              <div key={item.key} className={item.key === 'raised' ? 'col-span-2 border-white/15 p-4 sm:col-span-3 xl:col-span-1 xl:border-e' : 'border-t border-white/15 p-4 even:border-e sm:even:border-e-0 sm:[&:not(:last-child)]:border-e xl:border-t-0'}>
                <dt className={`text-xs font-extrabold uppercase tracking-[0.08em] ${item.key === 'raised' ? 'text-varsity-gold' : 'text-slate-200'}`}>{t(`kpi.${item.key}`)}</dt>
                <dd className={`font-corp font-extrabold tabular-nums ${item.key === 'raised' ? 'text-3xl text-varsity-gold' : 'text-2xl text-white'}`}>{'money' in item ? <CurrencyText cents={item.money} /> : item.value}</dd>
              </div>
            ))}
          </dl>
        </>
      )}
    </section>
  );

  const list = empty ? (
    <section aria-label={t(forProfitSchool ? 'empty.titleSchool' : 'empty.title')} className="flex flex-col gap-4">
      <EmptyState icon="🌱" title={t(forProfitSchool ? 'empty.titleSchool' : 'empty.title')} description={t(forProfitSchool ? 'empty.descriptionSchool' : 'empty.description')} playful className="korum-notebook-sheet" />
    </section>
  ) : (
    <section aria-labelledby={`${ids.panel}-title`} className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex flex-col gap-1">
          <h2 id={`${ids.panel}-title`} className="korum-section-title text-xl">
            {t('timeline.title')}
          </h2>
          <p className="text-sm text-ink-soft">{t('timeline.intro')}</p>
        </div>
        <button type="button" className="korum-btn-outline text-sm" aria-expanded={open} aria-controls={ids.panel} onClick={() => setOpen((value) => !value)}>
          <Icon name="filter" size={18} />
          {t('filter.toggle')}
          {count > 0 ? (
            <>
              {' '}
              <span className="rounded-full bg-varsity-navy px-2 py-0.5 text-xs text-varsity-ivory">{t('filter.count', { count })}</span>
            </>
          ) : null}
          <Icon name="chevronDown" size={16} className={open ? 'rotate-180' : undefined} />
        </button>
      </div>
      <div id={ids.panel} hidden={!open} className="korum-trust-vault p-4">
        <div className="flex flex-wrap items-end gap-3">
          <label htmlFor={ids.year} className="flex flex-col gap-1 text-sm font-bold text-varsity-navy">
            {t('filter.year')}
            <select id={ids.year} className={selectClass} value={filters.year} onChange={(event) => setFilters({ ...filters, year: event.target.value })}>
              <option value="ALL">{t('filter.allYears')}</option>
              {options.years.map((year) => (
                <option key={year} value={year}>
                  {t('filter.course', { year })}
                </option>
              ))}
            </select>
          </label>
          <label htmlFor={ids.category} className="flex flex-col gap-1 text-sm font-bold text-varsity-navy">
            {t('filter.category')}
            <select id={ids.category} className={selectClass} value={filters.category} onChange={(event) => setFilters({ ...filters, category: event.target.value })}>
              <option value="ALL">{t('filter.allCategories')}</option>
              {options.categories.map((category) => (
                <option key={category} value={category}>
                  {categoryLabel(category).text}
                </option>
              ))}
            </select>
          </label>
          <label htmlFor={ids.status} className="flex flex-col gap-1 text-sm font-bold text-varsity-navy">
            {t('filter.status')}
            <select id={ids.status} className={selectClass} value={filters.status} onChange={(event) => setFilters({ ...filters, status: event.target.value as DashboardStatus | 'ALL' })}>
              <option value="ALL">{t('filter.allStatuses')}</option>
              {DASHBOARD_STATUSES.map((status) => (
                <option key={status} value={status}>
                  {t(`filter.statusOption.${status}`)}
                </option>
              ))}
            </select>
          </label>
          <button type="button" className="min-h-11 font-bold text-varsity-navy underline underline-offset-4" onClick={() => setFilters(NO_FILTERS)}>
            {t('filter.reset')}
          </button>
        </div>
      </div>

      <p role="status" className="sr-only">
        {t('resultCount', { count: visible.length })}
      </p>

      {visible.length === 0 ? (
        <EmptyState icon="🔍" title={t('noMatch.title')} description={t('noMatch.description')} action={<button type="button" className="tactile-btn" onClick={() => setFilters(NO_FILTERS)}>{t('filter.reset')}</button>} />
      ) : (
        <ul className="flex flex-col gap-4" aria-label={t('timeline.listLabel')}>
          {visible.map((item) => (
            <DashboardInitiativeCard key={item.id} orgSlug={orgSlug} item={item} canCloseEarly={canCloseEarly} onClosed={() => (focusAfterClose.current = item.id)} />
          ))}
        </ul>
      )}
    </section>
  );

  return (
    <div className="mx-auto grid w-full max-w-7xl gap-6 px-4 py-6 lg:gap-7 lg:px-8 lg:py-8 xl:grid-cols-[minmax(0,1fr)_20rem] 2xl:grid-cols-[minmax(0,1fr)_22rem]">
      {hero}
      <div className="flex min-w-0 flex-col gap-7 xl:col-start-1">
        {afterHero}
        {list}
        {afterList}
      </div>
      {aside ? (
        <aside aria-labelledby={ids.aside} className="flex min-w-0 flex-col gap-4 xl:col-start-2 xl:row-start-2">
          <h2 id={ids.aside} className="korum-section-title text-lg xl:sr-only">
            {tStatus('title')}
          </h2>
          {aside}
        </aside>
      ) : null}
    </div>
  );
}
