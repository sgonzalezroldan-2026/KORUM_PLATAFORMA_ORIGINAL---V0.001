import { getFormatter, getTranslations } from 'next-intl/server';
import { CurrencyText } from '@/components/ui/currency-text';
import { PLEDGE_FEE_REASON } from '@/core/finance/partial-refund-review-rules';
import type { Locale } from '@/i18n/routing';
import { dossierHref } from '@/lib/dossier/dossier-picker-result';
import type { HeldRefundView } from '@/services/admin/held-refunds.service';
import { HeldRefundReview } from './held-refund-review';

const TIME = { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Madrid' } as const;

/**
 * Devoluciones parciales retenidas (Sprint 5.19c, N27): lo no gastado de unos vales o la gestión de Mi Hucha que no se ha enviado porque a su cobro le llegó un
 * contracargo o una devolución por otro importe, o porque la liquidación ya repartió el cobro. Cada tarjeta enseña lo que hace falta para revisarlo con PAYCOMET (el
 * pedido, la campaña, qué se iba a devolver y los avisos que esperan, con el expediente de la aportación) y lo que se puede hacer; si no se puede hacer nada aquí,
 * por qué. Sin datos de quien pagó.
 */
export async function HeldRefunds({ items, locale }: { items: HeldRefundView[]; locale: Locale }) {
  const [t, format] = await Promise.all([getTranslations({ locale, namespace: 'admin.chargebacks.held' }), getFormatter({ locale })]);
  if (items.length === 0) {
    return (
      <p className="rounded-xl bg-white p-4 text-ink-soft" data-testid="held-refunds-empty">
        {t('empty')}
      </p>
    );
  }
  return (
    <ul className="flex flex-col gap-4" data-testid="held-refunds">
      {items.map((item) => {
        const pledge = item.reason === PLEDGE_FEE_REASON;
        return (
          <li key={item.contributionId} id={`devolucion-${item.contributionId}`} className="flex scroll-mt-24 flex-col gap-3 rounded-2xl border-2 border-varsity-navy/20 bg-white p-4" data-testid={`held-refund-${item.contributionId}`}>
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="flex flex-col gap-1">
                <h3 className="font-corp text-lg font-extrabold text-varsity-navy wrap-anywhere">{`${item.initiativeTitle} · ${item.organizationName}`}</h3>
                <p className="text-sm text-ink-soft">{pledge ? t('kind.pledge') : t('kind.vouchers', { count: item.vouchers })}</p>
              </div>
              <p className={`rounded-full px-3 py-1 text-sm font-bold ${item.status === 'ON_HOLD' ? 'bg-amber-100 text-amber-950' : 'bg-slate-100 text-slate-900'}`}>{t(`status.${item.status === 'ON_HOLD' ? 'ON_HOLD' : 'OTHER'}`)}</p>
            </div>
            <dl className="mobile-stack grid gap-3 text-sm sm:grid-cols-2">
              <div>
                <dt className="font-bold text-varsity-navy">{t('fields.amount')}</dt>
                <dd className="font-corp tabular-nums">
                  <CurrencyText cents={item.amountCents} />
                </dd>
              </div>
              <div>
                <dt className="font-bold text-varsity-navy">{t('fields.escrow')}</dt>
                <dd className="font-corp tabular-nums">
                  <CurrencyText cents={item.escrowCents} />
                </dd>
              </div>
              <div>
                <dt className="font-bold text-varsity-navy">{t('fields.charged')}</dt>
                <dd className="font-corp tabular-nums">
                  <CurrencyText cents={item.chargedCents} />
                </dd>
              </div>
              <div>
                <dt className="font-bold text-varsity-navy">{t('fields.approvedAt')}</dt>
                <dd>{format.dateTime(new Date(item.createdAt), TIME)}</dd>
              </div>
              <div>
                <dt className="font-bold text-varsity-navy">{t('fields.order')}</dt>
                <dd className="font-corp tabular-nums wrap-anywhere">{item.paycometOrder ?? t('none')}</dd>
              </div>
              <div>
                <dt className="font-bold text-varsity-navy">{t('fields.campaign')}</dt>
                <dd className="font-corp tabular-nums">{t('fields.campaignNumber', { id: item.initiativeId })}</dd>
              </div>
            </dl>
            <div className="flex flex-col gap-1 text-sm">
              <p className="font-bold text-varsity-navy">{t('notices.title')}</p>
              {item.notices.length === 0 ? (
                <p className="text-ink-soft" data-testid={`held-refund-no-notices-${item.contributionId}`}>
                  {t('notices.none')}
                </p>
              ) : (
                <ul className="flex flex-col gap-1" data-testid={`held-refund-notices-${item.contributionId}`}>
                  {item.notices.map((notice, index) => (
                    <li key={`${notice.receivedAt}-${index}`}>
                      {t(`notices.${notice.kind}`)}
                      {notice.amountCents !== null ? (
                        <>
                          {' · '}
                          <CurrencyText cents={notice.amountCents} className="font-corp tabular-nums" />
                        </>
                      ) : null}
                      {` · ${format.dateTime(new Date(notice.receivedAt), TIME)}`}
                      {notice.matches ? null : <span className="font-semibold text-amber-950">{` · ${t('notices.unmatched')}`}</span>}
                    </li>
                  ))}
                </ul>
              )}
              <a href={dossierHref('console', 'contribution', item.contributionId, locale)} className="inline-flex min-h-11 w-fit items-center font-bold text-varsity-navy underline">
                {t('dossier')}
              </a>
            </div>
            {item.none !== null ? (
              <p className="rounded-xl bg-amber-50 p-3 text-sm text-amber-950" data-testid={`held-refund-blocked-${item.contributionId}`}>
                {t(`blocks.${item.none}`)}
              </p>
            ) : (
              <>
                {Object.entries(item.blocks).map(([outcome, block]) => (
                  <p key={outcome} className="rounded-xl bg-slate-50 p-3 text-sm text-ink-soft" data-testid={`held-refund-block-${item.contributionId}-${outcome}`}>
                    {t(`blocks.${block}`)}
                  </p>
                ))}
                <HeldRefundReview contributionId={item.contributionId} outcomes={item.outcomes} noticeCount={item.notices.length} pledge={pledge} />
              </>
            )}
          </li>
        );
      })}
    </ul>
  );
}
