import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { CurrencyText } from '@/components/ui/currency-text';
import { Icon } from '@/components/ui/icon';
import { formatBps } from '@/core/finance/money';
import type { VoucherCardData } from '@/core/public/view-model';
import { isLocale } from '@/i18n/routing';
import { useMoney } from './use-money';

/**
 * Bloques de una venta de vales en la ficha pública (Sprint 5.14b, QA-VAL03): **antes de comprar** se ven el precio, la validez y las existencias, los gastos de
 * gestión digital por compra y cómo se gastan (en el puesto de la entidad, con el QR). Sin lista de artículos: lo que se canjea lo explica la descripción. Con
 * la venta agotada y «sin producto» activado, el aviso de que esa aportación no da vale, ni certificado, ni se devuelve (decisiones 49 y 64).
 */

/** Cifras de la venta junto al anillo, sobre el bloque marino de la ficha: con tope, vendidos y los que quedan; sin tope, vendidos y el objetivo orientativo. */
export function VoucherStock({ voucher, sold }: { voucher: VoucherCardData; sold: number }) {
  const t = useTranslations('portal.voucher');
  return (
    <div className="flex flex-col gap-1" data-testid="voucher-stock">
      <p className="font-corp text-2xl leading-tight font-extrabold text-white tabular-nums">{voucher.capped ? t('soldOf', { sold, max: voucher.units }) : t('sold', { sold })}</p>
      <p className="text-sm text-slate-300">
        {voucher.capped && voucher.available === 0 && sold < voucher.units ? t('held') : voucher.capped ? t('left', { count: voucher.available ?? 0 }) : t('target', { count: voucher.units })}
        {' · '}
        <CurrencyText cents={voucher.priceCents} />
        {` ${t(voucher.feeMode === 'ADD' ? 'perVoucherAdd' : 'perVoucherInc')}`}
      </p>
    </div>
  );
}

export function VoucherDetails({ voucher }: { voucher: VoucherCardData }) {
  const t = useTranslations('portal.voucher');
  const format = useFormatter();
  const money = useMoney();
  const current = useLocale();
  const locale = isLocale(current) ? current : 'es';
  const validUntil = format.dateTime(new Date(voucher.validUntilIso), { dateStyle: 'long', timeZone: 'Europe/Madrid' });
  const fee = t('feeValue', { fixed: money(voucher.feeFixedCents), pct: formatBps(voucher.feeBps, locale) });

  return (
    <section aria-labelledby="vouchers-heading" className="text-sm" data-testid="voucher-details">
      <h2 id="vouchers-heading" className="flex items-center gap-2 bg-varsity-navy px-5 py-3.5 font-extrabold text-white">
        <Icon name="receipt" />
        {t('heading')}
      </h2>
      <div className="space-y-3 px-5 pt-4 pb-5">
      <dl className="space-y-2 tabular-nums">
        <div className="flex justify-between gap-3">
          <dt className="text-ink-soft">{t(voucher.feeMode === 'ADD' ? 'price' : 'priceInc')}</dt>
          <dd className="font-corp font-bold text-varsity-navy">{money(voucher.priceCents)}</dd>
        </div>
        <div className="flex flex-wrap justify-between gap-x-3">
          <dt className="text-ink-soft">{t(voucher.feeMode === 'ADD' ? 'fee' : 'feeInc')}</dt>
          <dd className="font-corp font-bold text-varsity-navy">{fee}</dd>
        </div>
        <div className="flex flex-wrap justify-between gap-x-3">
          <dt className="text-ink-soft">{t('validUntil')}</dt>
          <dd className="font-bold text-varsity-navy" data-testid="voucher-valid-until">{validUntil}</dd>
        </div>
      </dl>
      <p className="text-ink-soft">{t('howToUse')}</p>
      {/* Sin frase de devolución en la ficha (decisión 105, Sprint 5.15): la dicen la ventana de las condiciones, que se acepta al pagar, y el recibo. */}
      {voucher.noProduct ? <NoProductNotice /> : null}
      </div>
    </section>
  );
}

/** Aviso de la aportación «sin producto» (decisiones 49 y 64): claro y **antes de pagar**, en la ficha y en el pago. */
export function NoProductNotice({ compact = false }: { compact?: boolean }) {
  const t = useTranslations('portal.voucher.noProduct');
  return (
    <div role="note" className={`space-y-1 rounded-xl border-2 border-amber-500 bg-amber-50 text-amber-950 ${compact ? 'p-2.5 text-sm' : 'p-3'}`} data-testid="no-product-notice">
      <p className="font-extrabold">
        <span aria-hidden="true">{'💛 '}</span>
        {t('title')}
      </p>
      {compact ? null : <p>{t('body')}</p>}
      <ul className="ms-5 list-disc">
        <li>{t('noVoucher')}</li>
        <li>{t('noCertificate')}</li>
        <li>{t('noRefund')}</li>
      </ul>
    </div>
  );
}
