import type { Metadata } from 'next';
import { CLOSING_FORMAT } from '@/lib/closing-format';
import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { PortalNav } from '@/components/portal/portal-nav';
import { ON_DARK_OUTLINE, PortalPageHeader } from '@/components/portal/portal-page-header';
import { Icon } from '@/components/ui/icon';
import { SponsorCard } from '@/components/portal/sponsor-card';
import { JsonLd } from '@/components/seo/json-ld';
import { EmptyState } from '@/components/ui/empty-state';
import { localizeRow } from '@/core/public/view-model';
import { thankedSponsorNames } from '@/core/sponsors/sponsor-thanks';
import { sortSponsorsByLevel, type SponsorLevel } from '@/core/sponsors/sponsorship-rules';
import { Link } from '@/i18n/navigation';
import { isLocale } from '@/i18n/routing';
import { breadcrumbJsonLd } from '@/lib/seo/json-ld';
import { absoluteUrl } from '@/lib/seo/marketing-routes';
import { entityCardVersion } from '@/lib/seo/entity-card';
import { buildPageMetadata, fitText, TITLE_MAX, TITLE_SUFFIX } from '@/lib/seo/metadata';
import { checkoutPath, entitySponsorshipPath, ogEntityUrl, portalPath, sponsorsPath } from '@/lib/seo/portal-routes';
import { publicLogoSrc } from '@/services/portal/achievements-data';
import { loadCurrentSponsorDirectory, loadPortalOrganization, loadPortalSections } from '@/services/portal/portal-data';

interface PageProps {
  params: Promise<{ locale: string; orgSlug: string }>;
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { locale, orgSlug } = await params;
  if (!isLocale(locale)) return {};
  const [organization, t] = await Promise.all([loadPortalOrganization(orgSlug), getTranslations({ locale, namespace: 'portal.meta' })]);
  const room = TITLE_MAX - TITLE_SUFFIX.length - t('sponsorsTitle', { name: '' }).length;
  return buildPageMetadata({
    locale,
    path: sponsorsPath(orgSlug),
    title: t('sponsorsTitle', { name: fitText(organization.name, room) }),
    description: fitText(t('sponsorsDescription', { name: organization.name }), 155),
    imageAlt: t('entityImageAlt', { name: organization.name }),
    imageUrl: ogEntityUrl(locale, orgSlug, entityCardVersion(organization)),
    noindex: !organization.indexable
  });
}

/**
 * Comercios amigos (`id="fview-comercios"` del prototipo; QA-F05, QA-COM12). Lo primero, **qué recibe un comercio** según el modo de la entidad (revisión
 * R-42) y las campañas que puede elegir (hasta seis, primero las que antes cierran). Después, los comercios de publicidad por categoría y siempre en el orden
 * ORO > PLATA > BRONCE, con su ventaja, y, si la entidad lo activa, el agradecimiento **solo con el nombre** a los que donan, en orden alfabético y durante
 * 12 meses (Sprint 5.16b, decisiones 23 y 115). **Nunca importes ni gestión**. Servidor: todo el contenido está en el HTML inicial.
 */
export default async function SponsorsPage({ params }: PageProps) {
  const { locale, orgSlug } = await params;
  if (!isLocale(locale)) notFound();
  setRequestLocale(locale);

  const [organization, directory, t, nav, format, shown] = await Promise.all([
    loadPortalOrganization(orgSlug),
    loadCurrentSponsorDirectory(orgSlug),
    getTranslations({ locale, namespace: 'portal.sponsors' }),
    getTranslations({ locale, namespace: 'portal' }),
    getFormatter({ locale }),
    loadPortalSections(orgSlug)
  ]);
  const sponsors = sortSponsorsByLevel(directory.sponsors);
  const thanked = thankedSponsorNames(directory.thanked, organization.contentLocale, directory.thankedHidden);
  const pageUrl = absoluteUrl(locale, sponsorsPath(orgSlug));
  const campaigns = directory.sponsorable.map((row) => localizeRow(row, locale, organization.contentLocale));
  const only = campaigns.length === 1 ? campaigns[0] : undefined;
  // Con una sola campaña, el botón abre su pago; con varias, lleva a la lista para elegir (revisión R-42). Un colegio con ánimo de lucro se patrocina a él
  // mismo, sin campaña (Sprint 5.22b, decisión 244).
  const schoolCollaborate = directory.entitySponsorship ? entitySponsorshipPath(orgSlug) : null;
  const collaborate = directory.forProfitSchool ? schoolCollaborate : only ? `${checkoutPath(orgSlug, only.row.id)}?modo=comercio` : campaigns.length > 1 ? '#campanas' : null;
  // Un colegio con ánimo de lucro solo tiene publicidad (decisión 243): aunque aún no la haya declarado, la página no le habla de donaciones.
  const donation = directory.mode === 'DONATION' && !directory.forProfitSchool;
  const contentLang = organization.contentLocale === locale ? undefined : organization.contentLocale;
  const gets = donation
    ? (['donationWhole', directory.certificate ? 'donationCertificate' : 'donationReceipt', 'donationInvoice', 'donationThanks'] as const)
    : ([directory.forProfitSchool ? 'advertisingWholeSchool' : 'advertisingWhole', 'advertisingBadge', 'advertisingPerk', 'advertisingInvoice'] as const);
  const collaborateLink = (className: string) =>
    collaborate === null ? null : collaborate.startsWith('#') ? (
      <a href={collaborate} className={className} data-testid="sponsor-cta">
        <Icon name="store" />
        {t('collaborate')}
      </a>
    ) : (
      <Link href={collaborate} prefetch={false} className={className} data-testid="sponsor-cta">
        <Icon name="store" />
        {t(directory.forProfitSchool ? 'sponsorSchool' : 'collaborate')}
      </Link>
    );

  return (
    <div className="space-y-6">
      <JsonLd data={[breadcrumbJsonLd(locale, [{ name: nav('breadcrumb.home'), path: '/' }, { name: organization.name, path: portalPath(orgSlug) }, { name: t('breadcrumb'), path: sponsorsPath(orgSlug) }])]} />
      <PortalNav orgSlug={orgSlug} current="sponsors" shown={shown} />

      <PortalPageHeader
        titleId="sponsors-title"
        badge={t('badge')}
        title={t('title', { name: organization.name })}
        actions={
          <>
            <a href={`https://wa.me/?text=${encodeURIComponent(`${t('sharePage', { name: organization.name })} ${pageUrl}`)}`} target="_blank" rel="noopener noreferrer" className={ON_DARK_OUTLINE}>
              <Icon name="share" />
              {t('share')}
            </a>
            {collaborateLink('tactile-btn')}
          </>
        }
      >
        <p>{t(donation ? 'introDonation' : 'intro')}</p>
      </PortalPageHeader>

      <div className="mobile-stack grid gap-5 md:grid-cols-2">
        <section aria-labelledby="sponsors-gets" className="korum-card space-y-3" data-testid="sponsor-gets" data-mode={directory.mode}>
          <h2 id="sponsors-gets" className="korum-section-title text-lg">
            {t('gets.title')}
          </h2>
          <p className="text-sm text-ink-soft">{t(donation ? 'gets.donationIntro' : 'gets.advertisingIntro', { name: organization.name })}</p>
          <ul className="list-disc space-y-1.5 ps-5 text-sm text-ink">
            {gets.map((key) => (
              <li key={key}>{t(`gets.${key}`, { name: organization.name })}</li>
            ))}
          </ul>
        </section>

        {directory.forProfitSchool ? (
          <section aria-labelledby="sponsors-school" className="korum-card space-y-3" data-testid="sponsor-school">
            <h2 id="sponsors-school" className="korum-section-title text-lg">
              {t('school.title', { name: organization.name })}
            </h2>
            <p className="text-sm text-ink-soft">{t(directory.entitySponsorship ? 'school.open' : 'school.closed', { name: organization.name })}</p>
          </section>
        ) : (
        <section id="campanas" aria-labelledby="sponsors-campaigns" className="korum-card scroll-mt-4 space-y-3">
          <h2 id="sponsors-campaigns" className="korum-section-title text-lg">
            {t('campaigns.title')}
          </h2>
          {campaigns.length === 0 ? (
            <p className="text-sm text-ink-soft">{t('campaigns.none', { name: organization.name })}</p>
          ) : (
            <ul className="space-y-2" aria-label={t('campaigns.title')}>
              {campaigns.map(({ row, lang }) => (
                <li key={row.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-varsity-line bg-varsity-sand/60 p-3">
                  <div className="min-w-0">
                    <p lang={lang} className="font-bold text-ink wrap-anywhere">
                      {row.title}
                    </p>
                    <p className="text-sm text-ink-soft">{t('campaigns.until', { date: format.dateTime(row.closesAt, CLOSING_FORMAT) })}</p>
                  </div>
                  <Link href={`${checkoutPath(orgSlug, row.id)}?modo=comercio`} prefetch={false} className="korum-btn-navy" data-testid="sponsor-campaign-cta">
                    {t('campaigns.cta')}
                    <span className="sr-only">{`: ${row.title}`}</span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>
        )}
      </div>

      {sponsors.length > 0 ? (
        <section aria-labelledby="sponsors-friends" className="space-y-3">
          <h2 id="sponsors-friends" className="korum-section-title text-xl">
            {t('listLabel')}
          </h2>
          <ul className="mobile-stack grid gap-5 md:grid-cols-2 lg:grid-cols-3" aria-label={t('listLabel')}>
            {sponsors.map((sponsor) => (
              <li key={sponsor.id} className="flex">
                <SponsorCard sponsor={{ id: sponsor.id, name: sponsor.name, sector: sponsor.sector, level: sponsor.categoryLevel as SponsorLevel, promo: sponsor.promo, code: sponsor.code, logoSrc: publicLogoSrc(sponsor.logoFile), tenure: sponsor.tenure }} entityName={organization.name} pageUrl={pageUrl} contentLang={contentLang} />
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {thanked.length > 0 ? (
        <section aria-labelledby="sponsors-thanks" className="korum-card space-y-3" data-testid="sponsor-thanks">
          <h2 id="sponsors-thanks" className="flex items-center gap-2 font-corp text-xl font-extrabold text-varsity-navy">
            <Icon name="heart" size={20} className="text-varsity-emerald" />
            {t('thanks.title')}
          </h2>
          <p className="text-sm text-ink-soft">{t('thanks.intro', { name: organization.name })}</p>
          <ul className="flex flex-wrap gap-2" aria-label={t('thanks.title')}>
            {thanked.map((name) => (
              <li key={name} lang={contentLang} className="rounded-full border border-emerald-400 bg-white px-3 py-1 font-bold text-emerald-950 wrap-anywhere">
                {name}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {sponsors.length === 0 && thanked.length === 0 ? (
        <EmptyState icon="🏪" title={t(donation ? 'empty.titleDonation' : 'empty.title')} description={t(donation ? 'empty.descriptionDonation' : 'empty.description')} playful />
      ) : null}
    </div>
  );
}
