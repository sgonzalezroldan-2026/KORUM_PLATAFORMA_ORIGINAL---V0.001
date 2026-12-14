'use client';

import { useParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { EmptyState } from '@/components/ui/empty-state';
import { Link } from '@/i18n/navigation';

/** «No encontramos esta página» dentro del portal de una entidad (p. ej. una campaña que ya no existe): se vuelve a su portada, no a la de KORUM (Sprint 5.24b, P26). */
export default function PortalNotFound() {
  const t = useTranslations('notFound');
  const { orgSlug } = useParams<{ orgSlug: string }>();

  return (
    <div className="mx-auto w-full max-w-2xl py-12">
      <EmptyState
        icon="🧭"
        title={t('title')}
        description={t('description')}
        headingLevel={1}
        action={
          <Link href={`/${orgSlug}`} className="tactile-btn">
            {t('backPortal')}
          </Link>
        }
      />
    </div>
  );
}
