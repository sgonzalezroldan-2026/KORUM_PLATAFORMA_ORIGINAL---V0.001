import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { SponsorLinkForm } from '@/components/portal/sponsor-link-form';
import { EmptyState } from '@/components/ui/empty-state';
import { getEnv } from '@/config/env';
import { Link } from '@/i18n/navigation';
import { isLocale } from '@/i18n/routing';
import { getPrisma } from '@/lib/prisma';
import { firstParam as first } from '@/lib/search-params';
import { sponsorsPath } from '@/lib/seo/portal-routes';
import { loadOptOutView } from '@/services/sponsors/sponsor-links.service';

interface PageProps {
  params: Promise<{ locale: string; orgSlug: string }>;
  searchParams: Promise<{ b?: string | string[] }>;
}

/** Depende del enlace de cada comercio: nunca se genera ni se guarda en caché. */
export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale: isLocale(locale) ? locale : 'es', namespace: 'portal.sponsorOptOut' });
  // `strict-origin` y no `no-referrer`: con este, el formulario enviado sin JavaScript (o antes de que cargue) sale con `Origin: null` y Next lo rechaza. Así se manda solo el origen, sin la ruta ni la firma.
  return { title: t('metaTitle'), robots: { index: false, follow: false }, referrer: 'strict-origin' };
}

/**
 * Baja de los emails de renovación de una entidad (Sprint 5.16c, LSSI art. 21.2, decisión 122). Con `?b=` (el enlace de cada aviso, enlace e invitación a renovar)
 * dice a qué renuncia y qué sigue llegando, y el botón para darse de baja. Gratis y sin cuenta.
 */
export default async function SponsorOptOutPage({ params, searchParams }: PageProps) {
  const { locale, orgSlug } = await params;
  if (!isLocale(locale)) notFound();
  setRequestLocale(locale);
  const [t, search] = await Promise.all([getTranslations({ locale, namespace: 'portal.sponsorOptOut' }), searchParams]);
  const token = first(search.b);
  const view = await loadOptOutView(getPrisma(), getEnv().DATA_HMAC_SECRET, orgSlug, token);
  const back = (
    <Link href={sponsorsPath(orgSlug)} className="tactile-btn">
      {t('back')}
    </Link>
  );
  if (view.status === 'INVALID') return <EmptyState icon="✉️" title={t('invalid.title')} description={t('invalid.description')} headingLevel={1} role="alert" action={back} />;
  if (view.status === 'DONE') return <EmptyState icon="✅" title={t('already.title')} description={t('already.description', { organization: view.organizationName })} headingLevel={1} action={back} />;

  return (
    <section className="mobile-stack mx-auto flex max-w-xl flex-col gap-4 px-4 py-8" aria-labelledby="sponsor-optout-title">
      <h1 id="sponsor-optout-title" className="font-joy text-3xl font-bold wrap-anywhere text-varsity-navy">
        {t('title')}
      </h1>
      <p className="text-ink">{t('intro', { organization: view.organizationName, name: view.sponsorName })}</p>
      <ul className="list-disc space-y-1 ps-5 text-ink-soft">
        <li>{t('stops')}</li>
        <li>{t('keeps')}</li>
        <li>{t('renewLater', { organization: view.organizationName })}</li>
      </ul>
      <SponsorLinkForm kind="optOut" orgSlug={orgSlug} token={token} />
    </section>
  );
}
