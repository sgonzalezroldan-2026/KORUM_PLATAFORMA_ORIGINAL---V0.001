import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { CurrencyText } from '@/components/ui/currency-text';
import { EmptyState } from '@/components/ui/empty-state';
import { FocusOnArrival } from '@/components/ui/focus-on-arrival';
import { DEBT_PAYMENT_ORDER_PATTERN } from '@/core/finance/entity-debt-payment-rules';
import { Link } from '@/i18n/navigation';
import type { Locale } from '@/i18n/routing';
import { requirePanelAccess } from '@/lib/auth/guards';
import { panelInvoiceHref } from '@/lib/panel/links';
import { getPrisma } from '@/lib/prisma';
import { firstParam as first } from '@/lib/search-params';
import { loadDebtPaymentResult, type DebtPaymentResultView } from '@/services/debts/debt-payments';

/**
 * Vuelta de la página de PAYCOMET tras pagar una deuda (Sprint 5.20c2). Enseña lo que ya está guardado, que lo decide el aviso de PAYCOMET y nunca la vuelta: cobrado
 * (lo que bajó, lo que sobraba y se devuelve, y lo que queda), esperando la confirmación, no cobrado o devuelto por el banco. Solo un pago de esta entidad y para
 * quien firma por ella; el número de pedido no da acceso a nada por sí solo. Dinámica: depende de la sesión.
 * Desde el Sprint 5.20c4 también la de un pago a KORUM que no es una deuda (una aportación voluntaria o un servicio pedido), con sus textos y su factura.
 */
export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: { params: Promise<{ locale: Locale }> }): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: 'panel.payouts.debts.result' });
  return { title: t('metaTitle'), robots: { index: false, follow: false } };
}

export default async function DebtPaymentResultPage({ params, searchParams }: { params: Promise<{ locale: Locale; orgSlug: string }>; searchParams: Promise<{ pedido?: string | string[] }> }) {
  const { locale, orgSlug } = await params;
  setRequestLocale(locale);
  const { actor, organization } = await requirePanelAccess(locale, orgSlug);
  const [t, tk] = await Promise.all([getTranslations({ locale, namespace: 'panel.payouts.debts.result' }), getTranslations({ locale, namespace: 'panel.payouts.korum.result' })]);
  const order = first((await searchParams).pedido);
  const result = DEBT_PAYMENT_ORDER_PATTERN.test(order) ? await loadDebtPaymentResult(getPrisma(), actor, organization.id, order) : null;
  const back = (
    <Link href={`/panel/${organization.slug}/liquidaciones#deudas`} className="tactile-btn w-fit" data-testid="debt-result-back">
      {t('back')}
    </Link>
  );
  if (!result) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-8">
        <EmptyState icon="🔎" title={t('notFound.title')} description={t('notFound.text')} headingLevel={1} action={back} />
      </div>
    );
  }
  if (result.purpose !== 'DEBT') return <KorumPaymentResult result={result} orgSlug={organization.slug} locale={locale} t={tk} />;
  const tone = result.status === 'COMPLETED' ? 'border-varsity-emerald bg-emerald-50 text-emerald-950' : result.status === 'PENDING' ? 'border-amber-300 bg-amber-50 text-amber-950' : 'border-red-300 bg-red-50 text-red-950';
  return (
    <section className="korum-trust-vault mx-auto flex max-w-2xl flex-col gap-4 px-4 py-8" aria-labelledby="debt-result-title" data-testid="debt-result">
      <FocusOnArrival targetId="debt-result-title" />
      <h1 id="debt-result-title" tabIndex={-1} className="font-corp text-2xl font-extrabold text-varsity-navy outline-offset-4">
        {t(`titles.${result.status}`)}
      </h1>
      <p role="status" className={`rounded-xl border-2 p-3 font-semibold ${tone}`} data-testid={`debt-result-${result.status}`}>
        {/* Un pago que llega cuando ya no se debía nada no ha bajado ninguna deuda: se dice así, y que se devuelve entero. */}
        {t(result.status === 'COMPLETED' && result.appliedCents === 0 ? 'texts.COMPLETED_NOTHING' : `texts.${result.status}`)}
      </p>
      <dl className="mobile-stack grid gap-2 rounded-2xl border border-varsity-navy/15 bg-white p-4 font-corp tabular-nums sm:grid-cols-2">
        <dt className="font-bold text-ink-soft">{t('order')}</dt>
        <dd className="wrap-break-word font-extrabold text-varsity-navy sm:text-end">{result.order}</dd>
        <dt className="font-bold text-ink-soft">{t('method')}</dt>
        <dd className="font-extrabold text-varsity-navy sm:text-end">{t(`methods.${result.method}`)}</dd>
        <dt className="font-bold text-ink-soft">{t('amount')}</dt>
        <dd className="sm:text-end">
          <CurrencyText cents={result.amountCents} className="font-extrabold text-varsity-navy" />
        </dd>
        {result.status === 'COMPLETED' ? (
          <>
            <dt className="font-bold text-ink-soft">{t('applied')}</dt>
            <dd className="sm:text-end" data-testid="debt-result-applied">
              <CurrencyText cents={result.appliedCents} className="font-extrabold text-varsity-navy" />
            </dd>
          </>
        ) : null}
        {result.status === 'COMPLETED' && result.excessCents > 0 ? (
          <>
            <dt className="font-bold text-ink-soft">{t(result.excessRefunded ? 'excessRefunded' : 'excessPending')}</dt>
            <dd className="sm:text-end" data-testid="debt-result-excess">
              <CurrencyText cents={result.excessCents} className="font-extrabold text-varsity-navy" />
            </dd>
          </>
        ) : null}
        <dt className="font-bold text-ink-soft">{t('outstanding')}</dt>
        <dd className="sm:text-end" data-testid="debt-result-outstanding">
          <CurrencyText cents={result.outstandingCents} className="font-extrabold text-varsity-navy" />
        </dd>
      </dl>
      {result.status === 'COMPLETED' && result.excessCents > 0 ? <p className="text-sm text-ink">{t('excessWhy')}</p> : null}
      {result.status === 'COMPLETED' ? (
        <p className="text-sm text-ink-soft" data-testid="debt-result-receipt">
          {/* Si lleva IVA o no depende de a qué deudas fue (N70): el cargo ya lo lleva en su factura; lo reclamado tras un contracargo no lo lleva. */}
          {[t('receipt'), ...result.paid.map((tag) => t(`receiptVat.${tag}`))].join(' ')}
        </p>
      ) : null}
      {result.status === 'PENDING' ? (
        <Link href={{ pathname: `/panel/${organization.slug}/liquidaciones/pago-deuda`, query: { pedido: result.order } }} className="inline-flex min-h-11 w-fit items-center font-bold text-varsity-navy underline underline-offset-4" data-testid="debt-result-refresh">
          {t('refresh')}
        </Link>
      ) : null}
      {back}
    </section>
  );
}

/** La vuelta de un pago a KORUM que no es una deuda (Sprint 5.20c4): cobrado (con la factura de un servicio o el número de pedido de la aportación), esperando, no cobrado o devuelto por el banco. */
function KorumPaymentResult({ result, orgSlug, locale, t }: { result: DebtPaymentResultView; orgSlug: string; locale: Locale; t: Awaited<ReturnType<typeof getTranslations>> }) {
  const tone = result.status === 'COMPLETED' ? 'border-varsity-emerald bg-emerald-50 text-emerald-950' : result.status === 'PENDING' ? 'border-amber-300 bg-amber-50 text-amber-950' : 'border-red-300 bg-red-50 text-red-950';
  const kind = result.purpose === 'SERVICE' ? 'SERVICE' : 'VOLUNTARY';
  // Lo que no se pudo aplicar (un servicio ya pagado o retirado, o la entidad ya cerrada) se devuelve entero.
  // Un contracargo dice lo que pasó: un pago que no llegó a aplicarse no tenía factura ni reabre nada; uno aplicado sin factura emitida no tiene nada que anular;
  // y si la rectificativa aún no se pudo emitir, se anulará cuando se pueda.
  const text =
    result.status === 'COMPLETED' && result.appliedCents === 0
      ? kind === 'SERVICE'
        ? 'texts.COMPLETED_NOTHING'
        : 'texts.COMPLETED_NOTHING_VOLUNTARY'
      : result.status === 'CHARGEBACK' && kind === 'SERVICE'
        ? result.appliedCents === 0
          ? 'texts.CHARGEBACK_NOT_APPLIED'
          : !result.invoice
            ? result.invoiceOutside
              ? 'texts.CHARGEBACK_SERVICE_OUTSIDE'
              : 'texts.CHARGEBACK_SERVICE_NO_INVOICE'
            : result.invoice.rectified
              ? 'texts.CHARGEBACK_SERVICE'
              : 'texts.CHARGEBACK_SERVICE_RECTIFY_PENDING'
        : `texts.${result.status}_${kind}`;
  return (
    <section className="korum-trust-vault mx-auto flex max-w-2xl flex-col gap-4 px-4 py-8" aria-labelledby="korum-result-title" data-testid="korum-result">
      <FocusOnArrival targetId="korum-result-title" />
      <h1 id="korum-result-title" tabIndex={-1} className="font-corp text-2xl font-extrabold text-varsity-navy outline-offset-4">
        {t(`titles.${result.status}`)}
      </h1>
      <p role="status" className={`rounded-xl border-2 p-3 font-semibold ${tone}`} data-testid={`korum-result-${result.status}`}>
        {t(text, { reference: result.serviceReference ?? '' })}
      </p>
      <dl className="mobile-stack grid gap-2 rounded-2xl border border-varsity-navy/15 bg-white p-4 font-corp tabular-nums sm:grid-cols-2">
        <dt className="font-bold text-ink-soft">{t('order')}</dt>
        <dd className="wrap-break-word font-extrabold text-varsity-navy sm:text-end">{result.order}</dd>
        <dt className="font-bold text-ink-soft">{t('concept')}</dt>
        <dd className="font-extrabold text-varsity-navy sm:text-end">{kind === 'SERVICE' ? t('concepts.SERVICE', { reference: result.serviceReference ?? '' }) : t('concepts.VOLUNTARY')}</dd>
        <dt className="font-bold text-ink-soft">{t('method')}</dt>
        <dd className="font-extrabold text-varsity-navy sm:text-end">{t(`methods.${result.method}`)}</dd>
        <dt className="font-bold text-ink-soft">{t('amount')}</dt>
        <dd className="sm:text-end">
          <CurrencyText cents={result.amountCents} className="font-extrabold text-varsity-navy" />
        </dd>
        {result.status === 'COMPLETED' && result.excessCents > 0 ? (
          <>
            <dt className="font-bold text-ink-soft">{t(result.excessRefunded ? 'excessRefunded' : 'excessPending')}</dt>
            <dd className="sm:text-end" data-testid="korum-result-excess">
              <CurrencyText cents={result.excessCents} className="font-extrabold text-varsity-navy" />
            </dd>
          </>
        ) : null}
      </dl>
      {result.status === 'COMPLETED' && result.appliedCents > 0 ? (
        result.invoice ? (
          <a href={panelInvoiceHref(orgSlug, result.invoice.id, locale)} className="inline-flex min-h-11 w-fit items-center font-bold text-varsity-navy underline underline-offset-4" data-testid="korum-result-invoice">
            {t('downloadInvoice', { number: result.invoice.number })}
          </a>
        ) : (
          <p className="text-sm text-ink-soft" data-testid="korum-result-receipt">
            {t(kind !== 'SERVICE' ? 'receipt' : result.invoiceOutside ? 'invoiceOutside' : 'invoicePending')}
          </p>
        )
      ) : null}
      {result.status === 'PENDING' ? (
        <Link href={{ pathname: `/panel/${orgSlug}/liquidaciones/pago-deuda`, query: { pedido: result.order } }} className="inline-flex min-h-11 w-fit items-center font-bold text-varsity-navy underline underline-offset-4" data-testid="korum-result-refresh">
          {t('refresh')}
        </Link>
      ) : null}
      <Link href={`/panel/${orgSlug}/liquidaciones#pagos-korum`} className="tactile-btn w-fit" data-testid="korum-result-back">
        {t('back')}
      </Link>
    </section>
  );
}
