import type { Metadata } from 'next';
import { hasLocale } from 'next-intl';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { RegistrationWizard } from '@/components/auth/registration-wizard';
import { formatBps, formatCents } from '@/core/finance/money';
import { Link } from '@/i18n/navigation';
import { routing } from '@/i18n/routing';
import { buildPageMetadata } from '@/lib/seo/metadata';
import { siteUrl } from '@/lib/seo/marketing-routes';
import { getPublicPlatformConfig } from '@/services/marketing/public-config';
import { currentRegistrationLegal } from '@/core/onboarding/community-registration';
import { getPrisma } from '@/lib/prisma';
import { REFERRAL_INPUT_MAX, REFERRAL_PARAM } from '@/core/entity/referral-rules';
import { firstParam } from '@/lib/search-params';
import { legalMarkerValues } from '@/services/legal/legal-page-data';

// Página pública e indexable (ficha 3.2). Las versiones de los textos que se aceptan se leen en cada visita (Sprint 5.10a): una página guardada desde la
// compilación, sin base de datos, diría que aún no hay condiciones publicadas. Si al enviar ya hay otra versión, el servidor la devuelve y el formulario la enseña.
export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) return {};
  const t = await getTranslations({ locale, namespace: 'registration' });
  return buildPageMetadata({ locale, path: '/registro-comunidad', title: t('metaTitle'), description: t('metaDescription'), imageAlt: t('metaTitle'), ogPage: 'home' });
}

export default async function RegisterPage({ params, searchParams }: { params: Promise<{ locale: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { locale } = await params;
  // El enlace de una entidad trae su código puesto (`?recomienda=`): se enseña, y quien da de alta puede borrarlo.
  const referral = firstParam((await searchParams)[REFERRAL_PARAM]).slice(0, REFERRAL_INPUT_MAX);
  if (!hasLocale(routing.locales, locale)) notFound();
  setRequestLocale(locale);
  const t = await getTranslations({ locale, namespace: 'registration' });
  const [{ pricing }, legal, markers] = await Promise.all([getPublicPlatformConfig(), currentRegistrationLegal(getPrisma(), locale), legalMarkerValues(getPrisma())]);

  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-6 px-4 py-10">
      <header className="flex flex-col gap-3">
        <h1 className="font-joy text-3xl font-bold text-varsity-navy md:text-4xl">{t('title')}</h1>
        <p className="text-lg text-ink">{t('intro', { exempt: formatCents(pricing.exemptLimitCents, locale), exemptMonths: String(pricing.exemptionValidityMonths) })}</p>
        <p className="text-ink-soft">
          {t('haveAccount')}{' '}
          <Link href="/login" className="font-bold text-varsity-navy underline underline-offset-4">
            {t('login')}
          </Link>
        </p>
      </header>
      <section aria-label={t('formLabel')} className="korum-trust-vault p-5 md:p-8">
        {legal ? (
          <RegistrationWizard initialReferralCode={referral} exemptLimitCents={pricing.exemptLimitCents} exemptTerms={{ months: String(pricing.exemptionValidityMonths), capPct: formatBps(pricing.exemptCapPerCampaignBps, locale), cap: formatCents(pricing.exemptCapPerCampaignCents, locale) }} appHost={siteUrl().replace(/^https?:\/\//, '')} legal={legal.versions} legalContact={{ company: markers.legalName ?? null, privacyEmail: markers.privacyEmail ?? null }} />
        ) : (
          // Sin condiciones para entidades ni contrato de encargo publicados no hay nada que aceptar: el alta espera (Sprint 5.10a).
          <p role="status" className="text-ink" data-testid="registration-legal-unavailable">
            {t('legalUnavailable')}
          </p>
        )}
      </section>
    </div>
  );
}
