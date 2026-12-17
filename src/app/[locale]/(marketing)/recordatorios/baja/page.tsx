import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { ReminderOptOutForm } from '@/components/marketing/reminder-opt-out-form';
import { EmptyState } from '@/components/ui/empty-state';
import { getEnv } from '@/config/env';
import { Link } from '@/i18n/navigation';
import { isLocale } from '@/i18n/routing';
import { getPrisma } from '@/lib/prisma';
import { firstParam } from '@/lib/search-params';
import { loadReminderOptOutView } from '@/services/account/entity-reminder-preference.service';

interface PageProps {
  params: Promise<{ locale: string }>;
  searchParams: Promise<{ t?: string | string[] }>;
}

/** Depende del enlace de cada persona: nunca se genera ni se guarda en caché. */
export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale: isLocale(locale) ? locale : 'es', namespace: 'portal.reminderOptOut' });
  // `strict-origin` y no `no-referrer`: con este, el formulario enviado sin JavaScript (o antes de que cargue) sale con `Origin: null` y Next lo rechaza. Así se manda solo el origen, sin la ruta ni la firma.
  return { title: t('metaTitle'), robots: { index: false, follow: false }, referrer: 'strict-origin' };
}

/**
 * Baja de los recordatorios de KORUM a las entidades (Sprint 5.25d; LSSI art. 21.2). El botón hace falta pulsarlo: abrir el enlace no cambia nada (un lector de
 * correo que abre los enlaces por su cuenta no da de baja). Gratis y sin cuenta.
 */
export default async function ReminderOptOutPage({ params, searchParams }: PageProps) {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();
  setRequestLocale(locale);
  const [t, search] = await Promise.all([getTranslations({ locale, namespace: 'portal.reminderOptOut' }), searchParams]);
  const token = firstParam(search.t);
  const view = await loadReminderOptOutView(getPrisma(), getEnv().DATA_HMAC_SECRET, token);
  const home = (
    <Link href="/" className="tactile-btn">
      {t('home')}
    </Link>
  );
  if (view === 'INVALID') return <EmptyState icon="✉️" title={t('invalid.title')} description={t('invalid.description')} headingLevel={1} role="alert" action={home} />;
  if (view === 'DONE') return <EmptyState icon="✅" title={t('done.title')} description={t('done.text')} headingLevel={1} action={home} />;

  return (
    <section className="mobile-stack mx-auto flex max-w-xl flex-col gap-4 px-4 py-8" aria-labelledby="reminder-optout-title">
      <h1 id="reminder-optout-title" className="font-joy text-3xl font-bold text-varsity-navy">
        {t('title')}
      </h1>
      <p className="text-ink">{t('intro')}</p>
      <ul className="list-disc space-y-1 ps-5 text-ink-soft">
        <li>{t('stops')}</li>
        <li>{t('keeps')}</li>
      </ul>
      <ReminderOptOutForm token={token} />
    </section>
  );
}
