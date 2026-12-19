'use client';

import clsx from 'clsx';
import { useLocale, useTranslations } from 'next-intl';
import { useEffect, useId, useMemo, useRef, useState, useTransition, type FormEvent } from 'react';
import type { startPledgeAction } from '@/app/[locale]/(account)/mi-hucha/actions';
import { CHECKOUT_INPUT_CLASS, FieldError } from '@/components/checkout/checkout-fields';
import { parseTypedCents } from '@/components/checkout/checkout-draft';
import { FiscalFields, type FiscalDraft, type FiscalError } from '@/components/checkout/fiscal-fields';
import { PaymentTermsField } from '@/components/legal/payment-terms-field';
import { legalPathOf } from '@/core/legal/legal-catalog';
import type { PaymentTermsOffer } from '@/core/legal/payment-terms';
import { useMoney } from '@/components/portal/use-money';
import {
  chargeDayOf,
  PLEDGE_AMOUNT_PRESETS,
  PLEDGE_DEFAULT_CENTS,
  PLEDGE_DEFAULT_MONTHS,
  PLEDGE_MAX_CENTS,
  PLEDGE_MIN_CENTS,
  PLEDGE_MONTH_OPTIONS,
  pledgeCommitmentCents,
  pledgeFeeCents
} from '@/core/pledges/pledge-limits';
import type { MoneyLocale } from '@/core/finance/money';
import type { PledgeOffer } from '@/repositories/hucha.repository';
import { useFocusPainted } from '@/lib/use-focus-painted';
import { DebouncedStatus } from '@/components/ui/debounced-status';
import { Icon } from '@/components/ui/icon';

/**
 * Alta de la aportación mensual (Mi Hucha `PLEDGE`, ancla `id="fview-mihucha"` del prototipo, recarga mensual programada). Importe, duración,
 * campaña preferida y, si la entidad emite certificado, los datos fiscales. El resumen dice antes de pagar cuánto se cobra cada mes, qué día y
 * cuánto como mucho en total. El primer mes se paga en la página segura de Paycomet, que guarda la tarjeta: KORUM nunca la ve. Desde el Sprint 5.15, junto al
 * botón, la casilla obligatoria de las condiciones de la aportación mensual, con su resumen (decisión 38).
 */

type FormError = { kind: 'amount' | 'campaign' | 'noCampaign' | 'alreadyActive' | 'rateLimited' | 'unavailable' | 'disabled' | 'login' | 'form' | 'terms' | 'termsChanged' } | { kind: 'fiscal'; detail: FiscalError };

const inputClass = CHECKOUT_INPUT_CLASS;

export interface PledgeFormProps {
  offer: PledgeOffer;
  provinces: Array<{ code: string; name: string }>;
  start: typeof startPledgeAction;
  /** Las condiciones de la aportación mensual vigentes, o `null` si no hay ninguna publicada (entonces no se puede activar). */
  terms: PaymentTermsOffer | null;
  company: { legalName: string | null; privacyEmail: string | null };
}

export function PledgeForm({ offer, provinces, start, terms: initialTerms, company }: PledgeFormProps) {
  const focusPainted = useFocusPainted();
  const t = useTranslations('hucha.form');
  const tTerms = useTranslations('portal.terms');
  const [terms, setTerms] = useState(initialTerms);
  const [termsAccepted, setTermsAccepted] = useState(false);
  const termsRef = useRef<HTMLInputElement>(null);
  const locale = useLocale() as MoneyLocale;
  const money = useMoney();
  const [presetCents, setPresetCents] = useState<number | null>(PLEDGE_DEFAULT_CENTS);
  const [customAmount, setCustomAmount] = useState('');
  const [months, setMonths] = useState<number>(PLEDGE_DEFAULT_MONTHS);
  const [campaign, setCampaign] = useState('');
  const [fiscal, setFiscal] = useState<FiscalDraft>({ wantsCertificate: false, fullName: '', provinceCode: '' });
  const [taxId, setTaxId] = useState('');
  const [error, setError] = useState<FormError | null>(null);
  const [pending, startTransition] = useTransition();
  const errorRef = useRef<HTMLParagraphElement>(null);
  // Cada error general pide el foco subiendo este contador: se atiende al pintarse el aviso (ver `showError`).
  const [errorFocusRequests, setErrorFocusRequests] = useState(0);
  const ids = { amount: useId(), amountHint: useId(), amountError: useId(), months: useId(), campaign: useId(), campaignHint: useId(), summary: useId() };
  const amountRef = useRef<HTMLInputElement>(null);
  const formRef = useRef<HTMLFormElement>(null);

  const amountCents = presetCents ?? parseTypedCents(customAmount, locale);
  const amountValid = amountCents !== null && Number.isSafeInteger(amountCents) && amountCents >= PLEDGE_MIN_CENTS && amountCents <= PLEDGE_MAX_CENTS;
  const feeCents = amountValid ? pledgeFeeCents(amountCents, offer.feeRules) : 0;
  const chargeDay = useMemo(() => chargeDayOf(new Date()), []);

  function showError(next: FormError) {
    setError(next);
    // El error general se anuncia y recibe el foco; los de campo ya van junto a su campo (`role="alert"`).
    setErrorFocusRequests((count) => count + 1);
  }

  // El foco se da cuando React ya ha pintado el aviso. Con `requestAnimationFrame` al llegar la respuesta del servidor, en la compilación de
  // producción el cuadro se dispara antes de pintarlo y el foco se pierde.
  useEffect(() => {
    if (errorFocusRequests > 0) errorRef.current?.focus();
  }, [errorFocusRequests]);

  /** El foco va al campo con el error (fiscal o campaña), que ya lo describe. */
  function showFieldError(next: Parameters<typeof setError>[0]) {
    setError(next);
    focusPainted(() => formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]'));
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!amountValid || amountCents === null) {
      setError({ kind: 'amount' });
      // El foco va al campo con el error, que ya lo describe (QA de experiencia del 3.8).
      focusPainted(() => amountRef.current);
      return;
    }
    if (offer.certificate && fiscal.wantsCertificate) {
      if (taxId.trim().length < 5) return showFieldError({ kind: 'fiscal', detail: 'taxId' });
      if (fiscal.fullName.trim().length < 3 || fiscal.provinceCode === '') return showFieldError({ kind: 'fiscal', detail: 'fields' });
    }
    if (!terms) return showError({ kind: 'unavailable' });
    if (!termsAccepted) {
      setError({ kind: 'terms' });
      focusPainted(() => termsRef.current);
      return;
    }
    setError(null);
    startTransition(async () => {
      const result = await start({
        orgSlug: offer.slug,
        initiativeId: campaign === '' ? null : Number(campaign),
        amountCents,
        months,
        fiscal: offer.certificate && fiscal.wantsCertificate ? { taxId: taxId.trim(), fullName: fiscal.fullName.trim(), provinceCode: fiscal.provinceCode } : null,
        locale,
        terms: { accepted: true, version: terms.version, locale: terms.locale }
      });
      switch (result.status) {
        case 'REDIRECT':
          window.location.assign(result.url);
          return;
        case 'INVALID':
          if (result.field === 'taxId') return showFieldError({ kind: 'fiscal', detail: 'taxId' });
          if (result.field === 'fiscal') return showFieldError({ kind: 'fiscal', detail: 'fields' });
          if (result.field === 'amount') return setError({ kind: 'amount' });
          if (result.field === 'campaign') return showFieldError({ kind: 'campaign' });
          if (result.field === 'terms') {
            setError({ kind: 'terms' });
            return focusPainted(() => termsRef.current);
          }
          return showError({ kind: 'form' });
        case 'TERMS_CHANGED':
          // Otra versión publicada mientras se rellenaba: se enseña la nueva y se vuelve a marcar la casilla.
          setTerms(result.terms);
          setTermsAccepted(false);
          setError({ kind: 'termsChanged' });
          return focusPainted(() => termsRef.current);
        case 'NO_CAMPAIGN':
          return showError({ kind: 'noCampaign' });
        case 'ALREADY_ACTIVE':
          return showError({ kind: 'alreadyActive' });
        case 'RATE_LIMITED':
          return showError({ kind: 'rateLimited' });
        case 'DISABLED':
          return showError({ kind: 'disabled' });
        case 'LOGIN_REQUIRED':
          return showError({ kind: 'login' });
        case 'NOT_FOUND':
        case 'UNAVAILABLE':
          return showError({ kind: 'unavailable' });
      }
    });
  }

  const general = error && error.kind !== 'amount' && error.kind !== 'fiscal' && error.kind !== 'campaign' && error.kind !== 'terms' && error.kind !== 'termsChanged' ? t(`errors.${error.kind}`) : null;

  return (
    <form ref={formRef} onSubmit={submit} noValidate className="flex flex-col gap-5">
      <fieldset className="space-y-2">
        <legend className="mb-1 font-extrabold text-varsity-navy">{t('amountLegend')}</legend>
        <div className="grid grid-cols-3 gap-2">
          {PLEDGE_AMOUNT_PRESETS.map((cents) => {
            const checked = presetCents === cents;
            return (
              <label
                key={cents}
                className={clsx(
                  'flex min-h-12 cursor-pointer items-center justify-center rounded-[var(--radius-control)] border-2 px-2 py-1 text-center font-corp font-extrabold tabular-nums has-focus-visible:outline-3 has-focus-visible:outline-offset-2 has-focus-visible:outline-varsity-gold-deep',
                  checked ? 'border-varsity-navy bg-varsity-navy text-white forced-colors:border-4 forced-colors:border-[Highlight]' : 'border-[1.5px] border-varsity-navy bg-white text-varsity-navy hover:bg-varsity-sand'
                )}
              >
                <input type="radio" name="pledge-amount" className="sr-only" checked={checked} onChange={() => {
                    setPresetCents(cents);
                    setCustomAmount('');
                  }} />
                <span>{t('perMonth', { amount: money(cents) })}</span>
              </label>
            );
          })}
        </div>
        <div className="space-y-1">
          <label htmlFor={ids.amount} className="block text-sm font-bold text-varsity-navy">
            {t('otherLabel')}
          </label>
          <input
            ref={amountRef}
            id={ids.amount}
            inputMode="decimal"
            autoComplete="off"
            value={customAmount}
            onChange={(event) => {
              setCustomAmount(event.target.value);
              setPresetCents(event.target.value === '' ? PLEDGE_DEFAULT_CENTS : null);
            }}
            aria-invalid={error?.kind === 'amount' || undefined}
            aria-describedby={error?.kind === 'amount' ? `${ids.amountHint} ${ids.amountError}` : ids.amountHint}
            className={inputClass}
          />
          <p id={ids.amountHint} className="text-sm text-ink-soft">
            {t('otherHint', { min: money(PLEDGE_MIN_CENTS), max: money(PLEDGE_MAX_CENTS) })}
          </p>
          <FieldError id={ids.amountError} message={error?.kind === 'amount' ? t('errors.amount', { min: money(PLEDGE_MIN_CENTS), max: money(PLEDGE_MAX_CENTS) }) : null} />
        </div>
      </fieldset>

      <div className="mobile-stack grid gap-4 md:grid-cols-2">
        <div className="space-y-1">
          <label htmlFor={ids.months} className="block font-extrabold text-varsity-navy">
            {t('monthsLabel')}
          </label>
          <select id={ids.months} value={months} onChange={(event) => setMonths(Number(event.target.value))} className={inputClass}>
            {PLEDGE_MONTH_OPTIONS.map((option) => (
              <option key={option} value={option}>
                {t(`months.${option}`)}
              </option>
            ))}
          </select>
        </div>
        <div className="space-y-1">
          <label htmlFor={ids.campaign} className="block font-extrabold text-varsity-navy">
            {t('campaignLabel')}
          </label>
          <select
            id={ids.campaign}
            value={campaign}
            onChange={(event) => setCampaign(event.target.value)}
            aria-describedby={ids.campaignHint}
            aria-invalid={error?.kind === 'campaign' || undefined}
            className={inputClass}
          >
            <option value="">{t('campaignSoonest')}</option>
            {offer.campaigns.map((item) => (
              <option key={item.id} value={item.id}>
                {item.title}
              </option>
            ))}
          </select>
          <p id={ids.campaignHint} className="text-sm text-ink-soft">
            {error?.kind === 'campaign' ? t('errors.campaign') : t('campaignHint')}
          </p>
        </div>
      </div>

      <FiscalFields offer={{ certificate: offer.certificate, provinces, legalName: offer.legalName }} draft={fiscal} update={(patch) => setFiscal((previous) => ({ ...previous, ...patch }))} taxId={taxId} onTaxIdChange={setTaxId} error={error?.kind === 'fiscal' ? error.detail : null} askAgain={false} />

      <DebouncedStatus>
      <div id={ids.summary} className="korum-trust-vault space-y-1 p-4" data-testid="pledge-summary">
        {amountValid && amountCents !== null ? (
          <>
            <p className="font-corp font-extrabold text-varsity-navy tabular-nums">{t('summary.monthly', { amount: money(amountCents), fee: money(feeCents), total: money(amountCents + feeCents) })}</p>
            <p className="text-sm text-ink-soft">{t('summary.schedule', { day: chargeDay, months })}</p>
            <p className="text-sm text-ink-soft tabular-nums">{t('summary.commitment', { total: money(pledgeCommitmentCents(amountCents, feeCents, months)) })}</p>
          </>
        ) : (
          <p className="text-sm text-ink-soft">{t('summary.pickAmount')}</p>
        )}
      </div>
      </DebouncedStatus>

      <p className="flex items-start gap-2 text-sm text-ink-soft">
        <Icon name="lock" size={16} className="mt-0.5" />
        {t('cardNotice')}
      </p>

      <PaymentTermsField
        ref={termsRef}
        facts={{
          kind: 'PLEDGE',
          entityName: offer.name,
          holder: offer.legalName,
          seller: null,
          validUntilIso: null,
          company,
          documentPath: legalPathOf('condiciones-aportacion-mensual'),
          version: terms?.version ?? null
        }}
        checked={termsAccepted}
        onChange={(checked) => {
          setTermsAccepted(checked);
          setError(null);
        }}
        error={error?.kind === 'terms' ? tTerms('required') : error?.kind === 'termsChanged' ? tTerms('changed') : null}
      />

      {general ? (
        <p ref={errorRef} tabIndex={-1} role="alert" className="rounded-[var(--radius-control)] bg-red-50 p-3 font-bold text-red-900">
          {general}
        </p>
      ) : null}

      <button type="submit" className="tactile-btn self-start" disabled={pending} aria-busy={pending || undefined}>
        <Icon name="creditCard" />
        {pending ? t('submitting') : t('submit')}
      </button>
    </form>
  );
}
