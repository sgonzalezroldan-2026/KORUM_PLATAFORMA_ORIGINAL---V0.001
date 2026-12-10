'use client';

import { useLocale, useTranslations } from 'next-intl';
import { useId, useState, useTransition, type FormEvent } from 'react';
import { payKorumAction, type KorumPaymentActionResult } from '@/app/[locale]/(dashboard)/panel/[orgSlug]/(gestion)/liquidaciones/debt-actions';
import { primaryButton } from '@/components/auth/auth-ui';
import { useHydrated } from '@/components/ui/use-hydrated';
import { formatCents, MoneyParseError, parseEurosToCents } from '@/core/finance/money';
import { Link } from '@/i18n/navigation';
import { isLocale, type Locale } from '@/i18n/routing';
import { localizedPath } from '@/lib/seo/marketing-routes';

export type KorumPaymentFormTarget =
  | { purpose: 'SERVICE'; serviceRequestId: number; reference: string; totalCents: number; vatCents: number }
  | { purpose: 'VOLUNTARY'; minCents: number; maxCents: number };

/**
 * Pagar a KORUM desde el panel algo que no es una deuda (Sprint 5.20c4): un servicio que KORUM pidió, entero y con su IVA (decisión 233), o una aportación
 * voluntaria de importe libre, sin IVA ni factura (decisión 232). Con tarjeta o Bizum en la página de PAYCOMET; la comisión de PAYCOMET la asume KORUM. El
 * importe de un servicio lo pone el servidor; el de la aportación lo vuelve a comprobar. Lo que de verdad registra el pago es el aviso de PAYCOMET.
 */
export function KorumPaymentForm({ orgSlug, target }: { orgSlug: string; target: KorumPaymentFormTarget }) {
  const t = useTranslations('panel.payouts.korum.pay');
  const current = useLocale();
  const locale: Locale = isLocale(current) ? current : 'es';
  const id = useId();
  const ready = useHydrated();
  const [amountText, setAmountText] = useState('');
  const [method, setMethod] = useState<'CARD' | 'BIZUM'>('CARD');
  const [showErrors, setShowErrors] = useState(false);
  const [result, setResult] = useState<KorumPaymentActionResult | null>(null);
  const [failed, setFailed] = useState(false);
  const [pending, startTransition] = useTransition();
  const money = (cents: number) => formatCents(cents, locale);
  const prefix = target.purpose === 'SERVICE' ? `korum-pay-service-${target.serviceRequestId}` : 'korum-pay-support';

  const amountCents = (() => {
    if (target.purpose === 'SERVICE') return target.totalCents;
    try {
      return parseEurosToCents(amountText.trim(), locale);
    } catch (error) {
      if (error instanceof MoneyParseError) return null;
      throw error;
    }
  })();
  const amountError =
    target.purpose === 'SERVICE' ? null : amountCents === null || amountCents < target.minCents ? 'BELOW_MINIMUM' : amountCents > target.maxCents ? 'ABOVE_MAXIMUM' : null;
  const amountInvalid = showErrors && amountError !== null;
  const limits = target.purpose === 'VOLUNTARY' ? { min: money(target.minCents), max: money(target.maxCents) } : { min: '', max: '' };

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (amountError || amountCents === null) {
      setShowErrors(true);
      document.getElementById(`${id}-amount`)?.focus();
      return;
    }
    const payload = target.purpose === 'SERVICE' ? { purpose: 'SERVICE' as const, serviceRequestId: target.serviceRequestId, method } : { purpose: 'VOLUNTARY' as const, amountCents, method };
    startTransition(async () => {
      setFailed(false);
      setResult(null);
      try {
        const response = await payKorumAction(orgSlug, locale, payload);
        if (response.status === 'REDIRECT') {
          window.location.assign(response.url);
          return;
        }
        setResult(response);
      } catch {
        setFailed(true);
      }
    });
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-3" aria-label={target.purpose === 'SERVICE' ? t('serviceLabel', { reference: target.reference }) : t('supportLabel')} data-testid={prefix}>
      {target.purpose === 'VOLUNTARY' ? (
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-amount`} className="font-bold text-varsity-navy">
            {t('amount')}
          </label>
          <input
            id={`${id}-amount`}
            type="text"
            inputMode="decimal"
            autoComplete="off"
            className="min-h-12 w-full max-w-xs rounded-xl border-2 border-varsity-navy bg-white px-4 text-base tabular-nums aria-invalid:border-red-700"
            value={amountText}
            aria-invalid={amountInvalid ? true : undefined}
            aria-describedby={`${id}-amount-hint${amountInvalid ? ` ${id}-amount-error` : ''}`}
            onChange={(event) => setAmountText(event.target.value)}
            data-testid="korum-pay-support-amount"
          />
          <p id={`${id}-amount-hint`} className="text-sm text-ink-soft">
            {t('amountHint', limits)}
          </p>
          {amountInvalid ? (
            <p id={`${id}-amount-error`} role="alert" className="text-sm font-semibold text-red-800">
              {t(`amountErrors.${amountError === 'ABOVE_MAXIMUM' ? 'ABOVE_MAXIMUM' : 'BELOW_MINIMUM'}`, limits)}
            </p>
          ) : null}
        </div>
      ) : null}
      <fieldset className="flex flex-col gap-1">
        <legend className="font-bold text-varsity-navy">{t('method')}</legend>
        {(['CARD', 'BIZUM'] as const).map((value) => (
          <label key={value} className="flex min-h-11 items-center gap-3 py-1">
            <input type="radio" name={`${id}-method`} className="size-5 shrink-0" checked={method === value} onChange={() => setMethod(value)} data-testid={`${prefix}-method-${value}`} />
            <span>{t(`methods.${value}`)}</span>
          </label>
        ))}
      </fieldset>
      <div className="flex flex-col gap-1 rounded-xl border border-varsity-navy/20 bg-slate-50 p-3 text-sm text-ink">
        <p>{target.purpose === 'SERVICE' ? t('serviceVat', { vat: money(target.vatCents) }) : t('supportNoVat')}</p>
        <p>{t('feeOnKorum')}</p>
      </div>
      <button type="submit" className={`${primaryButton} sm:w-fit`} disabled={pending || !ready} data-testid={`${prefix}-submit`}>
        {pending
          ? t('sending')
          : target.purpose === 'SERVICE'
            ? t('submitService', { amount: money(target.totalCents), method: t(`methodsShort.${method}`) })
            : t('submitSupport', { amount: amountCents !== null && amountError === null ? money(amountCents) : '', method: t(`methodsShort.${method}`) })}
      </button>
      {failed ? (
        <p role="alert" className="text-sm font-semibold text-red-900">
          {t('errors.FAILED')}
        </p>
      ) : result?.status === 'REJECTED' ? (
        <p role="alert" className="text-sm font-semibold text-red-900" data-testid={`${prefix}-error`}>
          {t(`errors.${result.reason}`)}
          {result.reason === 'FORBIDDEN' ? (
            <>
              {' '}
              <Link href={{ pathname: '/acceso/doble-factor', query: { next: localizedPath(locale, `/panel/${orgSlug}/liquidaciones`) } }} className="inline-flex min-h-11 items-center underline">
                {t('reauthLink')}
              </Link>
            </>
          ) : null}
        </p>
      ) : null}
    </form>
  );
}
