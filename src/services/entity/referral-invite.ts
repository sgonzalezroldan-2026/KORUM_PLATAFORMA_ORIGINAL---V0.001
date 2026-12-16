import { referralSignupPath } from '@/core/entity/referral-rules';
import { isForProfitSchool } from '@/core/onboarding/for-profit-school';
import type { Locale } from '@/i18n/routing';
import type { KorumPrismaClient } from '@/lib/prisma';
import { absoluteUrl } from '@/lib/seo/marketing-routes';
import { achievementPath } from '@/lib/seo/portal-routes';
import { PUBLIC_INITIATIVE_WHERE, PUBLIC_ORGANIZATION_WHERE } from '@/repositories/entity-standing';
import type { SessionActor } from '@/repositories/tenant-guard';
import { loadReferralSettings, type ReferralSettings } from './referral.service';

/**
 * Lo que el panel enseña para «llevar KORUM a otro colegio o club» (Sprint 5.25c, R-25): el código, el enlace al alta que lo lleva puesto y, si la entidad ya ha
 * conseguido algo, su página «Así lo consiguió». El mensaje para copiar lo escribe quien lo pinta, en el idioma de la persona. No promete nada a quien invita.
 */

export interface ReferralInvite extends ReferralSettings {
  signupUrl: string;
  /** La página del logro más reciente, si la hay y el portal la enseña. */
  achievementUrl: string | null;
  entityName: string;
  /** Solo vende entradas y vales: su mensaje es otro. */
  forProfitSchool: boolean;
}

export async function loadReferralInvite(db: KorumPrismaClient, actor: SessionActor, organizationId: string, locale: Locale): Promise<ReferralInvite> {
  const settings = await loadReferralSettings(db, actor, organizationId);
  const [organization, latest] = await Promise.all([
    db.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { name: true, slug: true, legalForm: true } }),
    db.initiative.findFirst({
      where: { organizationId, status: { in: ['GOAL_REACHED', 'CLOSED'] }, ...PUBLIC_INITIATIVE_WHERE, organization: { ...PUBLIC_ORGANIZATION_WHERE } },
      select: { id: true },
      orderBy: [{ closesAt: 'desc' }, { id: 'desc' }]
    })
  ]);
  return {
    ...settings,
    signupUrl: absoluteUrl(locale, referralSignupPath(settings.code)),
    achievementUrl: latest ? absoluteUrl(locale, achievementPath(organization.slug, latest.id)) : null,
    entityName: organization.name,
    forProfitSchool: isForProfitSchool(organization.legalForm)
  };
}
