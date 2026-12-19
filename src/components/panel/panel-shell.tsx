import clsx from 'clsx';
import { getTranslations } from 'next-intl/server';
import type { ReactNode } from 'react';
import { KorumLogo } from '@/components/brand/korum-logo';
import { Icon } from '@/components/ui/icon';
import { Link } from '@/i18n/navigation';
import type { Locale } from '@/i18n/routing';
import { PanelNav } from './panel-nav';

/**
 * Carcasa del panel de la entidad (propuesta C, Sprint 5.28, entrega 4). Desde 1024 px, el menú lateral marino fijo a la izquierda: el escudo, el
 * nombre de la entidad, «Panel de la entidad», el estado de las firmas y las secciones (`PanelNav`). Por debajo, la misma cabecera en una sola fila
 * arriba y las secciones en la barra fija de abajo. El estado de las firmas («2 de 2 firmas», «Firma única») va siempre a la vista: el detalle de las
 * personas firmantes, la hucha y los cupos está en «Hoy» (decisión del promotor, 2026-12-19). Al imprimir (el cartel del Estudio) solo sale la página.
 */
export async function PanelShell({
  locale,
  orgSlug,
  entityName,
  signatureMode,
  readySigners,
  nav,
  children
}: {
  locale: Locale;
  orgSlug: string;
  entityName: string;
  signatureMode: 'DOUBLE' | 'SINGLE';
  readySigners: number;
  nav: { pendingApprovals: number; pendingSupport: number; hideExpired: boolean; hideFund: boolean };
  children: ReactNode;
}) {
  const t = await getTranslations({ locale, namespace: 'panel' });
  const total = signatureMode === 'SINGLE' ? 1 : 2;
  const allReady = readySigners >= total;
  const signatures = signatureMode === 'SINGLE' ? t(allReady ? 'shell.signatureSingle' : 'shell.signatureSinglePending') : t('shell.signatures', { ready: Math.min(readySigners, total), total });

  return (
    // El fondo marino de la columna del menú llega hasta abajo aunque el menú, fijo, solo mida lo que la pantalla.
    <div className="flex min-h-dvh flex-col lg:grid lg:grid-cols-[16.5rem_minmax(0,1fr)] lg:bg-[linear-gradient(to_right,var(--color-varsity-navy-deep)_16.5rem,transparent_16.5rem)]">
      <div className="bg-varsity-navy-deep text-varsity-ivory print:hidden lg:sticky lg:top-0 lg:flex lg:h-dvh lg:flex-col lg:overflow-y-auto">
        <header className="flex items-center gap-3 px-4 py-2.5 lg:flex-col lg:gap-2 lg:px-5 lg:pt-6 lg:pb-5 lg:text-center">
          <Link href="/" className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full">
            <KorumLogo size={56} markOnly tone="dark" className="[&_svg]:size-9 lg:[&_svg]:size-14" />
          </Link>
          <div className="min-w-0 flex-1 lg:flex-none">
            <p className="truncate font-corp font-extrabold leading-tight lg:whitespace-normal lg:text-lg">{entityName}</p>
            <p className="truncate text-sm text-varsity-ivory/80">{t('headerSubtitle')}</p>
          </div>
          <p
            className={clsx(
              'inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-xs font-extrabold forced-colors:border forced-colors:border-[CanvasText]',
              allReady ? 'bg-varsity-emerald text-white' : 'bg-amber-100 text-amber-950'
            )}
            data-testid="panel-signatures"
          >
            <Icon name={allReady ? 'check' : 'clock'} size={14} />
            {signatures}
          </p>
          <div aria-hidden="true" className="korum-gold-rule mt-2 w-full max-lg:hidden" />
        </header>
        <PanelNav orgSlug={orgSlug} {...nav} />
      </div>
      <div className="flex min-w-0 flex-1 flex-col">{children}</div>
    </div>
  );
}
