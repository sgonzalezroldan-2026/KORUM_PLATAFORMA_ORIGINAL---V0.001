'use client';

import { useTranslations } from 'next-intl';
import type { VisibleHuchaMode } from '@/core/public/catalog';
import { DelayedTooltip } from '@/components/ui/delayed-tooltip';
import { Icon } from '@/components/ui/icon';
import { Link } from '@/i18n/navigation';
import { huchaForOrganizationPath } from '@/lib/seo/portal-routes';

/**
 * Botón de Mi Hucha de la cabecera: una aportación mensual programada (no hay saldo que enseñar: KORUM nunca lo guarda). Sin ella activada no se dibuja.
 * En `PLEDGE` abre Mi Hucha con el alta de la aportación mensual a esta entidad (Sprint 3.8). La portada es estática y no lee la sesión: si no
 * la hay, Mi Hucha manda a iniciar sesión y vuelve aquí. La forma la pone la cabecera (botón de borde claro sobre marino, propuesta C, Sprint 5.28).
 */
export function HuchaPill({ mode, orgSlug, className }: { mode: VisibleHuchaMode; orgSlug: string; className: string }) {
  const t = useTranslations('portal.hucha');

  return (
    <DelayedTooltip content={t(`tip.${mode}`)} className="flex-1 basis-40">
      <Link href={huchaForOrganizationPath(orgSlug)} prefetch={false} className={`${className} w-full`}>
        <Icon name="repeat" className="text-varsity-gold" />
        <span className="font-corp">{t('name')}</span>
        <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-extrabold text-emerald-950">{t(mode)}</span>
      </Link>
    </DelayedTooltip>
  );
}
