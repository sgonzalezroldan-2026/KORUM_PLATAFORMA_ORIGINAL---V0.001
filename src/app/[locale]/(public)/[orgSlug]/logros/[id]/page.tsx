import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { BeforeAfter } from '@/components/achievements/before-after';
import { ImageRemovalLink } from '@/components/portal/image-removal-link';
import { PortalNav } from '@/components/portal/portal-nav';
import { JsonLd } from '@/components/seo/json-ld';
import { referralSignupPath } from '@/core/entity/referral-rules';
import { Link } from '@/i18n/navigation';
import { isLocale } from '@/i18n/routing';
import { breadcrumbJsonLd } from '@/lib/seo/json-ld';
import { buildPageMetadata, DESCRIPTION_MAX, fitText, TITLE_MAX, TITLE_SUFFIX } from '@/lib/seo/metadata';
import { achievementPath, achievementsPath, INITIATIVE_ID_PATTERN, ogInitiativeUrl, portalPath } from '@/lib/seo/portal-routes';
import { loadAchievement } from '@/services/portal/achievements-data';
import { loadPortalOrganization, loadPortalReferralCode, loadPortalSections } from '@/services/portal/portal-data';

interface PageProps {
  params: Promise<{ locale: string; orgSlug: string; id: string }>;
}

/** Se genera al visitarla y se guarda como la portada (el `revalidate` del portal): sin esta función vacía, Next la pintaría en cada petición. */
export function generateStaticParams() {
  return [];
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { locale, orgSlug, id } = await params;
  if (!isLocale(locale) || !INITIATIVE_ID_PATTERN.test(id)) return {};
  const [organization, achievement, t] = await Promise.all([loadPortalOrganization(orgSlug), loadAchievement(orgSlug, Number(id), locale), getTranslations({ locale, namespace: 'portal.meta' })]);
  return buildPageMetadata({
    locale,
    path: achievementPath(orgSlug, achievement.card.id),
    // El logro va delante: es lo que distingue cada página en las pestañas y en los buscadores.
    title: fitText(t('storyTitle', { title: achievement.card.title, name: organization.name }), TITLE_MAX - TITLE_SUFFIX.length),
    description: fitText(t('storyDescription', { title: achievement.card.title, name: organization.name }), DESCRIPTION_MAX),
    imageAlt: t('storyImageAlt', { title: achievement.card.title }),
    imageUrl: ogInitiativeUrl(locale, achievement.card.id, Math.max(achievement.updatedAt.getTime(), organization.updatedAt.getTime())),
    noindex: !organization.indexable
  });
}

/**
 * «Así lo consiguió {entidad}» (Sprint 5.25c, R-25): un logro contado en su propia página, para compartirlo y para que otra comunidad lo vea. Solo lo que ya es
 * público en los logros y en la ficha: sin personas, sin cursos y sin comparaciones. Termina invitando a otra entidad, con el código de esta.
 */
export default async function AchievementStoryPage({ params }: PageProps) {
  const { locale, orgSlug, id } = await params;
  if (!isLocale(locale) || !INITIATIVE_ID_PATTERN.test(id)) notFound();
  setRequestLocale(locale);
  const [organization, achievement, referralCode, shown, t, nav] = await Promise.all([
    loadPortalOrganization(orgSlug),
    loadAchievement(orgSlug, Number(id), locale),
    loadPortalReferralCode(orgSlug),
    loadPortalSections(orgSlug),
    getTranslations({ locale, namespace: 'portal.achievements' }),
    getTranslations({ locale, namespace: 'portal' })
  ]);
  const { card, contributions, selfBoostShown } = achievement;

  return (
    <div className="space-y-6">
      <JsonLd
        data={[
          breadcrumbJsonLd(locale, [
            { name: nav('breadcrumb.home'), path: '/' },
            { name: organization.name, path: portalPath(orgSlug) },
            { name: t('breadcrumb'), path: achievementsPath(orgSlug) },
            { name: card.title, path: achievementPath(orgSlug, card.id) }
          ])
        ]}
      />
      <PortalNav orgSlug={orgSlug} current="achievements" shown={shown} />

      <article data-testid="achievement-story" className="flex flex-col gap-4 rounded-3xl border border-patio-rule bg-white p-5 shadow-sm">
        <header className="flex flex-col gap-2">
          <p className="w-fit rounded-full bg-emerald-100 px-3 py-1 text-xs font-extrabold text-emerald-900">
            <span aria-hidden="true">{'🎉 '}</span>
            {t('raised', { amount: card.raised })}
            {` · ${t('story.contributions', { count: contributions })}`}
          </p>
          <h1 className="font-joy text-2xl font-bold text-varsity-navy wrap-anywhere">{t('story.title', { entity: organization.name })}</h1>
          <h2 lang={card.lang} className="font-joy text-xl font-bold text-varsity-navy wrap-anywhere">
            {card.title}
          </h2>
        </header>
        {selfBoostShown ? (
          <p className="text-sm font-semibold text-varsity-navy" data-testid="story-self-boost">
            {nav('detail.selfBoost')}
          </p>
        ) : null}
        <p lang={card.lang} className="whitespace-pre-line text-ink-soft wrap-anywhere">
          {card.description}
        </p>
        {card.thanksMessage ? (
          <p lang={card.lang} className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm italic text-emerald-950 wrap-anywhere">
            <span aria-hidden="true">{'💬 '}</span>
            <strong className="not-italic">{t('thanksFrom')}</strong>
            {` «${card.thanksMessage}»`}
          </p>
        ) : null}
        {card.beforeSrc || card.afterSrc ? (
          <>
            <BeforeAfter title={card.title} beforeSrc={card.beforeSrc} afterSrc={card.afterSrc} />
            <ImageRemovalLink orgSlug={orgSlug} about={card.title} />
          </>
        ) : null}
        <Link href={card.href} className="inline-flex min-h-11 w-fit items-center font-bold text-varsity-navy underline underline-offset-4">
          {t('viewInitiative')}
        </Link>
      </article>

      <section aria-labelledby="story-recommend" className="flex flex-col gap-3 rounded-3xl border-2 border-varsity-navy/15 bg-varsity-ivory p-6">
        <h2 id="story-recommend" className="font-joy text-xl font-bold text-varsity-navy">
          {t('story.cta.title')}
        </h2>
        <p className="max-w-2xl text-ink-soft">{t('story.cta.body')}</p>
        <Link
          href={referralCode ? referralSignupPath(referralCode) : '/registro-comunidad'}
          className="inline-flex min-h-11 w-fit items-center justify-center rounded-xl bg-varsity-navy px-5 font-extrabold text-white hover:bg-varsity-navy-deep"
        >
          {t('story.cta.action')}
        </Link>
      </section>
    </div>
  );
}
