import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { ActivationSection, AttentionSection, EntitiesSection, FamilySection, FeedbackSection, MotivesSection } from '@/components/admin/metrics/metrics-sections';
import { METRIC_PERIODS, parsePeriod } from '@/core/measure/metrics-rules';
import { Link } from '@/i18n/navigation';
import type { Locale } from '@/i18n/routing';
import { requireSuperadminAccess } from '@/lib/auth/guards';
import { getPrisma } from '@/lib/prisma';
import { firstParam } from '@/lib/search-params';
import { getConsoleMetrics } from '@/repositories/console-metrics.repository';

export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: { params: Promise<{ locale: Locale }> }): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: 'admin.metrics' });
  return { title: t('metaTitle') };
}

/**
 * Medición del negocio (Sprint 5.26, P19; R-28, R-34 y R-36): el recorrido de las familias, por qué aportan, la activación de la aportación voluntaria, el embudo de
 * las entidades y las dos listas de atención, con las metas del piloto al lado. Todo sale de la base de datos y son totales: sin ninguna persona. Abrirla queda en la auditoría.
 */
export default async function AdminMetricsPage({ params, searchParams }: { params: Promise<{ locale: Locale }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const [{ locale }, query] = await Promise.all([params, searchParams]);
  setRequestLocale(locale);
  const { actor } = await requireSuperadminAccess(locale);
  const period = parsePeriod(firstParam(query.periodo));
  const [view, t] = await Promise.all([getConsoleMetrics(getPrisma(), actor, period), getTranslations({ locale, namespace: 'admin.metrics' })]);

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6 px-4 py-8">
      <div className="flex flex-col gap-2">
        <Link href="/admin" className="inline-flex min-h-11 w-fit items-center font-bold text-varsity-navy underline">
          {t('back')}
        </Link>
        <h1 id="metrics-title" tabIndex={-1} className="font-corp text-3xl font-extrabold text-varsity-navy outline-offset-4">
          {t('title')}
        </h1>
        <p className="text-ink-soft">{t('intro')}</p>
        <p className="text-sm text-ink-soft" data-testid="metrics-plausible">
          {t(view.plausibleConnected ? 'plausibleOn' : 'plausibleOff')}
        </p>
      </div>

      <nav aria-label={t('periodLabel')} className="flex flex-wrap gap-2">
        {METRIC_PERIODS.map((option) => (
          <Link
            key={option}
            href={{ pathname: '/admin/medicion', query: { periodo: option } }}
            aria-current={option === period ? 'page' : undefined}
            data-testid={`metrics-period-${option}`}
            className={`inline-flex min-h-11 items-center rounded-full border-2 border-varsity-navy px-4 font-semibold ${option === period ? 'bg-varsity-navy text-white' : 'bg-white text-varsity-navy hover:bg-varsity-navy/5'}`}
          >
            {t(`periods.${option}`)}
          </Link>
        ))}
      </nav>

      <FamilySection view={view} locale={locale} />
      <MotivesSection view={view} locale={locale} />
      <ActivationSection view={view} locale={locale} />
      <EntitiesSection view={view} locale={locale} />
      <FeedbackSection view={view} locale={locale} />
      <AttentionSection view={view} locale={locale} />
    </div>
  );
}
