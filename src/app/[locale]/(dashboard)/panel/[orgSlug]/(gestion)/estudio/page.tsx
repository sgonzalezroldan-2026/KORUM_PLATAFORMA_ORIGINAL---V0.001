import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { absoluteUrl } from '@/lib/seo/marketing-routes';
import { InitiativeCoverForm } from '@/components/panel/initiative-cover-form';
import { StudioPicker } from '@/components/panel/studio-picker';
import { StudioWorkbench, type StoredPricing } from '@/components/panel/studio-workbench';
import { findTemplate, draftFromTemplate, REWARD_PRESET_SECTION, templateTextKey } from '@/core/studio/campaign-templates';
import { effectiveMaxCampaignDays, latestCloseOn } from '@/core/studio/studio-board';
import { draftFromStoredInitiative } from '@/core/studio/stored-draft';
import { REWARD_PRESETS, VOUCHER_SALE_MAX_DAYS, blankStudioDraft, defaultCloseOn, madridIsoDate, type RewardPreset, type StudioDraft } from '@/core/studio/studio-draft';
import { Link } from '@/i18n/navigation';
import { FILE_RULES } from '@/services/storage/file-rules';
import type { Locale } from '@/i18n/routing';
import { requirePanelAccess } from '@/lib/auth/guards';
import { getPrisma } from '@/lib/prisma';
import { INITIATIVE_ID_PATTERN } from '@/lib/seo/portal-routes';
import { MAX_OPEN_DRAFTS, getStudioInitiative, getStudioOverview, type StudioInitiative } from '@/repositories/studio.repository';
import { ResourceNotFoundError } from '@/repositories/tenant-guard';
import type { ExemptReviewView } from '@/components/panel/studio-exempt-section';
import { exemptFingerprint } from '@/services/panel/exempt-review.service';
import { StudioTariffNotice } from '@/components/panel/studio-tariff-notice';

/**
 * Estudio de edición de la entidad (Sprint 4.3, `sch-sub-studio`). Sin parámetros enseña el punto de entrada (campañas, empezar en blanco y plantillas);
 * con `?iniciativa=` abre esa campaña, y con `?nueva=presupuesto|taquilla|vales` (y `&plantilla=`, salvo los vales) empieza una nueva. Dinámica: depende de la sesión y de los
 * cupos de la entidad. Los textos que se guardan (plantillas y premios del reto) salen en el idioma en que escribe la entidad, no en el de quien edita.
 */
export const dynamic = 'force-dynamic';

const DEFAULT_CAMPAIGN_DAYS = 30;

/** El borrador de una campaña guardada: la misma función que usa el servidor al publicar tras la revisión de una campaña al 0 % (Sprint 5.18a3). */
function draftFromStored(initiative: StudioInitiative, firstReward: string, latestClose: string): StudioDraft {
  return draftFromStoredInitiative(initiative, { firstReward, latestCloseOn: latestClose });
}

/**
 * Estado de la revisión de una campaña al 0 % para el Estudio (Sprint 5.18a3): la revisión en curso, la última decisión con su motivo, si una aprobación sin
 * publicar sigue valiendo (misma huella: mismo texto, presupuesto y destino) y el justificante. `null` si la campaña nunca se envió ni declaró un destino.
 */
function exemptReviewView(initiative: StudioInitiative): ExemptReviewView | null {
  const last = initiative.exemptReviews[0] ?? null;
  if (!last && initiative.exemptPurposeType === null && initiative.exemptEvidenceFileId === null) return null;
  const approved = last !== null && (last.status === 'APPROVED' || last.status === 'AUTO_APPROVED') && last.publishedAt === null;
  return {
    pendingDeadlineIso: initiative.exemptReviewDeadlineAt?.toISOString() ?? null,
    last: last ? { status: last.status, rejectReason: last.rejectReason, note: last.decisionNote, publishFailure: last.publishFailure, published: last.publishedAt !== null } : null,
    approvedReusable: approved && initiative.status === 'BUDGETING' && last.fingerprint === exemptFingerprint(initiative),
    evidenceFileId: initiative.exemptEvidenceFileId,
    approvedAtIso: initiative.exemptApprovedAt?.toISOString() ?? null
  };
}

/** Título propio de la pestaña (WCAG 2.4.2; antes heredaba el genérico de KORUM, auditoría de experiencia del 5.5a). */
export async function generateMetadata({ params }: { params: Promise<{ locale: Locale }> }): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: 'panel.studio' });
  return { title: t('title') };
}

export default async function StudioPage({ params, searchParams }: { params: Promise<{ locale: Locale; orgSlug: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { locale, orgSlug } = await params;
  setRequestLocale(locale);
  const query = await searchParams;
  const first = (name: string) => {
    const value = query[name];
    return typeof value === 'string' ? value : undefined;
  };
  const { actor, organization } = await requirePanelAccess(locale, orgSlug);
  const db = getPrisma();
  const now = new Date();
  const { context, initiatives, canCreate } = await getStudioOverview(db, actor, organization.id);
  const [t, tContent] = await Promise.all([getTranslations({ locale, namespace: 'panel.studio' }), getTranslations({ locale: context.contentLocale, namespace: 'panel.studio' })]);

  const rewardPresets = Object.fromEntries(REWARD_PRESETS.map((key) => [key, tContent(`${REWARD_PRESET_SECTION[context.vertical]}.${key}`)])) as Record<RewardPreset, string>;
  const firstReward = rewardPresets[REWARD_PRESETS[0]];
  const maxDays = effectiveMaxCampaignDays(context.maxCampaignDays);
  const closeDefault = defaultCloseOn(now, Math.min(maxDays, DEFAULT_CAMPAIGN_DAYS));
  const common = { orgSlug, context, rewardPresets, nowIso: now.toISOString(), today: madridIsoDate(now), maxCloseOn: latestCloseOn(now, maxDays) };
  // Una venta de vales dura como mucho 60 días (decisión 32), aunque el motor de reglas admita campañas más largas.
  const voucherCloseMax = latestCloseOn(now, Math.min(maxDays, VOUCHER_SALE_MAX_DAYS));

  const idParam = first('iniciativa');
  const newParam = first('nueva');
  let workbench: React.ReactNode = null;
  let heading = t('title');

  if (idParam !== undefined) {
    if (!INITIATIVE_ID_PATTERN.test(idParam)) notFound();
    let initiative: StudioInitiative;
    try {
      initiative = await getStudioInitiative(db, actor, organization.id, Number(idParam));
    } catch (error) {
      if (error instanceof ResourceNotFoundError) notFound();
      throw error;
    }
    const vouchers = initiative.format === 'TICKETING' && initiative.ticketSubtype === 'VOUCHER';
    // Rehecha por votación: su meta es fija y nada se edita, sea cual sea su estado (Sprint 5.6). Si un contracargo le quita dinero no vuelve a recaudar:
    // su meta y sus comisiones bajan otra vez en proporción (`rescaleResizedAfterLoss`) y la pizarra sigue cuadrando.
    const resized =
      initiative.format === 'BUDGET' && initiative.resizePoll?.status === 'CLOSED_APPROVED'
        ? { originalGoalCents: initiative.resizePoll.originalGoalCents, votedGoalCents: initiative.resizePoll.newGoalCents ?? initiative.goalCents }
        : null;
    // En revisión por KORUM (Sprint 5.18a3) no se edita: se retira primero desde la sección del destino.
    const lock = resized || initiative.exemptReviewDeadlineAt !== null ? 'ALL' : initiative.status === 'BUDGETING' ? 'NONE' : initiative.status === 'FUNDRAISING' ? 'SOFT' : 'ALL';
    const stored: StoredPricing = {
      status: initiative.status,
      walletEscrowId: initiative.walletEscrowId,
      raisedCents: initiative.raisedCents,
      goalCents: initiative.goalCents,
      maintFeeCents: initiative.maintFeeCents,
      defaultExemptAppliedCents: initiative.defaultExemptAppliedCents,
      medalExemptAppliedCents: initiative.medalExemptAppliedCents,
      referralExemptAppliedCents: initiative.referralExemptAppliedCents,
      bracketRateAppliedBps: initiative.bracketRateAppliedBps,
      bracketFeeCents: initiative.bracketFeeCents,
      gatewayFeeCents: initiative.gatewayFeeCents,
      gatewayVatOnTop: initiative.gatewayVatOnTop,
      absorbsGatewayCostByKorum: initiative.absorbsGatewayCostByKorum,
      digitalFee: initiative.digitalFeeFixedCents !== null && initiative.digitalFeeBps !== null ? { fixedCents: initiative.digitalFeeFixedCents, pctBps: initiative.digitalFeeBps } : null
    };
    heading = initiative.title;
    // Quien firma con el segundo factor puede cambiar la imagen; el Super-Admin la ve sin poder tocarla. Una campaña cancelada, vencida o reembolsada ya no se enseña.
    const canEditCover = !actor.isSuperadmin && ['BUDGETING', 'FUNDRAISING', 'GOAL_REACHED', 'CLOSED'].includes(initiative.status);
    // Tarifas (Sprint 5.18, decisión 87): un borrador guardado antes del último cambio de tarifas lo avisa (la pizarra ya usa las nuevas); una campaña publicada dice
    // desde cuándo conserva las condiciones que aceptó.
    const tariffsChangedAt = context.tariffsChangedAt ? new Date(context.tariffsChangedAt) : null;
    const changedSinceSave = lock === 'NONE' && tariffsChangedAt !== null && tariffsChangedAt.getTime() > initiative.updatedAt.getTime();
    const acceptedAt = lock === 'NONE' ? null : (initiative.tariffAcceptances[0]?.acceptedAt ?? null);
    workbench = (
      <>
        {changedSinceSave && tariffsChangedAt ? <StudioTariffNotice kind="changed" at={tariffsChangedAt} locale={locale} /> : null}
        {acceptedAt ? <StudioTariffNotice kind="kept" at={acceptedAt} locale={locale} sale={vouchers ? 'VOUCHER' : initiative.format === 'TICKETING' ? 'EVENT' : 'BUDGET'} /> : null}
        <StudioWorkbench key={initiative.id} {...common} maxCloseOn={vouchers ? voucherCloseMax : common.maxCloseOn} initialDraft={draftFromStored(initiative, firstReward, vouchers ? voucherCloseMax : common.maxCloseOn)} lock={lock}
          stored={stored}
          resized={resized}
          justPublished={first('publicada') === '1'}
          justSubmitted={first('enviada') === '1'}
          exemptReview={exemptReviewView(initiative)}
          evidenceMaxBytes={FILE_RULES.EXEMPT_EVIDENCE.maxBytes}
          shareText={tContent('published.whatsappText', { title: initiative.title, url: absoluteUrl(context.contentLocale, `/${orgSlug}/iniciativas/${initiative.id}`) })}
        />
        <InitiativeCoverForm orgSlug={orgSlug} initiativeId={initiative.id} coverFileId={initiative.coverFileId} maxBytes={FILE_RULES.INITIATIVE_COVER.maxBytes} canEdit={canEditCover} canRemove={!actor.isSuperadmin && initiative.coverFileId !== null} />
      </>
    );
  // Un colegio con ánimo de lucro no publica campañas con presupuesto (decisión 245): un enlace antiguo a una nueva lleva al Estudio, que lo explica.
  } else if ((newParam === 'presupuesto' && !context.forProfitSchool) || newParam === 'taquilla' || newParam === 'vales') {
    if (!canCreate) {
      return <StudioShell title={t('title')} back={t('back')} orgSlug={orgSlug} forProfitSchool={context.forProfitSchool}><StudioPicker locale={locale} orgSlug={orgSlug} vertical={context.vertical} forProfitSchool={context.forProfitSchool} canCreate={false} initiatives={initiatives} maxDrafts={MAX_OPEN_DRAFTS} /></StudioShell>;
    }
    const format = newParam === 'presupuesto' ? 'BUDGET' : 'TICKETING';
    const vouchers = newParam === 'vales';
    // Las plantillas son de presupuesto o de eventos: una venta de vales empieza siempre en blanco, con su texto libre (sin lista de artículos).
    const template = vouchers ? undefined : findTemplate(first('plantilla'), context.vertical);
    let draft = blankStudioDraft(format, context.vertical, closeDefault, vouchers ? 'VOUCHER' : 'EVENT');
    if (template && template.format === format) {
      draft = draftFromTemplate(
        template,
        { title: tContent(`templates.${templateTextKey(template, context.vertical)}.title`), description: tContent(`templates.${templateTextKey(template, context.vertical)}.description`), rewardText: firstReward },
        { vertical: context.vertical, defaultCloseOn: closeDefault, availableCategories: context.categories.map((category) => category.name) }
      );
    }
    heading = template ? t(`templates.${templateTextKey(template, context.vertical)}.name`) : t(vouchers ? 'picker.newVouchers' : format === 'TICKETING' ? 'picker.newTicketing' : 'picker.newBudget');
    workbench = (
      <>
        <StudioWorkbench key={`${newParam}:${template?.key ?? ''}`} {...common} maxCloseOn={vouchers ? voucherCloseMax : common.maxCloseOn} initialDraft={{ ...draft, rewardText: draft.rewardText ?? firstReward }} lock="NONE" stored={null} justPublished={false} />
        <p className="text-sm font-semibold text-ink-soft" data-testid="cover-after-save">
          {t('cover.afterSave')}
        </p>
      </>
    );
  }

  return (
    <StudioShell title={heading} back={workbench ? t('back') : null} orgSlug={orgSlug} forProfitSchool={context.forProfitSchool}>
      {workbench ?? <StudioPicker locale={locale} orgSlug={orgSlug} vertical={context.vertical} forProfitSchool={context.forProfitSchool} canCreate={canCreate} initiatives={initiatives} maxDrafts={MAX_OPEN_DRAFTS} />}
    </StudioShell>
  );
}

async function StudioShell({ title, back, orgSlug, forProfitSchool, children }: { title: string; back: string | null; orgSlug: string; forProfitSchool: boolean; children: React.ReactNode }) {
  const t = await getTranslations('panel.studio');
  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-6 px-4 py-8">
      <header className="flex flex-col gap-2 border-b border-varsity-line pb-5">
        {back ? (
          <Link href={`/panel/${orgSlug}/estudio`} className="inline-flex min-h-11 w-fit items-center font-bold text-varsity-navy underline underline-offset-4">
            {back}
          </Link>
        ) : null}
        <h1 className="korum-section-title text-2xl sm:text-3xl wrap-anywhere">{title}</h1>
        <p className="max-w-3xl text-ink-soft">{t(forProfitSchool ? 'introSchool' : 'intro')}</p>
      </header>
      {children}
    </div>
  );
}
