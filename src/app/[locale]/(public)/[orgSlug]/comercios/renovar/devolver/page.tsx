import type { Metadata } from 'next';
import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { SponsorLinkForm } from '@/components/portal/sponsor-link-form';
import { CurrencyText } from '@/components/ui/currency-text';
import { EmptyState } from '@/components/ui/empty-state';
import { getEnv } from '@/config/env';
import { Link } from '@/i18n/navigation';
import { isLocale } from '@/i18n/routing';
import { getPrisma } from '@/lib/prisma';
import { firstParam as first } from '@/lib/search-params';
import { sponsorsPath } from '@/lib/seo/portal-routes';
import { loadDuplicateRefundView } from '@/services/sponsors/sponsor-links.service';

interface PageProps {
  params: Promise<{ locale: string; orgSlug: string }>;
  searchParams: Promise<{ d?: string | string[] }>;
}

/** Depende del enlace de cada comercio: nunca se genera ni se guarda en caché. */
export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale: isLocale(locale) ? locale : 'es', namespace: 'portal.sponsorDuplicate' });
  // `strict-origin` y no `no-referrer`: con este, el formulario enviado sin JavaScript (o antes de que cargue) sale con `Origin: null` y Next lo rechaza. Así se manda solo el origen, sin la ruta ni la firma.
  return { title: t('metaTitle'), robots: { index: false, follow: false }, referrer: 'strict-origin' };
}

/**
 * Recuperar una renovación pagada dos veces (Sprint 5.16c, decisión 25; condiciones para comercios §5.5). Con `?d=` (el botón del email) enseña cuánto vuelve y hasta
 * cuándo se puede pedir. Si no se pide, ese pago vale como la renovación del año siguiente.
 */
export default async function SponsorDuplicateRefundPage({ params, searchParams }: PageProps) {
  const { locale, orgSlug } = await params;
  if (!isLocale(locale)) notFound();
  setRequestLocale(locale);
  const [t, format, search] = await Promise.all([getTranslations({ locale, namespace: 'portal.sponsorDuplicate' }), getFormatter({ locale }), searchParams]);
  const token = first(search.d);
  const view = await loadDuplicateRefundView(getPrisma(), getEnv().DATA_HMAC_SECRET, orgSlug, token);
  const back = (
    <Link href={sponsorsPath(orgSlug)} className="tactile-btn">
      {t('back')}
    </Link>
  );
  if (view.status === 'INVALID') return <EmptyState icon="🧾" title={t('invalid.title')} description={t('invalid.description')} headingLevel={1} role="alert" action={back} />;
  if (view.status !== 'OPEN') {
    const key = view.status === 'REQUESTED' ? 'requested' : view.status === 'NEXT_PAID' ? 'nextPaid' : 'closed';
    return <EmptyState icon={view.status === 'REQUESTED' ? '↩️' : '🗓️'} title={t(`${key}.title`)} description={t(`${key}.description`, { organization: view.organizationName })} headingLevel={1} action={back} />;
  }
  const until = view.refundUntil ? format.dateTime(view.refundUntil, { dateStyle: 'long', timeStyle: 'short', timeZone: 'Europe/Madrid' }) : '';

  return (
    <section className="mobile-stack mx-auto flex max-w-xl flex-col gap-4 px-4 py-8" aria-labelledby="sponsor-duplicate-title">
      <h1 id="sponsor-duplicate-title" className="font-joy text-3xl font-bold wrap-anywhere text-varsity-navy">
        {t('title')}
      </h1>
      <p className="text-ink">{t('intro', { organization: view.organizationName, name: view.sponsorName })}</p>
      <dl className="korum-trust-vault grid grid-cols-[1fr_auto] gap-2 p-4 tabular-nums">
        <dt className="font-bold text-ink-soft">{t('amount')}</dt>
        <dd className="text-end">
          <CurrencyText cents={view.amountCents} className="text-lg font-extrabold text-varsity-navy" />
        </dd>
        <dt className="font-bold text-ink-soft">{t('until')}</dt>
        <dd className="text-end font-semibold">{until}</dd>
      </dl>
      <p className="text-sm text-ink-soft">{t('ifNot')}</p>
      <SponsorLinkForm kind="duplicate" orgSlug={orgSlug} token={token} />
    </section>
  );
}
