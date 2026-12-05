import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { SimulatorButtons } from '@/components/checkout/simulator-buttons';
import { CurrencyText } from '@/components/ui/currency-text';
import { EmptyState } from '@/components/ui/empty-state';
import { getEnv } from '@/config/env';
import { DEBT_PAYMENT_ORDER_PATTERN } from '@/core/finance/entity-debt-payment-rules';
import type { Locale } from '@/i18n/routing';
import { requirePanelAccess } from '@/lib/auth/guards';
import { getPrisma } from '@/lib/prisma';
import { loadDebtPaymentResult } from '@/services/debts/debt-payments';
import { settleSimulatedDebtPaymentAction } from '../../debt-actions';

/**
 * Página de pago simulada para el pago de una deuda (Sprint 5.20c2, solo con `PAYCOMET_MODE=mock`): sustituye a la de PAYCOMET mientras no hay cobros reales. Con
 * `sandbox` o `live` no existe (404). Solo para quien firma por la entidad dueña del pago, y solo un pago aún pendiente.
 */
export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: { params: Promise<{ locale: Locale }> }): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: 'portal.simulator' });
  return { title: t('metaTitle'), robots: { index: false, follow: false }, referrer: 'no-referrer' };
}

const first = (value: string | string[] | undefined): string => (Array.isArray(value) ? (value[0] ?? '') : (value ?? ''));

export default async function DebtPaymentSimulatorPage({ params, searchParams }: { params: Promise<{ locale: Locale; orgSlug: string }>; searchParams: Promise<{ pedido?: string | string[] }> }) {
  const { locale, orgSlug } = await params;
  if (getEnv().PAYCOMET_MODE !== 'mock') notFound();
  setRequestLocale(locale);
  const { actor, organization } = await requirePanelAccess(locale, orgSlug);
  const [t, tDebt] = await Promise.all([getTranslations({ locale, namespace: 'portal.simulator' }), getTranslations({ locale, namespace: 'panel.payouts.debts.result' })]);
  const order = first((await searchParams).pedido);
  const payment = DEBT_PAYMENT_ORDER_PATTERN.test(order) ? await loadDebtPaymentResult(getPrisma(), actor, organization.id, order) : null;
  if (!payment || payment.status !== 'PENDING') {
    return (
      <div className="mx-auto max-w-md p-6">
        <EmptyState icon="🧪" title={t('invalid.title')} description={tDebt('simulatorInvalid')} headingLevel={1} role="alert" />
      </div>
    );
  }
  return (
    <section className="korum-trust-vault mx-auto max-w-md space-y-4 p-6" aria-labelledby="simulator-title" data-testid="debt-simulator">
      <h1 id="simulator-title" className="font-corp text-xl font-extrabold text-varsity-navy">
        <span aria-hidden="true">{'🧪 '}</span>
        {t('title')}
      </h1>
      <p className="rounded-xl bg-amber-50 p-3 text-sm font-semibold text-amber-950">{t('intro')}</p>
      <dl className="grid grid-cols-2 gap-2 rounded-2xl bg-patio-cream p-4">
        <dt className="font-bold text-ink-soft">{t('amount')}</dt>
        <dd className="text-end">
          <CurrencyText cents={payment.amountCents} className="text-lg font-extrabold text-varsity-navy" />
        </dd>
        <dt className="font-bold text-ink-soft">{t('method')}</dt>
        <dd className="text-end font-extrabold text-varsity-navy">{t(`methods.${payment.method}`)}</dd>
      </dl>
      <SimulatorButtons orgSlug={organization.slug} order={order} settle={settleSimulatedDebtPaymentAction} />
    </section>
  );
}
