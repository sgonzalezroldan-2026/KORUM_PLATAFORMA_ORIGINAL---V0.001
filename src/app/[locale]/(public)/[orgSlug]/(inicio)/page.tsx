import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { InitiativeCatalog } from '@/components/portal/initiative-catalog';
import { MilestonesBlock } from '@/components/portal/milestones-block';
import { PortalHero } from '@/components/portal/portal-hero';
import { PortalNav } from '@/components/portal/portal-nav';
import { JsonLd } from '@/components/seo/json-ld';
import { referralSignupPath } from '@/core/entity/referral-rules';
import { Link } from '@/i18n/navigation';
import { isLocale } from '@/i18n/routing';
import { breadcrumbJsonLd, entityJsonLd } from '@/lib/seo/json-ld';
import { absoluteUrl } from '@/lib/seo/marketing-routes';
import { entityCardVersion } from '@/lib/seo/entity-card';
import { buildPageMetadata, fitText, TITLE_MAX, TITLE_SUFFIX } from '@/lib/seo/metadata';
import { initiativePath, ogEntityUrl, portalPath } from '@/lib/seo/portal-routes';
import { publicFileSrc } from '@/services/portal/achievements-data';
import { loadPortalHome, loadPortalOrganization, loadPortalReferralCode, loadPortalSections } from '@/services/portal/portal-data';

interface PageProps {
  params: Promise<{ locale: string; orgSlug: string }>;
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { locale, orgSlug } = await params;
  if (!isLocale(locale)) return {};
  const [organization, t] = await Promise.all([loadPortalOrganization(orgSlug), getTranslations({ locale, namespace: 'portal.meta' })]);
  // El título lleva ` · KORUM` detrás: se recorta el nombre para que el conjunto quepa en los 60 caracteres de la skill de SEO.
  const room = TITLE_MAX - TITLE_SUFFIX.length - t('entityTitle', { name: '' }).length;
  return buildPageMetadata({
    locale,
    path: portalPath(orgSlug),
    title: t('entityTitle', { name: fitText(organization.name, room) }),
    description: fitText(t(`entityDescription.${organization.vertical}`, { name: organization.name }), 155),
    imageAlt: t('entityImageAlt', { name: organization.name }),
    imageUrl: ogEntityUrl(locale, orgSlug, entityCardVersion(organization)),
    noindex: !organization.indexable
  });
}

/**
 * Portada de la entidad (Entorno 1): cabecera con la barra de impacto, y el listado de iniciativas `FUNDRAISING` con los filtros ocultos.
 * Servidor: todo el contenido importante está en el HTML inicial; solo los filtros y el compartir necesitan JavaScript.
 */
export default async function PortalPage({ params }: PageProps) {
  const { locale, orgSlug } = await params;
  if (!isLocale(locale)) notFound();
  setRequestLocale(locale);

  const [organization, home, t, shown, referralCode] = await Promise.all([
    loadPortalOrganization(orgSlug),
    loadPortalHome(orgSlug, locale, new Date()),
    getTranslations({ locale, namespace: 'portal' }),
    loadPortalSections(orgSlug),
    loadPortalReferralCode(orgSlug)
  ]);
  const urls = Object.fromEntries(home.cards.map((card) => [card.id, absoluteUrl(locale, initiativePath(orgSlug, card.id))]));
  const description = t(`meta.entityDescription.${organization.vertical}`, { name: organization.name });

  return (
    <div className="space-y-6">
      <JsonLd
        data={[
          breadcrumbJsonLd(locale, [{ name: t('breadcrumb.home'), path: '/' }, { name: organization.name, path: portalPath(orgSlug) }]),
          entityJsonLd(locale, { slug: orgSlug, name: organization.name, vertical: organization.vertical, city: organization.city, postalCode: organization.postalCode, province: organization.province, description })
        ]}
      />
      <PortalHero
        orgSlug={orgSlug}
        name={organization.name}
        vertical={organization.vertical}
        accent={organization.brandPrimary}
        logoSrc={organization.logoFileId ? publicFileSrc(organization.logoFileId) : null}
        bannerSrc={organization.bannerFileId ? publicFileSrc(organization.bannerFileId) : null}
        contentLang={home.contentLang}
        huchaMode={home.huchaMode}
        impact={home.impact}
      />
      <PortalNav orgSlug={orgSlug} current="initiatives" shown={shown} />
      <InitiativeCatalog orgSlug={orgSlug} entityName={organization.name} cards={home.cards} urls={urls} groups={home.groups} contentLang={home.contentLang} />
      {/* Los hitos de la comunidad y los sellos del curso (Sprint 5.27b): debajo de las iniciativas, que son lo que se viene a hacer; llegan ya resueltos con el interruptor de la entidad. */}
      {home.milestones ? <MilestonesBlock block={home.milestones} orgSlug={orgSlug} entityName={organization.name} locale={locale} /> : null}
      {/* Invitación discreta a otra comunidad (Sprint 5.25c, R-25): con el código de esta entidad, si se puede enseñar. */}
      <p className="border-t border-patio-rule pt-4 text-center text-sm text-ink-soft">
        <Link href={referralSignupPath(referralCode)} className="inline-flex min-h-11 items-center underline underline-offset-4" data-testid="recommend-line">
          {t('recommendLine')}
        </Link>
      </p>
    </div>
  );
}
