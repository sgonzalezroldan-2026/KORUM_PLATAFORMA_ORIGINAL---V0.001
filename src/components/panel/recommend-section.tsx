import { getFormatter, getTranslations } from 'next-intl/server';
import { formatCents } from '@/core/finance/money';
import type { Locale } from '@/i18n/routing';
import type { ReferralInvite } from '@/services/entity/referral-invite';
import { RecommendCard } from './recommend-card';

/**
 * La tarjeta de recomendación con su mensaje en el idioma de la persona (Sprint 5.25c). El mensaje lleva el logro solo si la entidad tiene uno. Debajo, la exención
 * por recomendación (Sprint 5.25e, decisión 84): lo que recibe la entidad cuando la que trae publica su primera iniciativa y lo que ya ha recibido por cada una.
 */
export async function RecommendSection({ locale, invite }: { locale: Locale; invite: ReferralInvite }) {
  const t = await getTranslations({ locale, namespace: 'panel.recommend' });
  const format = await getFormatter({ locale });
  const school = invite.forProfitSchool ? 'School' : '';
  const message = invite.achievementUrl ? t(`messageWithAchievement${school}`, { entity: invite.entityName, achievement: invite.achievementUrl }) : t(`message${school}`, { entity: invite.entityName });
  const { reward } = invite;
  const day = (iso: string) => format.dateTime(new Date(`${iso}T12:00:00Z`), { dateStyle: 'long', timeZone: 'Europe/Madrid' });
  // Lo concedido y en qué quedó: entero, con una parte usada, ya usado o caducado (nunca «hasta el…» de algo que ya no se puede usar).
  const grantedText = (usage: (typeof reward.referred)[number]['usage'], values: { amount: string; left: string; date: string }) =>
    usage === 'PARTIAL' ? t('reward.state.GRANTED_PARTIAL', values) : usage === 'USED' ? t('reward.state.GRANTED_USED', values) : usage === 'EXPIRED' ? t('reward.state.GRANTED_EXPIRED', values) : t('reward.state.GRANTED', values);
  return (
    <div className="flex flex-col gap-4">
      {reward.offered ? (
        <p className="rounded-xl border-2 border-emerald-700/30 bg-emerald-50 p-3 text-sm text-emerald-950" data-testid="recommend-reward-offer">
          {t('reward.offer', { amount: formatCents(reward.cents, locale), count: reward.perYear })}
          {reward.rewardedThisCourse > 0 ? ` ${t('reward.thisCourse', { done: reward.rewardedThisCourse, count: reward.perYear })}` : null}
        </p>
      ) : null}
      <RecommendCard code={invite.code} message={message} link={invite.signupUrl} achievementUrl={invite.achievementUrl} />
      {reward.referred.length > 0 ? (
        <section aria-labelledby="recommend-referred-title" className="flex flex-col gap-2" data-testid="recommend-referred">
          <h3 id="recommend-referred-title" className="font-corp text-lg font-extrabold text-varsity-navy">
            {t('reward.listTitle')}
          </h3>
          <ul className="flex flex-col gap-1 text-sm">
            {reward.referred.map((row, index) => (
              <li key={`${row.name}-${index}`} className="flex flex-wrap justify-between gap-2 border-b border-patio-rule py-1">
                <span className="font-semibold">{row.name}</span>
                <span className="font-corp tabular-nums text-ink-soft">
                  {row.state === 'GRANTED' && !row.lastDay
                    ? t('reward.state.GRANTED_PLAIN')
                    : row.state === 'GRANTED' && row.lastDay
                    ? grantedText(row.usage, { amount: formatCents(row.cents, locale), left: formatCents(row.leftCents, locale), date: day(row.lastDay) })
                    : row.state === 'NOT_GRANTED'
                      ? t(`reward.reason.${row.reason ?? 'OTHER'}`)
                      : t(`reward.state.${row.state}`)}
                </span>
              </li>
            ))}
          </ul>
          <p className="text-sm text-ink-soft">{t('reward.notMoney')}</p>
        </section>
      ) : null}
    </div>
  );
}
