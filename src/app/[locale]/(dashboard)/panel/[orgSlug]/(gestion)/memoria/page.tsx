import type { Metadata } from 'next';
import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { CourseReportActions } from '@/components/panel/course-report-actions';
import { formatCents, formatCount } from '@/core/finance/money';
import { isForProfitSchool } from '@/core/onboarding/for-profit-school';
import { localizeRow } from '@/core/public/view-model';
import { Link } from '@/i18n/navigation';
import type { Locale } from '@/i18n/routing';
import { requirePanelAccess } from '@/lib/auth/guards';
import { getPrisma } from '@/lib/prisma';
import { loadCourseReportData, type CourseAchievement } from '@/repositories/course-report.repository';
import { reportSponsorNames } from '@/services/panel/course-report.service';
import { publicFileSrc } from '@/services/portal/achievements-data';

/**
 * Memoria del curso (Sprint 5.25c, R-24): lo que la junta lleva a la asamblea, en una página y en un PDF de una hoja. Sin importes por curso ni nombres de
 * familias. Dinámica: depende de la sesión.
 */
export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: { params: Promise<{ locale: Locale }> }): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: 'panel.courseReport' });
  return { title: t('title') };
}

function ListBlock({ id, title, items, empty }: { id: string; title: string; items: string[]; empty: string }) {
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2">
      <h2 id={id} className="font-corp text-xl font-extrabold text-varsity-navy">
        {title}
      </h2>
      {items.length === 0 ? (
        <p className="text-sm text-ink-soft">{empty}</p>
      ) : (
        <ul className="list-inside list-disc text-sm text-varsity-navy">
          {items.map((item, index) => (
            <li key={`${index}-${item}`}>{item}</li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Las fotos que saldrán en la hoja, para revisarlas antes de descargarla. */
function AchievementPhotos({ achievement, title, labels }: { achievement: CourseAchievement; title: string; labels: { before: string; after: string } }) {
  const photos = [
    { photo: achievement.before, label: labels.before },
    { photo: achievement.after, label: labels.after }
  ].flatMap(({ photo, label }) => (photo ? [{ src: publicFileSrc(photo.id), label }] : []));
  if (photos.length === 0) return null;
  return (
    <div className="grid max-w-md grid-cols-2 gap-2">
      {photos.map(({ src, label }) => (
        <figure key={label} className="flex flex-col gap-1">
          {/* La ruta pública ya sirve la imagen reescrita y a su tamaño. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={src} alt={`${label}: ${title}`} width={400} height={300} loading="lazy" decoding="async" className="aspect-4/3 w-full rounded-lg object-cover" />
          <figcaption className="text-xs font-bold text-ink-soft">{label}</figcaption>
        </figure>
      ))}
    </div>
  );
}

export default async function CourseReportPage({ params, searchParams }: { params: Promise<{ locale: Locale; orgSlug: string }>; searchParams: Promise<{ curso?: string | string[] }> }) {
  const { locale, orgSlug } = await params;
  setRequestLocale(locale);
  const { actor, organization } = await requirePanelAccess(locale, orgSlug);
  const requested = (await searchParams).curso;
  const [data, t, tStamps, format] = await Promise.all([
    loadCourseReportData(getPrisma(), actor, organization.id, typeof requested === 'string' ? requested : null, new Date()),
    getTranslations({ locale, namespace: 'panel.courseReport' }),
    getTranslations({ locale, namespace: 'milestones' }),
    getFormatter({ locale })
  ]);
  const baseHref = `/api/panel/memoria?${new URLSearchParams({ org: organization.slug, lang: locale, curso: data.course }).toString()}`;

  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-8 px-4 py-8">
      <header className="flex flex-col gap-2 border-b border-varsity-line pb-5">
        <h1 className="korum-section-title text-2xl sm:text-3xl">{t('title')}</h1>
        <p className="max-w-3xl text-ink-soft">{t('intro')}</p>
      </header>

      {data.courses.length > 1 ? (
        <nav aria-label={t('courseLabel')}>
          <ul className="flex flex-wrap gap-2">
            {data.courses.map((course) => (
              <li key={course}>
                <Link
                  href={`/panel/${organization.slug}/memoria?curso=${course}`}
                  aria-current={course === data.course ? 'page' : undefined}
                  className={`inline-flex min-h-11 items-center rounded-xl border-2 px-4 font-corp text-sm font-extrabold tabular-nums ${course === data.course ? 'border-varsity-navy bg-varsity-navy text-varsity-ivory' : 'border-varsity-navy/30 bg-white text-varsity-navy'}`}
                >
                  {t('courseOption', { course })}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
      ) : null}

      <section aria-labelledby="report-download" className="korum-trust-vault flex flex-col gap-4 rounded-2xl p-5">
        <h2 id="report-download" className="font-corp text-xl font-extrabold text-varsity-navy">
          {t('sheetTitle', { course: data.course })}
        </h2>
        <dl className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          {[
            { label: t('pdf.figures.achievements', { count: data.totals.achievements }), value: formatCount(data.totals.achievements, locale) },
            { label: t('pdf.figures.contributions', { count: data.totals.contributions }), value: formatCount(data.totals.contributions, locale) },
            { label: t('pdf.figures.raised'), value: formatCents(data.totals.raisedCents, locale) }
          ].map((figure) => (
            <div key={figure.label} className="flex flex-col-reverse rounded-xl border-2 border-varsity-navy/15 bg-white p-3">
              <dt className="text-sm text-ink-soft">{figure.label}</dt>
              <dd className="font-corp text-2xl font-extrabold tabular-nums text-varsity-navy">{figure.value}</dd>
            </div>
          ))}
        </dl>
        <CourseReportActions baseHref={baseHref} fileName={t('pdf.fileName', { course: data.course })} shareTitle={t('pdf.title', { course: data.course })} />
      </section>

      {/* Los sellos del curso con su fecha (Sprint 5.27b, decisión 269): de la entidad en conjunto, sin importes ni nombres, y solo si no apagó los hitos. */}
      <section aria-labelledby="report-seals" className="flex flex-col gap-3" data-testid="report-seals">
        <h2 id="report-seals" className="font-corp text-xl font-extrabold text-varsity-navy">
          {t('milestones.heading')}
        </h2>
        {data.milestones === null ? (
          <>
            <p className="text-sm text-ink-soft">{t('milestones.off')}</p>
            <Link href={`/panel/${organization.slug}/ajustes#grupos`} className="inline-flex min-h-11 w-fit items-center font-bold text-varsity-navy underline underline-offset-4">
              {t('milestones.offAction')}
            </Link>
          </>
        ) : data.milestones.stamps.length === 0 ? (
          <p className="text-sm text-ink-soft">{t('pdf.sealsEmpty')}</p>
        ) : (
          <ul className="korum-notebook-sheet flex flex-col gap-3">
            {data.milestones.stamps.map((stamp) => (
              <li key={stamp.key} className="flex flex-col gap-1" data-milestone={stamp.key}>
                <span className="korum-stamp-badge w-fit text-sm uppercase">{tStamps(`stamp.${stamp.key}`)}</span>
                <span className="text-sm text-ink-soft">
                  {[stamp.at ? format.dateTime(stamp.at, { dateStyle: 'long', timeZone: 'Europe/Madrid' }) : null, stamp.groups ? t('milestones.groups', { count: stamp.groups }) : null].filter(Boolean).join(' · ')}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="report-achievements" className="flex flex-col gap-3">
        <h2 id="report-achievements" className="font-corp text-xl font-extrabold text-varsity-navy">
          {t('pdf.achievementsHeading')}
        </h2>
        {data.achievements.length === 0 ? (
          <>
            <p className="text-sm text-ink-soft">{t('pdf.achievementsEmpty')}</p>
            <Link href={`/panel/${organization.slug}/estudio`} className="inline-flex min-h-11 w-fit items-center font-bold text-varsity-navy underline underline-offset-4">
              {t(isForProfitSchool(organization.legalForm) ? 'openStudioSchool' : 'openStudio')}
            </Link>
          </>
        ) : (
          <>
            <ul className="flex flex-col gap-4">
              {data.achievements.map((achievement) => {
                const title = localizeRow({ title: achievement.title, description: '', translationsJson: achievement.translationsJson }, locale, data.entity.contentLocale).row.title;
                return (
                  <li key={achievement.id} className="flex flex-col gap-2">
                    <p className="text-sm font-bold text-varsity-navy">{title}</p>
                    <AchievementPhotos achievement={achievement} labels={{ before: t('pdf.before'), after: t('pdf.after') }} title={title} />
                    {achievement.settled ? null : <p className="text-xs text-ink-soft">{t('photosLater')}</p>}
                  </li>
                );
              })}
            </ul>
            <Link href={`/panel/${organization.slug}/logros`} className="inline-flex min-h-11 w-fit items-center font-bold text-varsity-navy underline underline-offset-4">
              {t('addPhotos')}
            </Link>
          </>
        )}
      </section>
      <ListBlock id="report-ideas" title={t('pdf.ideasHeading')} empty={t('pdf.emptyIdeas')} items={data.ideas} />
      <ListBlock id="report-sponsors" title={t('pdf.sponsorsHeading')} empty={t('pdf.emptyList')} items={reportSponsorNames(data)} />
      <ListBlock id="report-signers" title={t('pdf.signersHeading')} empty={t('pdf.emptyList')} items={data.signers.map((signer) => `${signer.name} · ${signer.roleLabel?.trim() || t(`pdf.roles.${signer.role}`)}`)} />

      <section aria-labelledby="report-handover" className="flex flex-col gap-2 border-t-2 border-varsity-navy/10 pt-6">
        <h2 id="report-handover" className="font-corp text-xl font-extrabold text-varsity-navy">
          {t('handover.title')}
        </h2>
        <p className="max-w-3xl text-sm text-ink-soft">{t('handover.body')}</p>
        <Link href={`/panel/${organization.slug}/ajustes#equipo`} className="inline-flex min-h-11 w-fit items-center justify-center rounded-xl border-2 border-varsity-navy px-5 font-extrabold text-varsity-navy">
          {t('handover.action')}
        </Link>
      </section>
    </div>
  );
}
