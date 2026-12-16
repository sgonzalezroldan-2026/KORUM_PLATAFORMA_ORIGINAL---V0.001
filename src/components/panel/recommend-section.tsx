import { getTranslations } from 'next-intl/server';
import type { Locale } from '@/i18n/routing';
import type { ReferralInvite } from '@/services/entity/referral-invite';
import { RecommendCard } from './recommend-card';

/** La tarjeta de recomendación con su mensaje en el idioma de la persona (Sprint 5.25c). El mensaje lleva el logro solo si la entidad tiene uno. */
export async function RecommendSection({ locale, invite }: { locale: Locale; invite: ReferralInvite }) {
  const t = await getTranslations({ locale, namespace: 'panel.recommend' });
  const school = invite.forProfitSchool ? 'School' : '';
  const message = invite.achievementUrl ? t(`messageWithAchievement${school}`, { entity: invite.entityName, achievement: invite.achievementUrl }) : t(`message${school}`, { entity: invite.entityName });
  return <RecommendCard code={invite.code} message={message} link={invite.signupUrl} achievementUrl={invite.achievementUrl} />;
}
