import { useLocale, useTranslations } from 'next-intl';
import { CurrencyText } from '@/components/ui/currency-text';
import { formatCents } from '@/core/finance/money';
import type { RefundCostSummary } from '@/core/finance/refund-costs';
import { isLocale } from '@/i18n/routing';

const CARD = 'korum-trust-vault flex flex-col gap-1 p-4';

/**
 * Lo que cuestan a KORUM las devoluciones y los contracargos (Sprint 5.20a3, decisión 72), de toda la plataforma y de toda su historia, leído del libro mayor:
 * en total, por campaña fallida media y frente a la comisión de las campañas conseguidas, para calibrar la comisión si PAYCOMET cobra por devolver. No sigue
 * los filtros del negocio (lo dice el texto).
 */
export function RefundCostsPanel({ costs }: { costs: RefundCostSummary }) {
  const t = useTranslations('admin.refundCosts');
  const current = useLocale();
  const locale = isLocale(current) ? current : 'es';
  const cards: Array<{ key: string; label: string; cents: number; detail: string }> = [
    { key: 'refunds', label: t('refunds'), cents: costs.refundsCostCents, detail: t('refundsDetail') },
    { key: 'chargebacks', label: t('chargebacks'), cents: costs.chargebacksCostCents, detail: t('chargebacksDetail') },
    { key: 'total', label: t('total'), cents: costs.totalCostCents, detail: t('totalDetail') }
  ];

  return (
    <div className="flex flex-col gap-3" data-testid="refund-costs">
      <p className="text-sm text-ink-soft">{t('hint')}</p>
      <dl className="mobile-stack grid gap-4 md:grid-cols-3">
        {cards.map((card) => (
          <div key={card.key} className={CARD} data-testid={`refund-costs-${card.key}`}>
            <dt className="text-sm font-semibold text-ink-soft">{card.label}</dt>
            <dd className="font-corp text-2xl font-extrabold text-varsity-navy">
              <CurrencyText cents={card.cents} />
            </dd>
            <dd className="text-sm text-ink-soft">{card.detail}</dd>
          </div>
        ))}
      </dl>
      <dl className="mobile-stack grid gap-4 md:grid-cols-2">
        <div className={CARD} data-testid="refund-costs-average">
          <dt className="text-sm font-semibold text-ink-soft">{t('average')}</dt>
          <dd className="font-corp text-xl font-extrabold text-varsity-navy">
            {costs.averageFailedCampaignCents === null ? t('noFailed') : <CurrencyText cents={costs.averageFailedCampaignCents} />}
          </dd>
          <dd className="text-sm text-ink-soft">{t('averageDetail', { count: costs.failedCampaigns })}</dd>
        </div>
        <div className={CARD} data-testid="refund-costs-commission">
          <dt className="text-sm font-semibold text-ink-soft">{t('commission')}</dt>
          <dd className="font-corp text-xl font-extrabold text-varsity-navy">
            <CurrencyText cents={costs.achievedCommissionCents} />
          </dd>
          <dd className="text-sm text-ink-soft">{t('commissionDetail')}</dd>
        </div>
      </dl>
      {costs.uncoveredCents > 0 ? (
        <p className="rounded-lg border-2 border-red-800 bg-red-50 p-3 font-semibold text-red-900" data-testid="refund-costs-uncovered">
          <span aria-hidden="true">{'❗ '}</span>
          {t('uncovered', { amount: formatCents(costs.uncoveredCents, locale) })}
        </p>
      ) : (
        <p className="rounded-lg border-2 border-varsity-emerald bg-emerald-50 p-3 font-semibold text-varsity-emerald" data-testid="refund-costs-covered">
          {t('covered')}
        </p>
      )}
    </div>
  );
}
