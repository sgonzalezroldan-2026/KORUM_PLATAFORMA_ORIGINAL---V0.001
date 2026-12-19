import type { Metadata } from 'next';
import { paymentsOpen } from '@/core/checkout/payment-cutoff';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { CampaignFeedbackCard } from '@/components/panel/campaign-feedback-card';
import { DashboardBoard } from '@/components/panel/dashboard-board';
import { EntityPathCard } from '@/components/panel/entity-path-card';
import { MedalKit } from '@/components/panel/medal-kit';
import { MedalLevelUpCelebration } from '@/components/panel/medal-level-up-celebration';
import { Model182Card } from '@/components/panel/model182-card';
import { PanelEntityStatus } from '@/components/panel/panel-entity-status';
import { PanelFold } from '@/components/panel/panel-fold';
import { TodayTasks } from '@/components/panel/today-tasks';
import { WelcomeCelebration } from '@/components/panel/welcome-celebration';
import { WelcomeUrlCleanup } from '@/components/panel/welcome-url-cleanup';
import { medalLevels } from '@/core/medals/medal-kit';
import { isMedalCelebrationActive } from '@/core/medals/medal-progress';
import { dashboardExemptReview, type DashboardInitiative } from '@/core/panel/dashboard';
import { buildEntityPath } from '@/core/panel/entity-path';
import { normalizeContactPhone } from '@/core/tax/contact-phone';
import { model182Years } from '@/core/tax/model182-years';
import { Link } from '@/i18n/navigation';
import type { Locale } from '@/i18n/routing';
import { requirePanelAccess } from '@/lib/auth/guards';
import { loadPanelOverview } from '@/lib/panel/overview';
import { getPrisma } from '@/lib/prisma';
import { getDashboardData } from '@/repositories/panel.repository';
import { getEnv } from '@/config/env';
import { loadPendingFeedback } from '@/services/panel/campaign-feedback.service';
import { loadTodayTasks } from '@/services/panel/today-tasks.service';

/**
 * «Hoy», el cuadro de mandos de la entidad (Sprint 4.1, `sch-sub-dashboard`; propuesta C, Sprint 5.28, entrega 4): el saludo con el marcador de
 * cifras, lo que toca hoy, la línea de 6 estados de cada iniciativa con su hucha y sus filtros ocultos y, en la columna del estado de la entidad, la
 * hucha de la entidad, las personas firmantes, «Vuestro camino en KORUM» ya completado y, plegados, los cupos, las medallas y el Modelo 182. Un
 * camino sin completar va con lo que toca hoy: es lo siguiente que hacer. La guardia del `layout` ya exige firmante con segundo factor; cada lectura
 * vuelve a comprobarlo para esta entidad. Dinámica: depende de la sesión.
 */
export const dynamic = 'force-dynamic';

/** Título propio de la pestaña (WCAG 2.4.2; antes heredaba el genérico de KORUM, auditoría de experiencia del 5.5a). */
export async function generateMetadata({ params }: { params: Promise<{ locale: Locale }> }): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: 'panel.dashboard' });
  return { title: t('metaTitle') };
}

export default async function PanelHomePage({ params, searchParams }: { params: Promise<{ locale: Locale; orgSlug: string }>; searchParams: Promise<{ bienvenida?: string | string[] }> }) {
  const { locale, orgSlug } = await params;
  const { bienvenida } = await searchParams;
  setRequestLocale(locale);
  const { actor, organization } = await requirePanelAccess(locale, orgSlug);
  const now = new Date();
  const memberships = actor.memberships.filter((membership) => membership.organizationId === organization.id);
  // El Modelo 182 es de las personas que firman por la entidad: el Super-Admin entra al panel, pero no extrae los NIF de las familias.
  const isSigner = memberships.length > 0;
  const [overview, data, t, medals, contact, today, feedback] = await Promise.all([
    loadPanelOverview(actor, organization.id),
    getDashboardData(getPrisma(), actor, organization.id, now),
    getTranslations({ locale, namespace: 'panel' }),
    getTranslations({ locale, namespace: 'panel.medals' }),
    // La persona de contacto del Modelo 182 es, por defecto, quien lo descarga (Sprint 5.22a): se puede cambiar en la tarjeta.
    isSigner && actor.kind === 'user' ? getPrisma().user.findUnique({ where: { id: actor.userId }, select: { name: true } }) : Promise.resolve(null),
    isSigner && actor.kind === 'user' && !actor.isSuperadmin ? loadTodayTasks(getPrisma(), getEnv().DATA_HMAC_SECRET, actor, organization.id, now) : Promise.resolve(null),
    // «¿Cómo ha ido?» de las campañas que acaban de terminar (Sprint 5.26, R-28): solo la ve quien firma por la entidad.
    isSigner && actor.kind === 'user' && !actor.isSuperadmin ? loadPendingFeedback(getPrisma(), organization.id, now) : Promise.resolve([])
  ]);
  const { organization: org, signers, tiers } = overview;

  const initiatives: DashboardInitiative[] = data.initiatives.map((item) => ({
    id: item.id,
    walletEscrowId: item.walletEscrowId,
    title: item.title,
    category: item.category,
    academicYear: item.academicYear,
    format: item.format,
    status: item.status,
    stepIndex: item.stepIndex,
    raisedCents: item.raisedCents,
    goalCents: item.goalCents,
    closesAt: item.closesAt.toISOString(),
    totalContributions: item.totalContributions,
    paymentsClosed: item.status === 'FUNDRAISING' && item.closesAt > now && !paymentsOpen(item.closesAt, now),
    exemptReview: dashboardExemptReview(item)
  }));
  const levels = medalLevels(tiers, org.medalRank, org.completedThisYear);
  // «Vuestro camino en KORUM» (Sprint 5.27a, decisión 268): lo ven quienes firman por la entidad; el Super-Admin que entra al panel no.
  const path = buildEntityPath({ kybStatus: org.kybStatus, readySigners: signers.filter((signer) => signer.status === 'ACTIVE').length, signatureMode: org.signatureMode, ...data.milestones });
  const nextMedalLevel = org.hideBudgetSections ? undefined : levels.find((level) => level.state === 'NEXT');
  // Subida de nivel reciente (Sprint 5.18a): se celebra 30 días, dentro del mismo curso, con el nombre del nivel en el idioma de la persona.
  const reachedTier = isMedalCelebrationActive(org.medalRankReachedAt, org.medalRank, now, org.quotaPeriod) ? tiers.find((tier) => tier.rank === org.medalRank) : undefined;
  const { years, defaultYear } = model182Years(now);
  // El teléfono de la entidad (Ajustes) se precarga a las dos personas firmantes; si aún no lo hay, a quien dirige su propio móvil del alta
  // (`contactPhone` es de esa persona: nunca se le enseña a la cofirma).
  const isDirector = memberships.some((membership) => membership.role === 'DIRECTOR');
  const defaultPhone = normalizeContactPhone(org.phone ?? (isDirector ? (org.contactPhone ?? '') : ''));
  const defaultContactName = contact?.name ?? '';
  // Bienvenida tras el alta (heredado del 3.2): solo con la marca que añade el alta y mientras no haya ninguna campaña.
  const welcome = bienvenida === '1' && initiatives.length === 0;

  const showPath = isSigner && !actor.isSuperadmin;
  const pathCard = showPath ? (
    <EntityPathCard locale={locale} orgSlug={org.slug} path={path} signatureMode={org.signatureMode} forProfitSchool={org.forProfitSchool} nextMedal={nextMedalLevel ? { missing: nextMedalLevel.campaignsMissing, required: nextMedalLevel.campaignsRequired } : null} />
  ) : null;

  return (
    <DashboardBoard
      orgSlug={org.slug}
      initiatives={initiatives}
      activeSponsors={data.activeSponsors}
      forProfitSchool={org.forProfitSchool}
      canCloseEarly={memberships.some((membership) => membership.role === 'DIRECTOR' || membership.role === 'COSIGNER')}
      headingId="panel-welcome"
      heading={
        <>
          <h1 id="panel-welcome" className="font-joy text-[1.75rem] font-semibold leading-tight text-white wrap-anywhere sm:text-3xl">
            {t('welcome', { name: organization.name })}
          </h1>
          <p className="text-slate-200">{t(org.forProfitSchool ? 'introSchool' : 'intro')}</p>
        </>
      }
      afterHero={
        <>
          {today ? <TodayTasks locale={locale} orgSlug={org.slug} tasks={today.tasks} suspended={today.suspended} /> : null}

          {/* Recordatorio, nunca un freno (decisión 183): sale en las facturas de KORUM; no impide liquidar ni la entrega automática. */}
          {isSigner && !actor.isSuperadmin && org.fiscalAddressMissing ? (
            <p className="flex flex-wrap items-center gap-x-2 rounded-xl border-2 border-amber-300 bg-amber-50 p-3 text-sm font-semibold text-amber-950" data-testid="fiscal-address-missing">
              {t('fiscalAddressMissing')}{' '}
              <Link href={`/panel/${org.slug}/ajustes#domicilio-fiscal`} className="inline-flex min-h-11 items-center font-bold underline underline-offset-4">
                {t('fiscalAddressCta')}
              </Link>
            </p>
          ) : null}

          {welcome ? <WelcomeCelebration locale={locale} entityName={organization.name} forProfitSchool={org.forProfitSchool} /> : null}
          {bienvenida !== undefined ? <WelcomeUrlCleanup /> : null}

          {reachedTier && !org.hideBudgetSections ? (
            <MedalLevelUpCelebration
              locale={locale}
              rank={reachedTier.rank}
              tierName={medals.has(`names.${reachedTier.key}`) ? medals(`names.${reachedTier.key}`) : reachedTier.name}
              icon={reachedTier.icon}
              campaigns={org.completedThisYear}
              grantAvailableCents={org.medalGrantAvailableCents}
            />
          ) : null}

          {path.complete ? null : pathCard}
        </>
      }
      afterList={feedback.length > 0 ? <CampaignFeedbackCard orgSlug={org.slug} items={feedback} /> : null}
      aside={
        <>
          <PanelEntityStatus locale={locale} organization={org} signers={signers} isDirector={isDirector} />
          {path.complete ? pathCard : null}
          {/* Las medallas solo premian campañas con presupuesto (Sprint 5.24b, N150). Plegadas, como los cupos y el Modelo 182 (Sprint 5.25b, R-11). */}
          {org.hideBudgetSections ? null : (
            <PanelFold testId="medals-fold" title={medals('title')}>
              <MedalKit orgSlug={org.slug} entityName={org.name} vertical={org.vertical} period={org.quotaPeriod ?? ''} levels={levels} titleHidden />
            </PanelFold>
          )}
          {isSigner ? (
            <PanelFold testId="model182-fold" anchor="modelo-182" title={t('model182.title')} hint={t('model182.foldHint')}>
              <Model182Card orgSlug={org.slug} verified={org.ley49 && org.ley49VerifiedAt !== null} years={years} defaultYear={defaultYear} defaultPhone={defaultPhone} defaultContactName={defaultContactName} titleHidden />
            </PanelFold>
          ) : null}
        </>
      }
    />
  );
}
