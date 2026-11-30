import type { Metadata } from 'next';
import { hasLocale } from 'next-intl';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import type { ReactNode } from 'react';
import { PricingBadge } from '@/components/admin/pricing-badge';
import { ConsoleHeader } from '@/components/panel/console-header';
import { Link } from '@/i18n/navigation';
import { routing } from '@/i18n/routing';
import { requireSuperadminAccess } from '@/lib/auth/guards';
import { getPricingHealthForRequest } from '@/lib/console-pricing';
import { getPrisma } from '@/lib/prisma';
import { PrivateIntlProvider } from '@/components/layout/private-intl-provider';
import { loadAccessReview } from '@/services/admin/console-confidentiality.service';

export const metadata: Metadata = { robots: { index: false, follow: false } };

/**
 * Entorno 3 · consola del Super-Admin: sin sesión a `/login`, sin rol 403, sin segundo factor en esta sesión a activarlo. Sin el compromiso de confidencialidad vigente
 * (decisión 94, `L-059`) cada página lleva a `/admin/compromiso` antes de cargar nada y las guardias del servidor deniegan cualquier lectura o acción; el layout solo
 * pinta la cabecera, sin los avisos de precios. Cuando toca la revisión semestral de accesos, una franja lo recuerda.
 */
export default async function AdminLayout({ children, params }: { children: ReactNode; params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  setRequestLocale(locale);
  const { session, confidentialityAccepted } = await requireSuperadminAccess(locale, true);
  const t = await getTranslations({ locale, namespace: 'admin' });
  const [pricing, review] = confidentialityAccepted ? await Promise.all([getPricingHealthForRequest(), loadAccessReview(getPrisma())]) : [null, null];
  return (
    <PrivateIntlProvider zone="admin">
      <div className="flex min-h-dvh flex-col">
        <ConsoleHeader title={t('headerTitle')} subtitle={session.email} badge={pricing ? <PricingBadge open={pricing.open} openCritical={pricing.openCritical} /> : null} />
        <main id="contenido" tabIndex={-1} className="outline-none flex-1 bg-varsity-ivory">
          {review?.due ? (
            <p className="border-b-2 border-varsity-gold bg-amber-50 px-4 py-3 text-sm font-semibold text-amber-950" data-testid="access-review-due">
              <span aria-hidden="true">{'🔐 '}</span>
              {t('accessReview.bannerDue')}{' '}
              <Link href="/admin/ajustes#equipo" className="font-bold text-varsity-navy underline underline-offset-4">
                {t('accessReview.bannerLink')}
              </Link>
            </p>
          ) : null}
          {children}
        </main>
      </div>
    </PrivateIntlProvider>
  );
}
