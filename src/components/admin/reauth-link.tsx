'use client';

import { useLocale } from 'next-intl';
import type { ReactNode } from 'react';
import { Link } from '@/i18n/navigation';
import { isLocale } from '@/i18n/routing';
import { localizedPath } from '@/lib/seo/marketing-routes';

/** Enlace para volver a pasar el segundo factor de la consola y volver después a `next` (la ruta sin el idioma, que se añade aquí). */
export function ReauthLink({ next, children }: { next: string; children: ReactNode }) {
  const current = useLocale();
  const locale = isLocale(current) ? current : 'es';
  return (
    <Link href={{ pathname: '/acceso/doble-factor', query: { next: localizedPath(locale, next) } }} className="inline-flex min-h-11 items-center underline">
      {children}
    </Link>
  );
}
