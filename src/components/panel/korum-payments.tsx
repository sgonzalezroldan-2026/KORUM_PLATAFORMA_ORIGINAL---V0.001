import { getFormatter, getTranslations } from 'next-intl/server';
import { formatCents } from '@/core/finance/money';
import type { Locale } from '@/i18n/routing';
import { panelInvoiceHref } from '@/lib/panel/links';
import type { KorumPaymentsPanelView, KorumPaymentView, KorumServiceView } from '@/services/korum-payments/korum-payments-view';
import { KorumPaymentForm } from './korum-payment-form';

const STATUS_STYLE = { OPEN: 'bg-amber-100 text-amber-950', PAID: 'bg-emerald-100 text-emerald-950', WITHDRAWN: 'bg-slate-100 text-slate-900' } as const;

/**
 * «Pagos a KORUM» en Liquidaciones (Sprint 5.20c4, N58): lo que la entidad paga a KORUM y no es una deuda. Arriba, los servicios que KORUM le ha pedido, con su
 * concepto, su base, su IVA y su total, y el botón para pagarlos enteros (decisión 233); si no se pagan no pasa nada más: no es una deuda, no se descuenta de
 * ninguna liquidación ni bloquea publicar (decisión 234). Después, la aportación voluntaria a KORUM, plegada, sin IVA ni factura (decisión 232), que no se
 * ofrece con la entidad suspendida, de baja o con deudas. Abajo, los pagos hechos con su factura (un servicio) o su número de pedido (la aportación). Quien
 * firma paga; el Super-Admin lo ve sin poder pagar.
 */
export async function KorumPayments({ orgSlug, locale, view, canAct }: { orgSlug: string; locale: Locale; view: KorumPaymentsPanelView; canAct: boolean }) {
  const [t, format] = await Promise.all([getTranslations({ locale, namespace: 'panel.payouts.korum' }), getFormatter({ locale })]);
  const day = (iso: string) => format.dateTime(new Date(iso), { dateStyle: 'long', timeZone: 'Europe/Madrid' });
  const money = (cents: number) => formatCents(cents, locale);
  const open = view.services.filter((service) => service.status === 'OPEN');
  const closed = view.services.filter((service) => service.status !== 'OPEN');
  const canPay = canAct && view.inProgress === null;

  return (
    <section id="pagos-korum" aria-labelledby="korum-payments" className="flex scroll-mt-24 flex-col gap-3" data-testid="korum-payments">
      <h2 id="korum-payments" className="font-corp text-xl font-extrabold text-varsity-navy">
        {t('title')}
      </h2>
      <p className="max-w-3xl text-sm text-ink-soft">{t('intro')}</p>
      {view.inProgress ? (
        <p role="status" className="max-w-3xl rounded-xl border-2 border-amber-300 bg-amber-50 p-3 text-sm font-semibold text-amber-950" data-testid="korum-payments-in-progress">
          {t('inProgress', { amount: money(view.inProgress.amountCents), order: view.inProgress.order })}
        </p>
      ) : null}
      {open.length > 0 ? (
        <ul className="flex flex-col gap-3" aria-label={t('services.openLabel')}>
          {open.map((service) => (
            <li key={service.id} className="korum-trust-vault flex flex-col gap-3 rounded-2xl border-2 border-varsity-navy bg-white p-4" data-testid={`korum-service-${service.id}`}>
              <ServiceHeader service={service} t={t} day={day} money={money} />
              <p className="max-w-3xl text-sm text-ink-soft">{t('services.notDebt')}</p>
              {canPay ? (
                <KorumPaymentForm orgSlug={orgSlug} target={{ purpose: 'SERVICE', serviceRequestId: service.id, reference: service.reference, totalCents: service.totalCents, vatCents: service.vatCents }} />
              ) : !canAct ? (
                <p className="text-sm text-ink-soft">{t('readOnly')}</p>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      <details className="korum-trust-vault rounded-2xl border border-varsity-navy/20 bg-white p-4" data-testid="korum-support">
        <summary className="flex min-h-11 cursor-pointer items-center font-corp font-extrabold text-varsity-navy">{t('support.title')}</summary>
        <div className="mt-3 flex flex-col gap-3">
          <p className="max-w-3xl text-sm text-ink">{t('support.text', { min: money(view.supportMinCents), max: money(view.supportMaxCents) })}</p>
          {view.supportBlocked ? (
            <p className="max-w-3xl rounded-xl border-2 border-amber-300 bg-amber-50 p-3 text-sm font-semibold text-amber-950" data-testid="korum-support-blocked">
              {t(`support.blocked.${view.supportBlocked}`)}
            </p>
          ) : canPay ? (
            <KorumPaymentForm orgSlug={orgSlug} target={{ purpose: 'VOLUNTARY', minCents: view.supportMinCents, maxCents: view.supportMaxCents }} />
          ) : !canAct ? (
            <p className="text-sm text-ink-soft">{t('readOnly')}</p>
          ) : null}
        </div>
      </details>
      {closed.length > 0 ? (
        <div className="flex flex-col gap-2" data-testid="korum-services-closed">
          <h3 className="font-corp text-lg font-extrabold text-varsity-navy">{t('services.closedTitle')}</h3>
          <ul className="flex flex-col gap-2">
            {closed.map((service) => (
              <li key={service.id} className="korum-trust-vault flex flex-col gap-1 rounded-xl border border-varsity-navy/15 bg-white p-3 text-sm" data-testid={`korum-service-${service.id}`}>
                <ServiceHeader service={service} t={t} day={day} money={money} />
                {service.status === 'WITHDRAWN' && service.withdrawExplanation ? <span className="wrap-break-word text-ink-soft">{t('services.withdrawnWhy', { explanation: service.withdrawExplanation })}</span> : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {view.payments.length > 0 ? <PaymentList payments={view.payments} orgSlug={orgSlug} locale={locale} t={t} day={day} money={money} /> : null}
    </section>
  );
}

type Translate = Awaited<ReturnType<typeof getTranslations>>;

function ServiceHeader({ service, t, day, money }: { service: KorumServiceView; t: Translate; day: (iso: string) => string; money: (cents: number) => string }) {
  return (
    <>
      <span className="flex flex-wrap items-center justify-between gap-2">
        <span className="wrap-break-word font-corp font-extrabold text-varsity-navy">{`${service.reference} · ${service.concept}`}</span>
        <span className={`rounded-full px-2.5 py-0.5 text-xs font-extrabold ${STATUS_STYLE[service.status]}`}>{t(`services.status.${service.status}`)}</span>
      </span>
      <span className="font-corp text-sm tabular-nums text-ink">{t('services.amounts', { base: money(service.baseCents), vat: money(service.vatCents), total: money(service.totalCents) })}</span>
      <span className="text-sm text-ink-soft">{t(`services.when.${service.status}`, { date: day(service.at) })}</span>
    </>
  );
}

/** Un pago que no se pudo aplicar no está «pagado»: se devuelve, o ya se devolvió. */
function PaymentBadge({ payment, t }: { payment: KorumPaymentView; t: Translate }) {
  const badge = payment.status === 'COMPLETED' && payment.appliedCents === 0 ? (payment.excessRefunded ? 'REFUNDED' : 'REFUNDING') : payment.status;
  const tone = badge === 'CHARGEBACK' ? 'bg-red-100 text-red-950' : badge === 'COMPLETED' ? 'bg-emerald-100 text-emerald-950' : 'bg-amber-100 text-amber-950';
  return (
    <span className={`rounded-full px-2.5 py-0.5 text-xs font-extrabold ${tone}`} data-testid={`korum-payment-status-${payment.id}`}>
      {t(`payments.status.${badge}`)}
    </span>
  );
}

function PaymentList({ payments, orgSlug, locale, t, day, money }: { payments: readonly KorumPaymentView[]; orgSlug: string; locale: Locale; t: Translate; day: (iso: string) => string; money: (cents: number) => string }) {
  const link = 'inline-flex min-h-11 w-fit items-center text-sm font-bold text-varsity-navy underline underline-offset-4';
  return (
    <div className="flex flex-col gap-2" data-testid="korum-payment-history">
      <h3 className="font-corp text-lg font-extrabold text-varsity-navy">{t('payments.title')}</h3>
      <ul className="flex flex-col gap-2">
        {payments.map((payment) => (
          <li key={payment.id} className="korum-trust-vault flex flex-col gap-1 rounded-xl border border-varsity-navy/15 bg-white p-3 text-sm" data-testid={`korum-payment-${payment.id}`}>
            <span className="flex flex-wrap items-center justify-between gap-2">
              <span className="wrap-break-word font-corp font-extrabold tabular-nums text-varsity-navy">
                {payment.purpose === 'SERVICE' ? t('payments.service', { reference: payment.serviceReference ?? '', order: payment.order, date: day(payment.at) }) : t('payments.support', { order: payment.order, date: day(payment.at) })}
              </span>
              <PaymentBadge payment={payment} t={t} />
            </span>
            <span className="font-corp tabular-nums">{t('payments.amount', { amount: money(payment.amountCents) })}</span>
            {payment.excessCents > 0 && payment.status === 'COMPLETED' ? (
              <span className="font-corp tabular-nums text-ink-soft">{t(payment.excessRefunded ? 'payments.excessRefunded' : 'payments.excessPending', { amount: money(payment.excessCents) })}</span>
            ) : null}
            {payment.status === 'CHARGEBACK' ? (
              <span className="text-ink-soft">
                {t(payment.purpose !== 'SERVICE' ? 'payments.chargedBackSupport' : payment.appliedCents === 0 ? 'payments.chargedBackNotApplied' : !payment.invoice ? (payment.invoiceOutside ? 'payments.chargedBackServiceOutside' : 'payments.chargedBackServiceNoInvoice') : payment.invoice.rectified ? 'payments.chargedBackService' : 'payments.chargedBackServiceRectifyPending')}
              </span>
            ) : null}
            {payment.invoice ? (
              <a href={panelInvoiceHref(orgSlug, payment.invoice.id, locale)} className={link} data-testid={`korum-payment-invoice-${payment.id}`}>
                {t('payments.downloadInvoice', { number: payment.invoice.number })}
              </a>
            ) : payment.purpose === 'SERVICE' && payment.appliedCents > 0 && payment.status === 'COMPLETED' ? (
              <span className="text-ink-soft">{t(payment.invoiceOutside ? 'payments.invoiceOutside' : 'payments.invoicePending')}</span>
            ) : payment.purpose === 'VOLUNTARY' && payment.appliedCents > 0 ? (
              <span className="text-ink-soft">{t('payments.receipt')}</span>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
