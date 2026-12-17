import { getTranslations } from 'next-intl/server';
import { formatBps, formatCents } from '@/core/finance/money';
import { formatLastDay } from '@/lib/format-last-day';
import { medalGrantStatus } from '@/core/medals/medal-kit';
import { Link } from '@/i18n/navigation';
import type { Locale } from '@/i18n/routing';
import type { SignerStatus } from '@/repositories/organization.repository';
import { PanelNav } from './panel-nav';
import { ResendInvitationButton } from './resend-invitation-button';

/**
 * Cabecera de gestión del panel (Sprint 4.1, `id="env-school"` del prototipo): la hucha de la entidad, el estado de los documentos del titular,
 * los cupos del curso (importe exento, beca de medalla y mantenimiento) y las personas firmantes (una o dos) con su cargo. Es la misma en todas las
 * páginas del panel. Componente de servidor: recibe lo que el repositorio ya eligió campo a campo (sin IBAN, CIF ni contactos). Va antes del `h1`
 * de cada página, así que sus títulos son párrafos destacados y no encabezados (WCAG 1.3.1: el primer encabezado de la página es su `h1`).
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
const KYB_ICON: Record<string, string> = { VERIFIED: '🟢', SUBMITTED: '🔎', PENDING: '⏳', REJECTED: '⚠️' };

export async function PanelManagementHeader({
  locale,
  organization,
  signers,
  isDirector,
  pendingApprovals = 0,
  pendingSupport = 0,
  menu
}: {
  locale: Locale;
  organization: PanelHeaderOrganization;
  signers: PanelHeaderSigner[];
  isDirector: boolean;
  /** Decisiones que esperan en «Aprobaciones» (comercios cobrados, propuestas nuevas e ideas en la doble firma). */
  pendingApprovals?: number;
  pendingSupport?: number;
  /** Qué secciones del menú tienen algo que enseñar (Sprint 5.25b, R-12). Sin dato, todas. */
  menu?: { expired: boolean; fund: boolean };
}) {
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
    <section aria-label={t('header.label')} className="border-b-2 border-varsity-navy/10 bg-white/90">
      <div className="mx-auto flex max-w-6xl flex-col gap-4 px-4 py-5">
        <div className={`mobile-stack grid gap-4 ${hideBudgetSections ? 'md:grid-cols-2' : 'md:grid-cols-3'}`}>
          <div className="korum-trust-vault flex flex-col gap-2 p-4">
            <p className="font-corp text-sm font-extrabold text-varsity-navy">{t('wallet.title')}</p>
            <p className="font-corp text-2xl font-extrabold tabular-nums text-varsity-navy">{organization.walletId}</p>
            <p className={`inline-flex w-fit items-center gap-1.5 rounded-full px-3 py-1 text-sm font-bold ${KYB_TONE[kyb]}`}>
              <span aria-hidden="true">{`${KYB_ICON[kyb]} `}</span>
              {t(`header.kyb.${kyb}`)}
            </p>
            {kyb === 'VERIFIED' ? null : (
              <Link href={`/panel/${organization.slug}/ajustes#documentos`} className="inline-flex min-h-11 w-fit items-center text-sm font-bold text-varsity-navy underline underline-offset-4">
                {t(kyb === 'REJECTED' ? 'header.kybLinkFix' : 'header.kybLink')}
              </Link>
            )}
            <p className="text-sm text-ink-soft">{t(hideBudgetSections ? 'wallet.explainSchool' : 'wallet.explain')}</p>
          </div>

          {hideBudgetSections ? null : (
            <details className="korum-trust-vault group h-fit p-4" data-testid="quotas-card">
              <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 font-corp text-sm font-extrabold text-varsity-navy [&::-webkit-details-marker]:hidden">
                {t('header.quotas.title', { period: organization.quotaPeriod ?? '' }).trim()}
                <span aria-hidden="true" className="transition-transform group-open:rotate-180 motion-reduce:transition-none">{'▾'}</span>
              </summary>
              <ul className="mt-2 flex flex-col gap-1.5 text-sm">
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
            </details>
          )}

          <div className="korum-trust-vault flex flex-col gap-3 p-4">
            <p className="font-corp text-sm font-extrabold text-varsity-navy">{organization.signatureMode === 'SINGLE' ? t('signers.titleSingle', { ready }) : t('signers.title', { ready, total: 2 })}</p>
            <ul className="flex flex-col gap-2">
              {signers.map((signer) => (
                <li key={`${signer.role}-${signer.userId}`} className="rounded-xl border-2 border-varsity-navy/15 bg-white p-2.5">
                  <p className="text-sm font-bold text-varsity-navy">
                    {signer.roleLabel ?? t(`signers.role.${signer.role}`)}
                    {' · '}
                    {signer.name}
                  </p>
                  <p className={`text-sm font-semibold ${signer.status === 'ACTIVE' ? 'text-varsity-emerald' : 'text-amber-900'}`}>
                    <span aria-hidden="true">{signer.status === 'ACTIVE' ? '✅ ' : '⏳ '}</span>
                    {t(`signers.status.${signer.status}`)}
                  </p>
                </li>
              ))}
            </ul>
            {isDirector && signers.some((signer) => signer.role === 'COSIGNER' && signer.status === 'INVITED') ? <ResendInvitationButton orgSlug={organization.slug} /> : null}
          </div>
        </div>
        <PanelNav orgSlug={organization.slug} pendingApprovals={pendingApprovals} pendingSupport={pendingSupport} hideExpired={hideBudgetSections || menu?.expired === false} hideFund={menu?.fund === false} />
      </div>
    </section>
  );
}
