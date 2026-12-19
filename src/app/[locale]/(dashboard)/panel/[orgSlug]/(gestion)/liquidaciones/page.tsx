import type { Metadata } from 'next';
import { getFormatter, getTranslations, setRequestLocale } from 'next-intl/server';
import { isForProfitSchool } from '@/core/onboarding/for-profit-school';
import { ApprovalsNoticeProvider } from '@/components/panel/approvals-notice';
import { CampaignPayoutForm } from '@/components/panel/campaign-payout-form';
import { CampaignPayoutHistory } from '@/components/panel/campaign-payout-history';
import { CampaignPayoutPending } from '@/components/panel/campaign-payout-pending';
import { EntityCharges } from '@/components/panel/entity-charges';
import { KorumPayments } from '@/components/panel/korum-payments';
import { OrganizationDebts } from '@/components/panel/organization-debts';
import { CurrencyText } from '@/components/ui/currency-text';
import { EmptyState } from '@/components/ui/empty-state';
import { getEnv } from '@/config/env';
import { SPLIT_WINDOW_WARNING_DAYS } from '@/core/finance/campaign-window';
import { formatCents } from '@/core/finance/money';
import { Link } from '@/i18n/navigation';
import type { Locale } from '@/i18n/routing';
import { requirePanelAccess } from '@/lib/auth/guards';
import { getPrisma } from '@/lib/prisma';
import { loadKorumPaymentsPanel } from '@/services/korum-payments/korum-payments-view';
import { loadCampaignPayouts, type ReadyInitiativeView } from '@/services/panel/campaign-payouts-data';
import { DIRECT_UPLOAD_RULES } from '@/services/storage/direct-upload-rules';

/**
 * Liquidaciones de las campañas conseguidas (Sprint 4.4a, prototipo `id="sch-sub-escrow"`, `closeAndPublishAchievedInitiative`): lo que hay en la hucha de
 * cada una, el aviso de los 90 días de Paycomet, lo que falta antes de liquidar, el destino (solo la cuenta de la entidad, Sprint 5.19), el justificante
 * opcional, la casilla del destino del dinero, las firmas y el historial. Con firma única y sin email general, lo recuerda (decisión 151).
 * Las fotos Antes / Después y el agradecimiento se publican desde Logros (las familias las ven cuando la liquidación está hecha). Dinámica: depende de la
 * sesión. El Super-Admin la ve sin poder pedir ni firmar. En un evento o una venta de vales, el cargo por las devoluciones que paga la entidad se descuenta del neto
 * y, abajo, cada cargo con su factura y lo que quede como deuda (Sprint 5.20b2). Lo que la entidad debe a KORUM se ve arriba, con su plazo, y lo que se descontará de
 * cada liquidación, en su tarjeta (Sprint 5.20c). Al final, «Pagos a KORUM»: los servicios que KORUM pidió y la aportación voluntaria, que no son deudas (Sprint 5.20c4).
 */
export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: { params: Promise<{ locale: Locale; orgSlug: string }> }): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: 'panel.payouts' });
  return { title: t('metaTitle') };
}

const BLOCKER_LINKS: Partial<Record<ReadyInitiativeView['blockers'][number], string>> = {
  SPONSORS_PENDING: 'aprobaciones#comercios',
  KYB_NOT_VERIFIED: 'ajustes#documentos',
  REFUND_WINDOW_OPEN: 'taquilla'
};

export default async function CampaignPayoutsPage({ params }: { params: Promise<{ locale: Locale; orgSlug: string }> }) {
  const { locale, orgSlug } = await params;
  setRequestLocale(locale);
  const { actor, organization } = await requirePanelAccess(locale, orgSlug);
  const school = isForProfitSchool(organization.legalForm);
  const db = getPrisma();
  const [view, korum, t, format] = await Promise.all([
    loadCampaignPayouts(db, getEnv().DATA_HMAC_SECRET, actor, organization.id),
    loadKorumPaymentsPanel(db, actor, organization.id),
    getTranslations({ locale, namespace: 'panel.payouts' }),
    getFormatter({ locale })
  ]);
  const canAct = !actor.isSuperadmin && actor.memberships.some((membership) => membership.organizationId === organization.id && (membership.role === 'DIRECTOR' || membership.role === 'COSIGNER'));
  const date = (iso: string) => format.dateTime(new Date(iso), { dateStyle: 'long', timeZone: 'Europe/Madrid' });
  const money = (cents: number) => formatCents(cents, locale);

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-6 px-4 py-8">
      <header className="flex flex-col gap-2 border-b border-varsity-line pb-5">
        <h1 className="korum-section-title text-2xl sm:text-3xl">{t(school ? 'titleSchool' : 'title')}</h1>
        <p className="max-w-3xl text-ink-soft">{t(school ? 'introSchool' : 'intro')}</p>
      </header>
      <ApprovalsNoticeProvider>
        {view.generalEmailMissing ? (
          <p className="rounded-xl border-2 border-amber-300 bg-amber-50 p-3 text-sm font-semibold text-amber-950" data-testid="payout-general-email-missing">
            {t('generalEmailMissing')}{' '}
            <Link href={`/panel/${organization.slug}/ajustes`} className="font-bold underline underline-offset-4">
              {t('generalEmailCta')}
            </Link>
          </p>
        ) : null}
        {view.ready.length === 0 && view.history.length === 0 && view.charges.length === 0 && view.debts.debts.length === 0 && view.debts.payments.length === 0 && !view.debts.paymentInProgress && korum.empty && view.debts.closedBreaches.length === 0 ? (
          <EmptyState
            icon="🏆"
            title={t(school ? 'empty.titleSchool' : 'empty.title')}
            description={t(school ? 'empty.textSchool' : 'empty.text')}
            action={
              <Link href={`/panel/${organization.slug}`} className="tactile-btn">
                {t('empty.cta')}
              </Link>
            }
          />
        ) : null}

        <OrganizationDebts orgSlug={organization.slug} locale={locale} summary={view.debts} canAct={canAct} />

        {view.ready.map((initiative) => {
          const blocked = initiative.blockers.length > 0 || !view.payable;
          const debtCollected = initiative.debtCollection?.collectedCents ?? 0;
          const boosted = initiative.selfBoostCents > 0;
          const columns = 4 + (boosted ? 1 : 0) + (initiative.entityCharge ? 1 : 0) + (debtCollected > 0 ? 1 : 0);
          return (
            <section key={initiative.id} aria-labelledby={`payout-${initiative.id}`} className="korum-trust-vault flex flex-col gap-4 rounded-2xl border-2 border-varsity-navy bg-white p-5" data-testid={`payout-ready-${initiative.id}`}>
              <div className="flex flex-col gap-1">
                <span className="self-start rounded-full bg-emerald-100 px-2.5 py-0.5 text-xs font-extrabold uppercase text-emerald-900">{t('badge')}</span>
                <h2 id={`payout-${initiative.id}`} className="wrap-break-word font-joy text-2xl font-bold text-varsity-navy">
                  {`🏆 ${initiative.title}`}
                </h2>
                <p className="font-corp text-sm tabular-nums text-ink-soft">{initiative.walletEscrowId}</p>
              </div>
              <dl className={`mobile-stack grid gap-2 font-corp tabular-nums sm:grid-cols-2 ${columns === 6 ? 'lg:grid-cols-6' : columns === 5 ? 'lg:grid-cols-5' : 'lg:grid-cols-4'}`}>
                {(
                  [
                    ['raised', initiative.raisedCents],
                    // Con el Auto-Impulso, la comisión entera y la bonificación en negativo, como en la factura (decisión 237): las cifras siguen sumando el neto.
                    ['korumFee', initiative.korumFeeCents + initiative.selfBoostCents],
                    ...(boosted ? ([['selfBoost', -initiative.selfBoostCents]] as const) : []),
                    ['gateway', initiative.gatewayInGoalCents + initiative.surplus.surplusGatewayCents],
                    ...(initiative.entityCharge ? ([['entityCharge', initiative.entityCharge.deductedCents]] as const) : []),
                    ...(debtCollected > 0 ? ([['debtCollected', debtCollected]] as const) : []),
                    ['net', initiative.netPaidCents]
                  ] as const
                ).map(([key, cents]) => (
                  <div key={key} className={key === 'net' ? 'rounded-xl border-2 border-varsity-emerald bg-emerald-50 p-3' : 'rounded-xl border border-varsity-navy/15 p-3'}>
                    <dt className="text-xs font-bold uppercase text-ink-soft">{t(`figures.${key}`)}</dt>
                    <dd className="text-lg font-extrabold text-varsity-navy">
                      <CurrencyText cents={cents} />
                    </dd>
                  </div>
                ))}
              </dl>
              {boosted ? (
                // Auto-Impulso (Sprint 5.21, decisión 81): KORUM completó la meta rebajando su comisión; nunca es dinero en la hucha.
                <p className="rounded-xl border border-varsity-emerald/40 bg-emerald-50 p-3 text-sm text-emerald-950" data-testid={`payout-self-boost-${initiative.id}`}>
                  {t('selfBoost', { amount: money(initiative.selfBoostCents) })}
                </p>
              ) : null}
              {initiative.surplus.surplusCents > 0 ? (
                // Reserva adicional del proyecto (Sprint 5.17b, decisiones 68 y 128): lo recaudado de más lleva la comisión de la campaña y la pasarela de esos pagos.
                <p className="rounded-xl border border-varsity-emerald/40 bg-emerald-50 p-3 text-sm text-emerald-950" data-testid={`payout-surplus-${initiative.id}`}>
                  {t('surplus', { surplus: money(initiative.surplus.surplusCents), fee: money(initiative.surplus.surplusFeeCents), gateway: money(initiative.surplus.surplusGatewayCents), net: money(initiative.surplus.surplusNetCents) })}
                </p>
              ) : null}
              {initiative.entityCharge ? (
                // Lo que la entidad paga por las devoluciones que provocó en esta venta (Sprint 5.20b2, decisión 179): se descuenta de lo que queda y el resto es deuda.
                <p className="rounded-xl border border-varsity-navy/20 bg-slate-50 p-3 text-sm text-ink" data-testid={`payout-entity-charge-${initiative.id}`}>
                  {t('entityCharge', { refunds: initiative.entityCharge.refunds, total: money(initiative.entityCharge.totalCents) })}
                  {initiative.entityCharge.debtCents > 0 ? ` ${t('entityChargeDebt', { deducted: money(initiative.entityCharge.deductedCents), debt: money(initiative.entityCharge.debtCents) })}` : null}
                </p>
              ) : null}
              {initiative.debtCollection && debtCollected > 0 ? (
                // Lo que la entidad debe a KORUM se descuenta de esta liquidación (Sprint 5.20c, decisión 191): cuánto, de cuánto en total y en qué etapa.
                <p className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950" data-testid={`payout-debt-collection-${initiative.id}`}>
                  {t('debtCollection', { amount: money(debtCollected), total: money(view.debts.outstandingCents), stage: initiative.debtCollection.stage })}{' '}
                  <a href="#deudas" className="font-bold underline underline-offset-4">
                    {t('debtCollectionCta')}
                  </a>
                </p>
              ) : null}
              {initiative.window ? (
                <p
                  className={initiative.window.daysLeft <= SPLIT_WINDOW_WARNING_DAYS ? 'rounded-xl border-2 border-amber-300 bg-amber-50 p-3 text-sm font-semibold text-amber-950' : 'text-sm font-semibold text-varsity-navy'}
                  data-testid={`payout-window-${initiative.id}`}
                >
                  {`⏳ ${t('window', { date: date(initiative.window.deadline), days: initiative.window.daysLeft })}`}
                </p>
              ) : null}
              {initiative.autoDeliveryAt ? (
                <p className="text-sm text-ink-soft" data-testid={`payout-auto-delivery-${initiative.id}`}>
                  {initiative.autoDeliveryDue ? t('autoDeliveryDue') : t('autoDelivery', { date: date(initiative.autoDeliveryAt) })}
                </p>
              ) : null}
              {initiative.blockers.length > 0 ? (
                <ul className="flex flex-col gap-2" aria-label={t('blockersLabel')} data-testid={`payout-blockers-${initiative.id}`}>
                  {initiative.blockers.map((blocker) => (
                    <li key={blocker} className="rounded-xl border-2 border-amber-300 bg-amber-50 p-3 text-sm font-semibold text-amber-950">
                      {t(`blockers.${blocker}`)}{' '}
                      {BLOCKER_LINKS[blocker] ? (
                        <Link href={`/panel/${organization.slug}/${BLOCKER_LINKS[blocker]}`} className="font-bold underline underline-offset-4">
                          {t(`blockerCta.${blocker}`)}
                        </Link>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : null}
              {initiative.pending ? (
                <CampaignPayoutPending
                  orgSlug={organization.slug}
                  initiativeId={initiative.id}
                  payout={initiative.pending}
                  format={initiative.format}
                  declared={initiative.declared}
                  canAct={canAct}
                  blocked={blocked}
                  editor={<CampaignPayoutForm orgSlug={organization.slug} initiative={initiative} beneficiaryName={view.beneficiaryName} organizationAccount={view.organizationAccount} maxInvoiceBytes={DIRECT_UPLOAD_RULES.PROVIDER_INVOICE.maxBytes} />}
                />
              ) : canAct && !blocked ? (
                <CampaignPayoutForm orgSlug={organization.slug} initiative={initiative} beneficiaryName={view.beneficiaryName} organizationAccount={view.organizationAccount} maxInvoiceBytes={DIRECT_UPLOAD_RULES.PROVIDER_INVOICE.maxBytes} />
              ) : !canAct ? (
                <p className="text-sm text-ink-soft">{t('readOnly')}</p>
              ) : null}
              <Link href={`/panel/${organization.slug}/logros`} className="inline-flex min-h-11 w-fit items-center text-sm font-bold text-varsity-navy underline underline-offset-4">
                {`📷 ${t('photosHint')}`}
              </Link>
            </section>
          );
        })}

        <CampaignPayoutHistory orgSlug={organization.slug} locale={locale} history={view.history} canAct={canAct} />
        <EntityCharges orgSlug={organization.slug} locale={locale} charges={view.charges} totals={view.chargeTotals} />
        <KorumPayments orgSlug={organization.slug} locale={locale} view={korum} canAct={canAct} />
      </ApprovalsNoticeProvider>
    </div>
  );
}
