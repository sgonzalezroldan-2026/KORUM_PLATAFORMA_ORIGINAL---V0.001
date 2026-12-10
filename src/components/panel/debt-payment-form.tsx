'use client';

import { useLocale, useTranslations } from 'next-intl';
import { useId, useState, useTransition, type FormEvent } from 'react';
import { payDebtAction, type DebtPaymentActionResult } from '@/app/[locale]/(dashboard)/panel/[orgSlug]/(gestion)/liquidaciones/debt-actions';
import { primaryButton } from '@/components/auth/auth-ui';
import { useHydrated } from '@/components/ui/use-hydrated';
import { debtPaymentAmountError, debtPaymentMinimum, remainingAfterPayment } from '@/core/finance/entity-debt-payment-rules';
import { formatCents, MoneyParseError, parseEurosToCents } from '@/core/finance/money';
import type { EntityDebtOrigin } from '@/generated/prisma/enums';
import { Link } from '@/i18n/navigation';
import { isLocale, type Locale } from '@/i18n/routing';
import { localizedPath } from '@/lib/seo/marketing-routes';

/** Un importe como se escribe a mano en el campo (`2500` → `25,00` o `25.00`), sin el símbolo del euro, que va en la etiqueta, y sin coma flotante. */
function centsToInput(cents: number, locale: Locale): string {
  return `${Math.floor(cents / 100)}${locale === 'en' ? '.' : ','}${String(cents % 100).padStart(2, '0')}`;
}

export interface PayableDebtOption {
  id: number;
  reference: string;
  title: string;
  outstandingCents: number;
  origin: EntityDebtOrigin;
  /** ¿Lleva factura con su IVA? El cargo por las devoluciones y la comisión que correspondía de una deuda por incumplimiento (Sprint 5.20c3). */
  invoiced: boolean;
  invoiceNumber: string | null;
}

/**
 * Pagar lo que la entidad debe a KORUM desde el panel (Sprint 5.20c2, decisiones 188 y 201): una deuda o todas, entera o una parte (mínimo 5 €, salvo que quede
 * menos), con tarjeta o Bizum en la página de PAYCOMET. Antes de pagar dice qué se paga, si lleva IVA (un cargo, o la comisión que correspondía de una deuda por
 * incumplimiento, ya lo lleva en su factura; lo reclamado tras un contracargo y una penalización no lo llevan), si con ese pago queda saldada y que la comisión de PAYCOMET la asume KORUM. Lo que de verdad baja la deuda es el aviso de PAYCOMET:
 * aquí solo se empieza el pago. El servidor vuelve a comprobar el importe con lo que se debe en ese momento.
 */
export function DebtPaymentForm({ orgSlug, debts, payoutPending }: { orgSlug: string; debts: readonly PayableDebtOption[]; payoutPending: boolean }) {
  const t = useTranslations('panel.payouts.debts.pay');
  const current = useLocale();
  const locale: Locale = isLocale(current) ? current : 'es';
  const id = useId();
  const ready = useHydrated();
  const [target, setTarget] = useState<number | 'ALL'>('ALL');
  const totalCents = debts.reduce((sum, debt) => sum + debt.outstandingCents, 0);
  const chosen = target === 'ALL' ? debts : debts.filter((debt) => debt.id === target);
  const outstandingCents = chosen.reduce((sum, debt) => sum + debt.outstandingCents, 0);
  const [amountText, setAmountText] = useState(() => centsToInput(totalCents, locale));
  const [method, setMethod] = useState<'CARD' | 'BIZUM'>('CARD');
  const [showErrors, setShowErrors] = useState(false);
  const [result, setResult] = useState<DebtPaymentActionResult | null>(null);
  const [failed, setFailed] = useState(false);
  const [pending, startTransition] = useTransition();

  const amountCents = (() => {
    try {
      return parseEurosToCents(amountText.trim(), locale);
    } catch (error) {
      if (error instanceof MoneyParseError) return null;
      throw error;
    }
  })();
  const amountError = amountCents === null ? 'BELOW_MINIMUM' : debtPaymentAmountError(amountCents, outstandingCents);
  const remaining = amountCents === null || amountError ? null : remainingAfterPayment(outstandingCents, amountCents);
  const money = (cents: number) => formatCents(cents, locale);

  function choose(next: number | 'ALL') {
    setTarget(next);
    const cents = next === 'ALL' ? totalCents : (debts.find((debt) => debt.id === next)?.outstandingCents ?? 0);
    // Al cambiar de deuda se propone pagarla entera: es lo habitual y evita un importe que ya no cabe.
    setAmountText(centsToInput(cents, locale));
    setShowErrors(false);
    setResult(null);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (amountError || amountCents === null) {
      setShowErrors(true);
      document.getElementById(`${id}-amount`)?.focus();
      return;
    }
    startTransition(async () => {
      setFailed(false);
      setResult(null);
      try {
        // En «todas», las que enseña este formulario: son las únicas que bajará el pago (N81, decisión 235).
        const response = await payDebtAction(orgSlug, locale, target === 'ALL' ? { debtId: null, amountCents, method, shownDebtIds: debts.map((debt) => debt.id) } : { debtId: target, amountCents, method });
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

  const vatLines = [
    ...new Set(
      chosen.map((debt) =>
        debt.invoiceNumber
          ? `${debt.origin === 'CHARGEBACK_CLAIM' ? 'claimInvoice' : 'invoice'}:${debt.invoiceNumber}`
          : !debt.invoiced
            ? debt.origin === 'CHARGEBACK_CLAIM'
              ? 'claim'
              : 'penalty'
            : debt.origin === 'BREACH'
              ? 'pendingBreachInvoice'
              : debt.origin === 'CHARGEBACK_CLAIM'
                ? 'pendingClaimInvoice'
                : 'pendingInvoice'
      )
    )
  ];
  const amountInvalid = showErrors && amountError !== null;
  return (
    <form onSubmit={submit} className="korum-trust-vault flex flex-col gap-4 rounded-2xl border-2 border-varsity-navy bg-white p-4" aria-labelledby={`${id}-title`} data-testid="debt-payment-form">
      <h3 id={`${id}-title`} className="font-corp text-lg font-extrabold text-varsity-navy">
        {t('title')}
      </h3>
      {debts.length > 1 ? (
        <fieldset className="flex flex-col gap-1">
          <legend className="font-bold text-varsity-navy">{t('what')}</legend>
          {[{ value: 'ALL' as const, label: t('all', { amount: money(totalCents) }) }, ...debts.map((debt) => ({ value: debt.id, label: t('one', { reference: debt.reference, title: debt.title, amount: money(debt.outstandingCents) }) }))].map((option) => (
            <label key={String(option.value)} className="flex min-h-11 items-center gap-3 py-1">
              <input type="radio" name={`${id}-target`} className="size-5 shrink-0" checked={target === option.value} onChange={() => choose(option.value)} data-testid={`debt-pay-target-${String(option.value)}`} />
              <span className="wrap-break-word font-corp tabular-nums">{option.label}</span>
            </label>
          ))}
        </fieldset>
      ) : (
        <p className="wrap-break-word font-corp tabular-nums text-ink">{t('single', { reference: debts[0]?.reference ?? '', title: debts[0]?.title ?? '', amount: money(totalCents) })}</p>
      )}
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
          data-testid="debt-pay-amount"
        />
        <p id={`${id}-amount-hint`} className="text-sm text-ink-soft">
          {t('amountHint', { min: money(debtPaymentMinimum(outstandingCents)), max: money(outstandingCents) })}
        </p>
        {amountInvalid ? (
          <p id={`${id}-amount-error`} role="alert" className="text-sm font-semibold text-red-800">
            {t(`amountErrors.${amountError === 'ABOVE_OUTSTANDING' ? 'ABOVE_OUTSTANDING' : 'BELOW_MINIMUM'}`, { min: money(debtPaymentMinimum(outstandingCents)), max: money(outstandingCents) })}
          </p>
        ) : null}
      </div>
      <fieldset className="flex flex-col gap-1">
        <legend className="font-bold text-varsity-navy">{t('method')}</legend>
        {(['CARD', 'BIZUM'] as const).map((value) => (
          <label key={value} className="flex min-h-11 items-center gap-3 py-1">
            <input type="radio" name={`${id}-method`} className="size-5 shrink-0" checked={method === value} onChange={() => setMethod(value)} data-testid={`debt-pay-method-${value}`} />
            <span>{t(`methods.${value}`)}</span>
          </label>
        ))}
      </fieldset>
      <div className="flex flex-col gap-2 rounded-xl border border-varsity-navy/20 bg-slate-50 p-3 text-sm text-ink" data-testid="debt-pay-summary">
        <p className="font-bold text-varsity-navy">{t('before')}</p>
        {/* Solo la línea que cambia con el importe es región viva (N70): un lector de pantalla no relee la caja entera con cada tecla. */}
        <div aria-live="polite" aria-atomic="true">
          {remaining !== null && amountCents !== null ? (
            <p className="font-corp tabular-nums" data-testid="debt-pay-settles">
              {remaining === 0
                ? t(target === 'ALL' ? 'settlesAll' : 'settlesOne', { amount: money(amountCents), reference: chosen[0]?.reference ?? '' })
                : t(target === 'ALL' ? 'remainsAll' : 'remainsOne', { amount: money(amountCents), remaining: money(remaining), reference: chosen[0]?.reference ?? '' })}
            </p>
          ) : null}
        </div>
        {target === 'ALL' && debts.length > 1 ? <p>{t('oldestFirst')}</p> : null}
        {target === 'ALL' ? <p data-testid="debt-pay-shown-only">{t('shownOnly')}</p> : null}
        {vatLines.map((line) => (
          <p key={line} data-testid="debt-pay-vat">
            {line.startsWith('invoice:')
              ? t('vatInvoice', { number: line.slice('invoice:'.length) })
              : line.startsWith('claimInvoice:')
                ? t('vatClaimInvoice', { number: line.slice('claimInvoice:'.length) })
                : t(
                    line === 'claim'
                      ? 'vatClaim'
                      : line === 'penalty'
                        ? 'vatPenalty'
                        : line === 'pendingBreachInvoice'
                          ? 'vatPendingBreachInvoice'
                          : line === 'pendingClaimInvoice'
                            ? 'vatPendingClaimInvoice'
                            : 'vatPendingInvoice'
                  )}
          </p>
        ))}
        <p>{t('feeOnKorum')}</p>
        {payoutPending ? (
          <p className="font-semibold text-amber-950" data-testid="debt-pay-payout-pending">
            {t('payoutPending')}
          </p>
        ) : null}
      </div>
      <button type="submit" className={`${primaryButton} sm:w-fit`} disabled={pending || !ready} data-testid="debt-pay-submit">
        {pending ? t('sending') : t('submit', { amount: amountCents !== null && amountError === null ? money(amountCents) : money(outstandingCents), method: t(`methodsShort.${method}`) })}
      </button>
      {failed ? (
        <p role="alert" className="text-sm font-semibold text-red-900">
          {t('errors.FAILED')}
        </p>
      ) : result?.status === 'REJECTED' ? (
        <p role="alert" className="text-sm font-semibold text-red-900" data-testid="debt-pay-error">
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
