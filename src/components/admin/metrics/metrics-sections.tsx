import { getTranslations } from 'next-intl/server';
import { Block } from '@/components/admin/entity-action';
import { formatBps } from '@/core/finance/money';
import { ASSUMED_ACTIVATION_BPS, bucketUpToSeconds, CONVERSION_TARGET_BPS, PAY_TIME_TARGET_BUCKET, SUPPORT_MOTIVES } from '@/core/measure/funnel-rules';
import { ENTITY_FUNNEL_STAGES, INACTIVE_DAYS } from '@/core/measure/metrics-rules';
import type { Locale } from '@/i18n/routing';
import type { MetricsView } from '@/repositories/console-metrics.repository';
import { ActivationTable, FeedbackTable, InactiveTable, SlowTable } from './metrics-tables';

/**
 * Los bloques de la pantalla «Medición» (Sprint 5.26, P19). Todo son totales por periodo; cuando no hay datos se dice «sin datos» y no se enseña un 0 %, porque un 0 %
 * parecería un resultado malo. Las metas del piloto (EXPERIENCIA §9) salen escritas junto a lo medido, con texto y no solo con color.
 */

const NUMBER = 'font-corp text-3xl font-extrabold text-varsity-navy tabular-nums';

function Stat({ label, value, note, testId }: { label: string; value: string; note?: string; testId: string }) {
  return (
    <div className="korum-trust-vault p-4">
      <dt className="font-semibold text-ink-soft">{label}</dt>
      <dd className="flex flex-col gap-1">
        <span className={NUMBER} data-testid={testId}>
          {value}
        </span>
        {note ? <span className="text-sm text-ink-soft">{note}</span> : null}
      </dd>
    </div>
  );
}

export async function FamilySection({ view, locale }: { view: MetricsView; locale: Locale }) {
  const t = await getTranslations({ locale, namespace: 'admin.metrics.family' });
  const { family } = view;
  const none = t('none');
  const conversion = family.conversionBps;
  const bucket = family.payTimeMedianBucket;
  const upTo = bucket === null ? null : bucketUpToSeconds(bucket);
  const targetSeconds = bucketUpToSeconds(PAY_TIME_TARGET_BUCKET) ?? 15;
  const conversionNote = conversion === null ? t(family.opens > 0 ? 'conversionUnreliable' : 'noData') : t(conversion >= CONVERSION_TARGET_BPS ? 'conversionMet' : 'conversionNotMet', { target: formatBps(CONVERSION_TARGET_BPS, locale) });
  const timeNote = bucket === null ? t('noData') : t(bucket <= PAY_TIME_TARGET_BUCKET ? 'timeMet' : 'timeNotMet', { seconds: targetSeconds });
  return (
    <Block id="familias" title={t('title')} hint={t('hint')}>
      <dl className="mobile-stack grid gap-3 md:grid-cols-4">
        <Stat label={t('views')} value={String(family.views)} testId="metrics-views" />
        <Stat label={t('opens')} value={String(family.opens)} testId="metrics-opens" />
        <Stat label={t('payClicks')} value={String(family.payClicks)} testId="metrics-pay-clicks" />
        <Stat label={t('payments')} value={String(family.payments)} note={t('paymentsNote')} testId="metrics-payments" />
        <Stat label={t('conversion')} value={conversion === null ? none : formatBps(conversion, locale)} note={conversionNote} testId="metrics-conversion" />
        <Stat
          label={t('time')}
          value={bucket === null ? none : upTo === null ? t('timeOver', { seconds: 60 }) : t('timeUpTo', { seconds: upTo })}
          note={timeNote}
          testId="metrics-time"
        />
        <Stat label={t('shares')} value={String(family.shares)} testId="metrics-shares" />
        <Stat label={t('milestoneShares')} value={String(family.milestoneShares)} note={t('milestoneSharesNote')} testId="metrics-milestone-shares" />
      </dl>
    </Block>
  );
}

export async function MotivesSection({ view, locale }: { view: MetricsView; locale: Locale }) {
  const t = await getTranslations({ locale, namespace: 'admin.metrics.motives' });
  const { motives, motivesTotal } = view.family;
  return (
    <Block id="motivos" title={t('title')} hint={t('hint')}>
      {motivesTotal === 0 ? (
        <p className="rounded-xl bg-white p-4 text-ink-soft" data-testid="metrics-motives-empty">
          {t('empty')}
        </p>
      ) : (
        <ul className="flex flex-col gap-2" data-testid="metrics-motives">
          {SUPPORT_MOTIVES.map((motive) => (
            <li key={motive} className="flex flex-wrap items-baseline justify-between gap-2 border-b border-varsity-navy/10 py-1">
              <span className="font-semibold">{t(`options.${motive}`)}</span>
              <span className="tabular-nums">{t('count', { count: motives[motive], share: formatBps(Math.round((motives[motive] * 10_000) / motivesTotal), locale) })}</span>
            </li>
          ))}
        </ul>
      )}
    </Block>
  );
}

export async function ActivationSection({ view, locale }: { view: MetricsView; locale: Locale }) {
  const t = await getTranslations({ locale, namespace: 'admin.metrics.activation' });
  const { activation } = view.family;
  return (
    <Block id="activacion" title={t('title')} hint={t('hint', { assumed: formatBps(ASSUMED_ACTIVATION_BPS, locale) })}>
      <dl className="mobile-stack grid gap-3 md:grid-cols-3">
        <Stat label={t('real')} value={activation.bps === null ? t('none') : formatBps(activation.bps, locale)} note={t('realNote', { marked: activation.withGuarantee, total: activation.donations })} testId="metrics-activation" />
        <Stat label={t('assumed')} value={formatBps(ASSUMED_ACTIVATION_BPS, locale)} note={t('assumedNote')} testId="metrics-activation-assumed" />
      </dl>
      <ActivationTable
        rows={view.activationByEntity.map((row) => ({ organizationId: row.organizationId, name: row.name, donations: row.donations, withGuarantee: row.withGuarantee, bps: row.bps }))}
        locale={locale}
      />
    </Block>
  );
}

export async function EntitiesSection({ view, locale }: { view: MetricsView; locale: Locale }) {
  const t = await getTranslations({ locale, namespace: 'admin.metrics.entities' });
  const { entities } = view;
  const first = entities.funnel.REGISTERED;
  const none = t('none');
  return (
    <Block id="entidades" title={t('title')} hint={t('hint')}>
      <ol className="flex flex-col gap-1" data-testid="metrics-entity-funnel" aria-label={t('funnelLabel')}>
        {ENTITY_FUNNEL_STAGES.map((stage) => {
          const count = entities.funnel[stage];
          return (
            <li key={stage} className="flex flex-wrap items-baseline justify-between gap-2 border-b border-varsity-navy/10 py-1">
              <span className="font-semibold">{t(`stages.${stage}`)}</span>
              <span className="tabular-nums" data-testid={`metrics-stage-${stage}`}>
                {first > 0 ? t('stageCount', { count, share: formatBps(Math.round((count * 10_000) / first), locale) }) : String(count)}
              </span>
            </li>
          );
        })}
      </ol>
      <dl className="mobile-stack grid gap-3 md:grid-cols-3">
        <Stat label={t('reached')} value={entities.campaigns.reachedBps === null ? none : formatBps(entities.campaigns.reachedBps, locale)} note={t('reachedNote', { reached: entities.campaigns.reached, closed: entities.campaigns.closed })} testId="metrics-reached" />
        <Stat label={t('perCampaign')} value={entities.campaigns.averageContributions === null ? none : new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(entities.campaigns.averageContributions)} note={t('perCampaignNote')} testId="metrics-per-campaign" />
        <Stat label={t('doubleSign')} value={entities.doubleSignMedianHours === null ? none : t('hours', { hours: new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(entities.doubleSignMedianHours) })} note={t('doubleSignNote', { samples: entities.doubleSignSamples })} testId="metrics-double-sign" />
        <Stat label={t('active')} value={String(entities.activeEntities)} note={t('activeNote')} testId="metrics-active" />
        <Stat label={t('repeat')} value={String(entities.repeatEntities)} note={t('repeatNote', { total: entities.publishingEntities })} testId="metrics-repeat" />
        <Stat
          label={t('merchantsRenew')}
          value={entities.merchants.renewedBps === null ? none : formatBps(entities.merchants.renewedBps, locale)}
          note={entities.merchants.expired === 0 ? t('merchantsRenewNone') : t('merchantsRenewNote', { renewed: entities.merchants.renewed, expired: entities.merchants.expired })}
          testId="metrics-merchants-renew"
        />
      </dl>
    </Block>
  );
}

export async function FeedbackSection({ view, locale }: { view: MetricsView; locale: Locale }) {
  const t = await getTranslations({ locale, namespace: 'admin.metrics.feedback' });
  const totals = view.entities.feedbackTotals;
  return (
    <Block id="como-ha-ido" title={t('title')} hint={t('hint')}>
      <ul className="flex flex-wrap gap-3" data-testid="metrics-feedback-totals">
        {(['VERY_GOOD', 'GOOD', 'OK', 'BAD'] as const).map((rating) => (
          <li key={rating} className="rounded-full border-2 border-varsity-navy/20 px-3 py-1 font-semibold tabular-nums">
            {t('total', { rating: t(`table.ratings.${rating}`), count: totals[rating] })}
          </li>
        ))}
        <li className="rounded-full border-2 border-varsity-navy/20 px-3 py-1 font-semibold tabular-nums">{t('skipped', { count: totals.skipped })}</li>
      </ul>
      <FeedbackTable rows={view.entities.feedbackByEntity} />
    </Block>
  );
}

export async function AttentionSection({ view, locale }: { view: MetricsView; locale: Locale }) {
  const t = await getTranslations({ locale, namespace: 'admin.metrics.attention' });
  return (
    <Block id="atencion" title={t('title')} hint={t('hint', { days: INACTIVE_DAYS })}>
      <h3 className="font-corp text-lg font-bold text-varsity-navy">{t('inactive.title', { days: INACTIVE_DAYS })}</h3>
      <InactiveTable rows={view.entities.inactive.map((row) => ({ ...row, lastActivityAt: row.lastActivityAt ? row.lastActivityAt.toISOString() : null }))} />
      <h3 className="font-corp text-lg font-bold text-varsity-navy">{t('slow.title')}</h3>
      <SlowTable rows={view.entities.slow} locale={locale} />
    </Block>
  );
}
