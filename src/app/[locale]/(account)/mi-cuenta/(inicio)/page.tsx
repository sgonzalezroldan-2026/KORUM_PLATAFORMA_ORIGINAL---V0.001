import type { Metadata } from 'next';
import { hasLocale } from 'next-intl';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { AccountContributions, AccountPasses } from '@/components/account/account-activity';
import { SupportTickets } from '@/components/account/support-tickets';
import { SignOutButton } from '@/components/auth/sign-out-button';
import { ON_DARK_OUTLINE, PortalPageHeader } from '@/components/portal/portal-page-header';
import { Icon } from '@/components/ui/icon';
import { getEnv } from '@/config/env';
import { signPassView } from '@/core/ticketing/qr-signature';
import { Link } from '@/i18n/navigation';
import { routing } from '@/i18n/routing';
import { requireSession } from '@/lib/auth/guards';
import { getPrisma } from '@/lib/prisma';
import { localizedPath } from '@/lib/seo/marketing-routes';
import { helpPath, passPath } from '@/lib/seo/portal-routes';
import { ACCOUNT_LIST_LIMIT, AccountNotFoundError, loadAccountOverview } from '@/repositories/account.repository';
import { countMyIdeas } from '@/services/ideas/my-ideas-data';
import { listSupportTicketsOf } from '@/services/support/support-requests.service';

// Depende de la sesión: nunca se guarda en caché ni se comparte entre personas.
export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ locale: string }> };

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) return {};
  const t = await getTranslations({ locale, namespace: 'account' });
  return { title: t('metaTitle'), robots: { index: false, follow: false }, referrer: 'no-referrer' };
}

const SECTIONS = ['contributions', 'passes', 'documents', 'ideas', 'support'] as const;

/**
 * *Mi cuenta* (Sprint 3.7): lo de diario de la persona en todas sus comunidades: lo que ha aportado y comprado, sus entradas y vales, sus documentos de donación, sus
 * propuestas y sus consultas. Desde el Sprint 5.10b (`R-52`), el email, los permisos, la copia de los datos, la supresión, las llaves de acceso y el idioma viven en
 * *Privacidad y acceso* (`/mi-cuenta/privacidad`), enlazada desde aquí. Todo sale de la sesión (`requireSession`).
 */
export default async function AccountPage({ params }: Params) {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  setRequestLocale(locale);
  const session = await requireSession(locale, localizedPath(locale, '/mi-cuenta'));
  const t = await getTranslations({ locale, namespace: 'account' });

  let overview;
  try {
    overview = await loadAccountOverview(getPrisma(), session.userId);
  } catch (error) {
    if (error instanceof AccountNotFoundError) notFound();
    throw error;
  }
  const env = getEnv();
  const db = getPrisma();
  const [ideaCounts, owner] = await Promise.all([countMyIdeas(db, session.userId), db.user.findUniqueOrThrow({ where: { id: session.userId }, select: { id: true, email: true, emailVerified: true, gdprAnonymizedAt: true } })]);
  const tickets = await listSupportTicketsOf(db, owner);
  // «FAQ y soporte» es de una entidad: la de su última consulta, la de su última aportación o la de su última propuesta o firma.
  const helpSlug = tickets[0]?.organization?.slug ?? overview.contributions[0]?.organization.slug ?? ideaCounts.organizationSlug;
  const qrSecret = env.QR_HMAC_SECRET;
  const passes = overview.passes.map((pass) => ({ ...pass, href: `${passPath(pass.initiative.organization.slug, pass.uuid)}?sig=${signPassView(qrSecret, pass.uuid)}` }));

  return (
    <div className="flex flex-col gap-6">
      <PortalPageHeader titleId="account-title" badge={t('badge')} title={t('title')} actions={<SignOutButton className={ON_DARK_OUTLINE} />}>
        <p className="wrap-break-word">{t('signedInAs', { email: overview.profile.email })}</p>
      </PortalPageHeader>
      <nav aria-label={t('sectionsLabel')}>
        <ul className="flex flex-wrap gap-2">
          {SECTIONS.map((section) => (
            <li key={section}>
              <a href={`#${section}`} className="inline-flex min-h-11 items-center rounded-[var(--radius-control)] border border-varsity-line bg-white px-4 font-bold text-varsity-navy hover:bg-varsity-sand">
                {t(`sections.${section}`)}
              </a>
            </li>
          ))}
          <li>
            <Link href="/mi-cuenta/privacidad" className="korum-btn-navy gap-2">
              <Icon name="lock" />
              {t('sections.privacyAccess')}
            </Link>
          </li>
        </ul>
      </nav>

      <AccountContributions contributions={overview.contributions} limit={ACCOUNT_LIST_LIMIT} />
      <AccountPasses passes={passes} />

      <section id="documents" aria-labelledby="documents-title" className="korum-trust-vault flex scroll-mt-4 flex-col gap-3 p-5">
        <h2 id="documents-title" className="flex items-center gap-2 font-corp text-xl font-extrabold text-varsity-navy">
          <Icon name="fileText" className="text-amber-800" />
          {t('sections.documents')}
        </h2>
        <p className="text-ink-soft">{overview.documentCount > 0 ? t('documents.summary', { count: overview.documentCount }) : t('documents.none')}</p>
        {overview.documentCount > 0 ? (
          <Link href="/mi-cuenta/certificados" className="tactile-btn self-start">
            {t('documents.open')}
          </Link>
        ) : null}
      </section>

      <section id="ideas" aria-labelledby="ideas-title" className="korum-card flex scroll-mt-4 flex-col gap-3 p-5">
        <h2 id="ideas-title" className="flex items-center gap-2 font-corp text-xl font-extrabold text-varsity-navy">
          <Icon name="lightbulb" className="text-amber-800" />
          {t('sections.ideas')}
        </h2>
        <p className="text-ink-soft" data-testid="ideas-summary">
          {ideaCounts.proposals + ideaCounts.signed > 0 ? t('ideas.summary', { proposals: ideaCounts.proposals, signed: ideaCounts.signed }) : t('ideas.none')}
        </p>
        <Link href="/mi-cuenta/propuestas" className="tactile-btn self-start">
          {t('ideas.open')}
        </Link>
      </section>

      <SupportTickets tickets={tickets} helpHref={helpSlug ? localizedPath(locale, helpPath(helpSlug)) : null} />

      <section id="privacy-access" aria-labelledby="privacy-access-title" className="korum-trust-vault flex scroll-mt-4 flex-col gap-3 p-5">
        <h2 id="privacy-access-title" className="flex items-center gap-2 font-corp text-xl font-extrabold text-varsity-navy">
          <Icon name="lock" className="text-amber-800" />
          {t('sections.privacyAccess')}
        </h2>
        <p className="text-ink-soft">{t('privacyAccess.summary')}</p>
        <Link href="/mi-cuenta/privacidad" className="tactile-btn self-start" data-testid="privacy-access-link">
          {t('privacyAccess.open')}
        </Link>
      </section>
    </div>
  );
}
