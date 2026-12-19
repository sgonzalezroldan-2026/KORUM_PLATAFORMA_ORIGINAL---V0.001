import { getTranslations } from 'next-intl/server';
import { formatBps, formatCents } from '@/core/finance/money';
import { formatLastDay } from '@/lib/format-last-day';
import { medalGrantStatus } from '@/core/medals/medal-kit';
import { Link } from '@/i18n/navigation';
import type { Locale } from '@/i18n/routing';
import type { SignerStatus } from '@/repositories/organization.repository';
import { Icon } from '@/components/ui/icon';
import { PanelFold } from './panel-fold';
import { ResendInvitationButton } from './resend-invitation-button';

/**
 * Estado de la entidad en «Hoy» (Sprint 4.1, `id="env-school"` del prototipo; propuesta C, Sprint 5.28, entrega 4): la hucha de la entidad con el
 * estado de sus documentos, las personas firmantes (una o dos) con su cargo y, plegados, los cupos del curso (importe exento, beca de medalla,
 * exención por recomendación y mantenimiento). Hasta la entrega 4 era la cabecera de todas las páginas del panel; ahora vive solo en «Hoy»
 * (columna derecha en el ordenador, al final en el móvil; decisión del promotor, 2026-12-19). Componente de servidor: recibe lo que el repositorio ya
 * eligió campo a campo (sin IBAN, CIF ni contactos). Sus títulos son párrafos destacados: el `h2` es el del bloque, que pone la página.
 */

export interface PanelHeaderOrganization {
  slug: string;
  /** Cuántas firmas exige la entidad: el título de las personas firmantes cuenta una o dos. */
  signatureMode: 'DOUBLE' | 'SINGLE';
  walletId: string;
  kybStatus: string;
  exemptLimitCents: number;
  exemptRemainingCents: number;
  medalGrantAvailableCents: number;
  medalGrantUsedInTitle: string | null;
  /** Exención por recomendación que queda (Sprint 5.25e, decisión 84). Sin dato, 0. */
  referralExemptRemainingCents?: number;
  maintActive: boolean;
  maintPaidCents: number;
  maintAnnualCapCents: number;
  quotaPeriod: string | null;
  /** Colegio con ánimo de lucro sin ninguna campaña con presupuesto: ni cupos del curso ni «Campañas vencidas» (Sprint 5.24a, N133). */
  hideBudgetSections?: boolean;
  /** Partes vigentes de la exención con su último día (Sprint 5.18a2, decisión 135). */
  exemptionLots?: ReadonlyArray<{ kind: ExemptionPartKind; remainingCents: number; lastDay: string }>;
  /** Lo que caducó sin usarse en el curso, con su último día. */
  expiredLots?: ReadonlyArray<{ kind: ExemptionPartKind; remainingCents: number; lastDay: string }>;
  /** Tope de descuento por campaña (decisión 136). */
  exemptCapPerCampaignCents?: number;
  exemptCapPerCampaignBps?: number;
}

type ExemptionPartKind = 'DEFAULT' | 'MEDAL' | 'REFERRAL';

export interface PanelHeaderSigner {
  userId: string;
  name: string;
  role: 'DIRECTOR' | 'COSIGNER';
  roleLabel: string | null;
  status: SignerStatus;
}

const KYB_TONE: Record<string, string> = {
  VERIFIED: 'bg-emerald-100 text-emerald-950',
  SUBMITTED: 'bg-amber-100 text-amber-950',
  PENDING: 'bg-amber-100 text-amber-950',
  REJECTED: 'bg-red-100 text-red-950'
};
const KYB_ICON = { VERIFIED: 'check', SUBMITTED: 'search', PENDING: 'clock', REJECTED: 'alert' } as const;

export async function PanelEntityStatus({ locale, organization, signers, isDirector }: { locale: Locale; organization: PanelHeaderOrganization; signers: PanelHeaderSigner[]; isDirector: boolean }) {
  const t = await getTranslations({ locale, namespace: 'panel' });
  const ready = signers.filter((signer) => signer.status === 'ACTIVE').length;
  const grant = medalGrantStatus({ availableCents: organization.medalGrantAvailableCents, usedInTitle: organization.medalGrantUsedInTitle });
  const money = (cents: number) => formatCents(cents, locale);
  const day = (lastDay: string) => formatLastDay(lastDay, locale);
  const lots = organization.exemptionLots ?? [];
  const partsOf = (kind: ExemptionPartKind) =>
    lots
      .filter((lot) => lot.kind === kind)
      .map((lot) => (
        <span key={`${kind}-${lot.lastDay}-${lot.remainingCents}`} className="block text-ink-soft" data-testid={`exemption-part-${kind}`}>
          {t('header.quotas.partUntil', { amount: money(lot.remainingCents), date: day(lot.lastDay) })}
        </span>
      ));
  const expiredOf = (kind: ExemptionPartKind) =>
    (organization.expiredLots ?? [])
      .filter((lot) => lot.kind === kind)
      .map((lot) => (
        <span key={`gone-${kind}-${lot.lastDay}-${lot.remainingCents}`} className="block text-ink-soft" data-testid={`exemption-expired-${kind}`}>
          {t('header.quotas.partExpired', { amount: money(lot.remainingCents), date: day(lot.lastDay) })}
        </span>
      ));
  const capBps = organization.exemptCapPerCampaignBps;
  const capCents = organization.exemptCapPerCampaignCents;
  const strong = (chunks: React.ReactNode) => <strong className="font-corp font-extrabold tabular-nums text-varsity-emerald">{chunks}</strong>;
  const kyb = organization.kybStatus in KYB_TONE ? organization.kybStatus : 'PENDING';
  const hideBudgetSections = organization.hideBudgetSections ?? false;

  return (
    <>
      <div className="korum-navy-block flex flex-col gap-2 p-5" data-testid="entity-wallet">
        <p className="text-xs font-extrabold uppercase tracking-[0.12em] text-varsity-gold">{t('wallet.title')}</p>
        <p className="font-corp text-2xl font-extrabold tabular-nums text-white wrap-anywhere">{organization.walletId}</p>
        <p className={`inline-flex w-fit items-center gap-1.5 rounded-full px-3 py-1 text-sm font-bold forced-colors:border forced-colors:border-[CanvasText] ${KYB_TONE[kyb]}`}>
          <Icon name={KYB_ICON[kyb as keyof typeof KYB_ICON]} size={16} />
          {t(`header.kyb.${kyb}`)}
        </p>
        {kyb === 'VERIFIED' ? null : (
          <Link href={`/panel/${organization.slug}/ajustes#documentos`} className="inline-flex min-h-11 w-fit items-center gap-1.5 text-sm font-bold text-white underline underline-offset-4 hover:text-varsity-gold">
            {t(kyb === 'REJECTED' ? 'header.kybLinkFix' : 'header.kybLink')}
            <Icon name="arrowRight" size={16} />
          </Link>
        )}
        <p className="text-sm text-slate-200">{t(hideBudgetSections ? 'wallet.explainSchool' : 'wallet.explain')}</p>
      </div>

      <div className="korum-card flex flex-col gap-3">
        <p className="text-xs font-extrabold uppercase tracking-[0.12em] text-amber-800">{organization.signatureMode === 'SINGLE' ? t('signers.titleSingle', { ready }) : t('signers.title', { ready, total: 2 })}</p>
        <ul className="flex flex-col gap-3">
          {signers.map((signer) => (
            <li key={`${signer.role}-${signer.userId}`} className="flex items-start gap-2.5">
              <span className={`mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-full ${signer.status === 'ACTIVE' ? 'bg-varsity-emerald text-white' : 'bg-amber-100 text-amber-950'}`}>
                <Icon name={signer.status === 'ACTIVE' ? 'check' : 'clock'} size={14} />
              </span>
              <div className="min-w-0">
                <p className="text-sm font-bold text-varsity-navy wrap-anywhere">
                  {signer.roleLabel ?? t(`signers.role.${signer.role}`)}
                  {' · '}
                  {signer.name}
                </p>
                <p className={`text-sm ${signer.status === 'ACTIVE' ? 'text-ink-soft' : 'font-semibold text-amber-900'}`}>{t(`signers.status.${signer.status}`)}</p>
              </div>
            </li>
          ))}
        </ul>
        {isDirector && signers.some((signer) => signer.role === 'COSIGNER' && signer.status === 'INVITED') ? <ResendInvitationButton orgSlug={organization.slug} /> : null}
      </div>

      {hideBudgetSections ? null : (
        <PanelFold testId="quotas-card" title={t('header.quotas.title', { period: organization.quotaPeriod ?? '' }).trim()}>
          <ul className="flex flex-col gap-1.5 text-sm">
            <li>
              {t.rich('header.quotas.exempt', { remaining: money(organization.exemptRemainingCents), total: money(organization.exemptLimitCents), strong })}
              {partsOf('DEFAULT')}
              {expiredOf('DEFAULT')}
            </li>
            <li>
              {grant.kind === 'USED'
                ? t('header.quotas.medalUsed', { title: grant.title })
                : grant.kind === 'AVAILABLE'
                  ? grant.usedInTitle
                    ? t.rich('header.quotas.medalAvailableUsed', { amount: money(grant.cents), title: grant.usedInTitle, strong })
                    : t.rich('header.quotas.medalAvailable', { amount: money(grant.cents), strong })
                  : t('header.quotas.medalNone')}
              {partsOf('MEDAL')}
              {expiredOf('MEDAL')}
            </li>
            {/* Exención por recomendación (Sprint 5.25e): solo si la entidad tiene o tuvo alguna este curso. */}
            {[...lots, ...(organization.expiredLots ?? [])].some((lot) => lot.kind === 'REFERRAL') ? (
              <li data-testid="quotas-referral">
                {t.rich('header.quotas.referral', { amount: money(organization.referralExemptRemainingCents ?? 0), strong })}
                {partsOf('REFERRAL')}
                {expiredOf('REFERRAL')}
              </li>
            ) : null}
            <li>
              {organization.maintActive
                ? t('header.quotas.maintenance', { paid: money(organization.maintPaidCents), cap: money(organization.maintAnnualCapCents) })
                : t('header.quotas.maintenanceOff', { amount: money(0) })}
            </li>
          </ul>
          {lots.length > 0 ? <p className="mt-2 text-sm text-ink-soft">{t('header.quotas.publishInTime')}</p> : null}
          {capBps !== undefined && capCents !== undefined ? (
            // El tope por campaña siempre limita por su importe; el porcentaje, solo por debajo del 100 % (que es «sin límite por porcentaje»).
            <p className="mt-2 text-sm text-ink-soft" data-testid="exemption-cap">
              {capBps < 10_000 ? t('header.quotas.cap', { pct: formatBps(capBps, locale), amount: money(capCents) }) : t('header.quotas.capAmountOnly', { amount: money(capCents) })}
            </p>
          ) : null}
        </PanelFold>
      )}
    </>
  );
}
