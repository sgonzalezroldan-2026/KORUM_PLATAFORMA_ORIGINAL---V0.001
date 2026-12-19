import type { Metadata } from 'next';
import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { ApprovalsNoticeProvider } from '@/components/panel/approvals-notice';
import { EntityAccentForm } from '@/components/panel/entity-accent-form';
import { EntityBrandPreview } from '@/components/panel/entity-brand-preview';
import { EntityImageForm } from '@/components/panel/entity-image-form';
import { EntityExitSection, type ExitBalanceState, type ExitSectionState } from '@/components/panel/entity-exit-section';
import { EntitySettingsForm } from '@/components/panel/entity-settings-form';
import { KybSection } from '@/components/panel/kyb-section';
import { exitNeedsAcknowledgement } from '@/core/entity/standing-rules';
import { debtReference } from '@/core/finance/entity-debt-rules';
import { isForProfitSchool } from '@/core/onboarding/for-profit-school';
import { formatCents } from '@/core/finance/money';
import { ChallengesSwitch } from '@/components/panel/challenges-switch';
import { MilestonesSwitch } from '@/components/panel/milestones-switch';
import { ParticipationGroupsForm } from '@/components/panel/participation-groups-form';
import { RecommendSection } from '@/components/panel/recommend-section';
import { ReferrerForm } from '@/components/panel/referrer-form';
import { ReminderPreference } from '@/components/panel/reminder-preference';
import { SignerTeamSection } from '@/components/panel/signer-team-section';
import { SponsorSettingsSection } from '@/components/panel/sponsor-settings-section';
import type { Locale } from '@/i18n/routing';
import { requirePanelAccess } from '@/lib/auth/guards';
import { getAuthSession } from '@/lib/auth/session';
import { panelZeroBalanceHref } from '@/lib/panel/links';
import { getPrisma } from '@/lib/prisma';
import { loadEntityRemindersEnabled } from '@/services/account/entity-reminder-preference.service';
import { loadReferralInvite } from '@/services/entity/referral-invite';
import { loadEntityStandingForPanel } from '@/services/entity/standing-view';
import { loadEntitySettings } from '@/services/panel/entity-settings-data';
import { ENTITY_IMAGE_MAX_BYTES } from '@/services/panel/entity-branding.service';
import { loadSignerTeam } from '@/services/panel/signer-team.service';
import { publicFileSrc } from '@/services/portal/achievements-data';
import { loadSponsorSettings } from '@/services/sponsors/sponsor-mode.service';
import { FILE_RULES } from '@/services/storage/file-rules';

/**
 * Ajustes de la entidad (Sprint 4.2c; los comercios, Sprint 5.16b, bloques KYB y «Valores de donación por defecto» de `sch-sub-moderation`): primero los documentos del titular
 * (lo que bloquea cobrar), el equipo que firma (Sprint 4.2e: relevo y cargos), después importes, ideas, teléfono y portal, los grupos de participación
 * y la identidad visual (logotipo, portada y color). Las dos personas firmantes los cambian; el Super-Admin los ve en solo lectura. Dinámica: depende
 * de la sesión.
 */
export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: { params: Promise<{ locale: Locale; orgSlug: string }> }): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: 'panel.settings' });
  return { title: t('metaTitle') };
}

export default async function EntitySettingsPage({ params }: { params: Promise<{ locale: Locale; orgSlug: string }> }) {
  const { locale, orgSlug } = await params;
  setRequestLocale(locale);
  const { actor, organization } = await requirePanelAccess(locale, orgSlug);
  // El Super-Admin entra al panel para ayudar, pero no cambia los datos ni los documentos de la entidad.
  const canEdit = !actor.isSuperadmin && actor.memberships.some((membership) => membership.organizationId === organization.id && (membership.role === 'DIRECTOR' || membership.role === 'COSIGNER'));
  const [data, team, sponsorSettings, session, t, tRegistration, standing, format, referral, tRecommend, remindersEnabled] = await Promise.all([
    loadEntitySettings(getPrisma(), actor, organization.id),
    loadSignerTeam(getPrisma(), actor, organization.id),
    loadSponsorSettings(getPrisma(), actor, organization.id),
    getAuthSession(),
    getTranslations({ locale, namespace: 'panel.settings' }),
    getTranslations({ locale, namespace: 'registration.legalForm' }),
    loadEntityStandingForPanel(getPrisma(), actor, organization.id, { withBalance: true }),
    getFormatter({ locale }),
    loadReferralInvite(getPrisma(), actor, organization.id, locale),
    getTranslations({ locale, namespace: 'panel.recommend' }),
    canEdit ? loadEntityRemindersEnabled(getPrisma(), actor.userId) : null
  ]);
  const exit = standing.exit;
  // Lo que la entidad tiene pendiente con KORUM (decisiones 197 y 216): se enseña antes de pedir la baja y mientras dura; a 0, el certificado de saldo cero (217).
  const exitBalance: ExitBalanceState | undefined = standing.balance
    ? {
        debtLabel: standing.balance.debtCents > 0 ? formatCents(standing.balance.debtCents, locale) : null,
        debtCents: standing.balance.debtCents,
        openCases: standing.balance.openCases,
        inFlight: standing.balance.paymentsInFlight > 0,
        chargesPending: standing.balance.chargesPending > 0,
        pendingMoney: standing.pendingMoney,
        agreementReference: standing.balance.oldestDebtId !== null ? debtReference(standing.balance.oldestDebtId) : null,
        needsAcknowledgement: exitNeedsAcknowledgement(standing.balance)
      }
    : undefined;
  const certificateHref = standing.certificateAvailable ? panelZeroBalanceHref(organization.slug, locale) : null;
  const exitState: ExitSectionState = exit
    ? {
        status: exit.status,
        origin: exit.origin,
        cancellable: exit.cancellable,
        suspended: standing.entitySuspension !== null,
        downloadEndsLabel: exit.downloadEndsAt ? format.dateTime(exit.downloadEndsAt, { dateStyle: 'long', timeZone: 'Europe/Madrid' }) : null,
        operational: exit.operational,
        ...(exitBalance ? { balance: exitBalance } : {}),
        certificateHref
      }
    : { status: 'NONE', origin: null, cancellable: false, suspended: standing.entitySuspension !== null, downloadEndsLabel: null, ...(exitBalance ? { balance: exitBalance } : {}), certificateHref: null };
  const logoSrc = data.brand.logoFileId ? publicFileSrc(data.brand.logoFileId) : null;
  const bannerSrc = data.brand.bannerFileId ? publicFileSrc(data.brand.bannerFileId) : null;
  // Suspendida la entidad entera, los ajustes que solo cambian cosas quedan en solo lectura (el servidor los rechaza igualmente); los documentos, el equipo, la baja y los recordatorios
  // siguen abiertos, que son excepciones de las condiciones §15.2 (revisión de experiencia del 5.10d).
  const settingsEditable = canEdit && standing.entitySuspension === null;
  // Recomendar KORUM (Sprint 5.25c) no se ofrece a una entidad suspendida o que se va.
  const canRecommend = standing.entitySuspension === null && !standing.exit;

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-8 px-4 py-8">
      <header className="flex flex-col gap-2 border-b border-varsity-line pb-5">
        <h1 className="korum-section-title text-2xl sm:text-3xl">{t('title')}</h1>
        <p className="max-w-3xl text-ink-soft">{t('intro')}</p>
        {canEdit ? null : <p className="max-w-3xl rounded-xl border-2 border-varsity-navy/20 bg-varsity-ivory p-3 text-sm font-semibold text-varsity-navy">{t('readOnly')}</p>}
        {canEdit && !settingsEditable ? (
          <p className="max-w-3xl rounded-xl border-2 border-red-800/30 bg-red-50 p-3 text-sm font-semibold text-red-950" data-testid="settings-suspended">
            {t('suspendedReadOnly')}
          </p>
        ) : null}
      </header>

      <section id="documentos" aria-labelledby="settings-kyb" className="flex scroll-mt-4 flex-col gap-4">
        <header className="flex flex-col gap-1">
          <h2 id="settings-kyb" className="font-corp text-xl font-extrabold text-varsity-navy">
            {t('kyb.title')}
          </h2>
          <p className="max-w-3xl text-sm text-ink-soft">{t(isForProfitSchool(data.kyb.legalForm) ? 'kyb.introSchool' : 'kyb.intro')}</p>
        </header>
        <ApprovalsNoticeProvider>
          <KybSection orgSlug={organization.slug} kyb={data.kyb} canEdit={canEdit} maxBytes={FILE_RULES.KYB_DOCUMENT.maxBytes} legalFormLabel={tRegistration(data.kyb.legalForm as 'OTHER_NONPROFIT')} />
        </ApprovalsNoticeProvider>
      </section>

      <section id="equipo" aria-labelledby="settings-team" className="flex scroll-mt-4 flex-col gap-4 border-t-2 border-varsity-navy/10 pt-6">
        <header className="flex flex-col gap-1">
          <h2 id="settings-team" className="font-corp text-xl font-extrabold text-varsity-navy">
            {t('team.title')}
          </h2>
          <p className="max-w-3xl text-sm text-ink-soft">{t('team.intro')}</p>
        </header>
        <ApprovalsNoticeProvider>
          <SignerTeamSection orgSlug={organization.slug} team={team} canEdit={canEdit} email={session?.email ?? ''} />
        </ApprovalsNoticeProvider>
      </section>

      {/* Comercios (Sprint 5.16b): el modo y el agradecimiento con el nombre. El email del cambio de modo enlaza aquí. */}
      <section id="comercios" aria-labelledby="settings-sponsors" className="flex scroll-mt-4 flex-col gap-4 border-t-2 border-varsity-navy/10 pt-6">
        <header className="flex flex-col gap-1">
          <h2 id="settings-sponsors" className="font-corp text-xl font-extrabold text-varsity-navy">
            {t('sponsors.title')}
          </h2>
          <p className="max-w-3xl text-sm text-ink-soft">{t(sponsorSettings.forProfitSchool ? 'sponsors.introSchool' : 'sponsors.intro')}</p>
        </header>
        <ApprovalsNoticeProvider>
          <SponsorSettingsSection orgSlug={organization.slug} settings={sponsorSettings} canEdit={settingsEditable} canDisableThanks={canEdit} />
        </ApprovalsNoticeProvider>
      </section>

      <section aria-labelledby="settings-general" className="flex flex-col gap-4 border-t-2 border-varsity-navy/10 pt-6">
        <header className="flex flex-col gap-1">
          <h2 id="settings-general" className="font-corp text-xl font-extrabold text-varsity-navy">
            {t('general.title')}
          </h2>
          <p className="max-w-3xl text-sm text-ink-soft">{t('general.intro')}</p>
        </header>
        <ApprovalsNoticeProvider>
          <EntitySettingsForm orgSlug={organization.slug} initial={data.settings} canEdit={settingsEditable} forProfitSchool={sponsorSettings.forProfitSchool} />
        </ApprovalsNoticeProvider>
      </section>

      {/* Recomendación entre entidades (Sprint 5.25c, R-25): el código propio y, mientras no haya publicado nada, quién os recomendó. */}
      <section id="recomendar" aria-labelledby="settings-recommend" className="flex scroll-mt-4 flex-col gap-4 border-t-2 border-varsity-navy/10 pt-6">
        <header className="flex flex-col gap-1">
          <h2 id="settings-recommend" className="font-corp text-xl font-extrabold text-varsity-navy">
            {tRecommend('title')}
          </h2>
        </header>
        <div className="flex max-w-3xl flex-col gap-4">
          {canRecommend ? <RecommendSection locale={locale} invite={referral} /> : <p className="text-sm text-ink-soft">{tRecommend('unavailable')}</p>}
          {referral.referredBy || (referral.canEnter && settingsEditable) ? <ReferrerForm orgSlug={organization.slug} referredBy={referral.referredBy?.name ?? null} /> : null}
        </div>
      </section>

      {/* Recordatorios de KORUM (Sprint 5.25d): la preferencia de quien mira, no de la entidad. */}
      {canEdit && remindersEnabled !== null ? (
        <section id="recordatorios" aria-labelledby="settings-reminders" className="flex scroll-mt-4 flex-col gap-4 border-t-2 border-varsity-navy/10 pt-6">
          <header className="flex flex-col gap-1">
            <h2 id="settings-reminders" className="font-corp text-xl font-extrabold text-varsity-navy">
              {t('reminders.title')}
            </h2>
            <p className="max-w-3xl text-sm text-ink-soft">{t('reminders.intro')}</p>
          </header>
          <ReminderPreference orgSlug={organization.slug} enabled={remindersEnabled} />
        </section>
      ) : null}

      <section id="baja" aria-labelledby="settings-exit" className="flex scroll-mt-4 flex-col gap-4 border-t-2 border-varsity-navy/10 pt-6">
        <header className="flex flex-col gap-1">
          <h2 id="settings-exit" className="font-corp text-xl font-extrabold text-varsity-navy">
            {t('exit.sectionTitle')}
          </h2>
          <p className="max-w-3xl text-sm text-ink-soft">{t('exit.sectionIntro')}</p>
        </header>
        <ApprovalsNoticeProvider>
          <EntityExitSection orgSlug={organization.slug} state={exitState} canAct={canEdit} email={session?.email ?? ''} />
        </ApprovalsNoticeProvider>
      </section>

      <section id="grupos" aria-labelledby="settings-groups" className="flex scroll-mt-4 flex-col gap-4 border-t-2 border-varsity-navy/10 pt-6">
        <header className="flex flex-col gap-1">
          <h2 id="settings-groups" className="font-corp text-xl font-extrabold text-varsity-navy">
            {t('groups.title')}
          </h2>
          <p className="max-w-3xl text-sm text-ink-soft">{t('groups.intro')}</p>
        </header>
        <ApprovalsNoticeProvider>
          <div className="flex flex-col gap-4">
            <ChallengesSwitch orgSlug={organization.slug} enabled={data.challengesEnabled} canEdit={settingsEditable} />
            <MilestonesSwitch orgSlug={organization.slug} enabled={data.milestonesEnabled} canEdit={settingsEditable} />
            <ParticipationGroupsForm orgSlug={organization.slug} blocks={data.groups.blocks} template={data.groups.template} canEdit={settingsEditable} />
          </div>
        </ApprovalsNoticeProvider>
      </section>

      <section id="marca" aria-labelledby="settings-brand" className="flex scroll-mt-4 flex-col gap-4 border-t-2 border-varsity-navy/10 pt-6">
        <header className="flex flex-col gap-1">
          <h2 id="settings-brand" className="font-corp text-xl font-extrabold text-varsity-navy">
            {t('brand.title')}
          </h2>
          <p className="max-w-3xl text-sm text-ink-soft">{t('brand.intro')}</p>
        </header>
        <EntityBrandPreview name={data.brand.name} accent={data.brand.accentHex} logoSrc={logoSrc} bannerSrc={bannerSrc} />
        {/* Un solo aviso de éxito para el color, el logotipo y la portada (al quitar una imagen su botón desaparece: el foco va al aviso). */}
        <ApprovalsNoticeProvider>
          <div className="flex flex-col gap-4">
            <EntityAccentForm orgSlug={organization.slug} current={data.brand.accent} canEdit={settingsEditable} />
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <EntityImageForm orgSlug={organization.slug} kind="logo" hasImage={logoSrc !== null} maxBytes={ENTITY_IMAGE_MAX_BYTES.logo} canEdit={canEdit} canUpload={settingsEditable} />
              <EntityImageForm orgSlug={organization.slug} kind="banner" hasImage={bannerSrc !== null} maxBytes={ENTITY_IMAGE_MAX_BYTES.banner} canEdit={canEdit} canUpload={settingsEditable} />
            </div>
          </div>
        </ApprovalsNoticeProvider>
      </section>
    </div>
  );
}
