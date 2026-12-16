'use client';

import clsx from 'clsx';
import { useTranslations } from 'next-intl';
import { Link, usePathname } from '@/i18n/navigation';

/**
 * Secciones del panel de la entidad. Solo aparecen las que ya existen. La sección activa se marca con `aria-current` y con estilo, nunca solo con color. «Aprobaciones» lleva cuántas decisiones esperan, con
 * texto para el lector de pantalla (no solo el número).
 */
export function PanelNav({ orgSlug, pendingApprovals = 0, pendingSupport = 0, hideExpired = false, hideFund = false }: { orgSlug: string; pendingApprovals?: number; pendingSupport?: number; hideExpired?: boolean; hideFund?: boolean }) {
  const t = useTranslations('panel.nav');
  const pathname = usePathname();
  const base = `/panel/${orgSlug}`;
  // Ordenadas por uso (Sprint 5.25b, R-12).
  const items = [
    { key: 'dashboard', href: base, active: pathname === base },
    { key: 'approvals', href: `${base}/aprobaciones`, active: pathname.startsWith(`${base}/aprobaciones`) },
    { key: 'studio', href: `${base}/estudio`, active: pathname.startsWith(`${base}/estudio`) },
    { key: 'payouts', href: `${base}/liquidaciones`, active: pathname.startsWith(`${base}/liquidaciones`) },
    { key: 'expired', href: `${base}/vencidas`, active: pathname.startsWith(`${base}/vencidas`) },
    { key: 'fund', href: `${base}/fondo`, active: pathname.startsWith(`${base}/fondo`) },
    { key: 'gate', href: `${base}/taquilla`, active: pathname.startsWith(`${base}/taquilla`) },
    { key: 'achievements', href: `${base}/logros`, active: pathname.startsWith(`${base}/logros`) },
    { key: 'courseReport', href: `${base}/memoria`, active: pathname.startsWith(`${base}/memoria`) },
    { key: 'support', href: `${base}/soporte`, active: pathname.startsWith(`${base}/soporte`) },
    { key: 'settings', href: `${base}/ajustes`, active: pathname.startsWith(`${base}/ajustes`) },
    { key: 'audit', href: `${base}/auditoria`, active: pathname.startsWith(`${base}/auditoria`) }
  ] as const;
  // Una sección vacía no se enseña, salvo que se esté en ella (se llega desde un email).
  const hidden = (item: (typeof items)[number]) => !item.active && ((hideExpired && item.key === 'expired') || (hideFund && item.key === 'fund'));

  return (
    <nav aria-label={t('label')}>
      <ul className="flex flex-wrap gap-2">
        {items.filter((item) => !hidden(item)).map((item) => (
          <li key={item.key}>
            <Link
              href={item.href}
              aria-current={item.active ? 'page' : undefined}
              className={clsx(
                'inline-flex min-h-11 items-center rounded-xl border-2 px-4 font-corp text-sm font-extrabold',
                item.active ? 'border-varsity-navy bg-varsity-navy text-varsity-ivory' : 'border-varsity-navy/30 bg-white text-varsity-navy hover:border-varsity-navy'
              )}
            >
              {t(item.key)}
              {item.key === 'approvals' && pendingApprovals > 0 ? (
                <span className="ms-2 inline-flex min-w-6 items-center justify-center rounded-full bg-varsity-gold px-1.5 text-xs font-extrabold tabular-nums text-varsity-navy" data-testid="approvals-pending">
                  <span aria-hidden="true">{pendingApprovals}</span>
                  <span className="sr-only">{t('pending', { count: pendingApprovals })}</span>
                </span>
              ) : null}
              {item.key === 'support' && pendingSupport > 0 ? (
                <span className="ms-2 inline-flex min-w-6 items-center justify-center rounded-full bg-varsity-gold px-1.5 text-xs font-extrabold tabular-nums text-varsity-navy" data-testid="support-pending">
                  <span aria-hidden="true">{pendingSupport}</span>
                  <span className="sr-only">{t('supportPending', { count: pendingSupport })}</span>
                </span>
              ) : null}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
