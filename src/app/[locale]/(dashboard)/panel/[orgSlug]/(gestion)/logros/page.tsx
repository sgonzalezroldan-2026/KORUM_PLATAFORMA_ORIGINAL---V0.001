import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { isForProfitSchool } from '@/core/onboarding/for-profit-school';
import { AchievementPhotoForm } from '@/components/panel/achievement-photo-form';
import { RecommendSection } from '@/components/panel/recommend-section';
import { EmptyState } from '@/components/ui/empty-state';
import { Link } from '@/i18n/navigation';
import type { Locale } from '@/i18n/routing';
import { requirePanelAccess } from '@/lib/auth/guards';
import { getPrisma } from '@/lib/prisma';
import { achievementsPath } from '@/lib/seo/portal-routes';
import { listAchievementWorkbench } from '@/repositories/achievements.repository';
import { loadReferralInvite } from '@/services/entity/referral-invite';
import { loadEntityStandingForPanel } from '@/services/entity/standing-view';
import { THANKS_MESSAGE_MAX } from '@/services/storage/achievement-photos.service';
import { DIRECT_UPLOAD_RULES } from '@/services/storage/direct-upload-rules';

/** Título propio de la pestaña (WCAG 2.4.2; antes heredaba el genérico de KORUM, auditoría de experiencia del 5.5a). */
export async function generateMetadata({ params }: { params: Promise<{ locale: Locale }> }): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: 'panel.achievements' });
  return { title: t('title') };
}

/**
 * Logros de la entidad (Sprint 3.6): subir las fotos Antes / Después y escribir el agradecimiento que verán las familias en
 * `/{orgSlug}/logros`. La guardia del `layout` ya exige firmante con segundo factor; el repositorio lo vuelve a comprobar para esta entidad.
 */
export default async function AchievementsWorkbenchPage({ params }: { params: Promise<{ locale: Locale; orgSlug: string }> }) {
  const { locale, orgSlug } = await params;
  setRequestLocale(locale);
  const { actor, organization } = await requirePanelAccess(locale, orgSlug);
  const [items, t] = await Promise.all([listAchievementWorkbench(getPrisma(), actor, organization.id), getTranslations({ locale, namespace: 'panel.achievements' })]);
  const school = isForProfitSchool(organization.legalForm);
  // Tras conseguir algo se ofrece recomendar KORUM (Sprint 5.25c, R-25); no a una entidad suspendida o que se va.
  const recommend = items.length === 0 ? null : await loadRecommend();

  async function loadRecommend() {
    const standing = await loadEntityStandingForPanel(getPrisma(), actor, organization.id);
    if (standing.entitySuspension !== null || standing.exit) return null;
    const [invite, tRecommend] = await Promise.all([loadReferralInvite(getPrisma(), actor, organization.id, locale), getTranslations({ locale, namespace: 'panel.recommend' })]);
    return { invite, title: tRecommend('achievementsTitle') };
  }

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-6 px-4 py-8">
      <header className="flex flex-col gap-2 border-b border-varsity-line pb-5">
        <h1 className="korum-section-title text-2xl sm:text-3xl">{t('title')}</h1>
        <p className="max-w-3xl text-ink-soft">{t(school ? 'introSchool' : 'intro')}</p>
        <Link href={achievementsPath(organization.slug)} className="inline-flex min-h-11 items-center font-bold text-varsity-navy underline underline-offset-4">
          {t('viewPublic')}
        </Link>
      </header>

      {items.length === 0 ? (
        <EmptyState icon="📷" title={t('empty.title')} description={t(school ? 'empty.descriptionSchool' : 'empty.description')} playful />
      ) : (
        <ul className="mobile-stack grid gap-5 lg:grid-cols-2" aria-label={t('listLabel')}>
          {items.map((item) => (
            <li key={item.id}>
              <AchievementPhotoForm
                orgSlug={organization.slug}
                initiativeId={item.id}
                title={item.title}
                hasBefore={item.beforeFileId !== null}
                hasAfter={item.afterFileId !== null}
                thanksMessage={item.thanksMessage ?? ''}
                maxBytes={DIRECT_UPLOAD_RULES.INITIATIVE_BEFORE.maxBytes}
                thanksMax={THANKS_MESSAGE_MAX}
                forProfitSchool={school}
                visibleToFamilies={item.status === 'CLOSED'}
              />
            </li>
          ))}
        </ul>
      )}

      {recommend ? (
        <section aria-labelledby="achievements-recommend" className="flex max-w-3xl flex-col gap-3 border-t-2 border-varsity-navy/10 pt-6">
          <h2 id="achievements-recommend" className="font-corp text-xl font-extrabold text-varsity-navy">
            {recommend.title}
          </h2>
          <RecommendSection locale={locale} invite={recommend.invite} />
        </section>
      ) : null}
    </div>
  );
}
