import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { Block } from '@/components/admin/entity-action';
import { ExemptCampaigns } from '@/components/admin/exempt-campaigns';
import { ExemptPayouts } from '@/components/admin/exempt-payouts';
import { ExemptReviewTray } from '@/components/admin/exempt-review-tray';
import { EXEMPT_REVIEW_DAYS } from '@/core/studio/exempt-review-rules';
import { Link } from '@/i18n/navigation';
import type { Locale } from '@/i18n/routing';
import { requireSuperadminAccess } from '@/lib/auth/guards';
import { getPrisma } from '@/lib/prisma';
import { getConsoleExemptReviews } from '@/repositories/console.repository';

export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: { params: Promise<{ locale: Locale }> }): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: 'admin.exemptReviews' });
  return { title: t('metaTitle') };
}

/**
 * Campañas al 0 % por revisar (Sprint 5.18a3, decisiones 138 a 141): arriba, las que esperan la decisión de KORUM (con justificante primero), con su
 * decisión; debajo, las que ya recaudan al 0 %, con cómo se publicaron y la marca «texto cambiado desde la revisión»; y al final, sus liquidaciones, para
 * comprobar que el dinero fue al destino declarado (Sprint 5.20c3, N32). Abrirla queda en la auditoría; decidir pide el segundo factor reciente.
 */
export default async function AdminExemptReviewsPage({ params }: { params: Promise<{ locale: Locale }> }) {
  const { locale } = await params;
  setRequestLocale(locale);
  const { actor } = await requireSuperadminAccess(locale);
  const [view, t] = await Promise.all([getConsoleExemptReviews(getPrisma(), actor), getTranslations({ locale, namespace: 'admin.exemptReviews' })]);
  const now = new Date();

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6 px-4 py-8">
      <div className="flex flex-col gap-2">
        <Link href="/admin" className="inline-flex min-h-11 w-fit items-center font-bold text-varsity-navy underline">
          {t('back')}
        </Link>
        <h1 id="exempt-reviews-title" tabIndex={-1} className="font-corp text-3xl font-extrabold text-varsity-navy outline-offset-4">
          {t('title')}
        </h1>
        <p className="text-ink-soft">{t('intro', { days: EXEMPT_REVIEW_DAYS })}</p>
      </div>

      <Block id="por-revisar" title={t('pendingTitle', { count: view.pending.length })} hint={t('pendingHint')}>
        <ExemptReviewTray items={view.pending} locale={locale} now={now} />
      </Block>

      <Block id="recaudando" title={t('publishedTitle')} hint={t('publishedHint')}>
        <ExemptCampaigns rows={view.published} locale={locale} />
      </Block>

      <Block id="liquidadas" title={t('payouts.title')} hint={t('payouts.hint')}>
        <ExemptPayouts rows={view.payouts} locale={locale} />
      </Block>
    </div>
  );
}
