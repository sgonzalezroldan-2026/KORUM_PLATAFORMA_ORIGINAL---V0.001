'use client';

import { useLocale, useTranslations } from 'next-intl';
import { useId, useMemo, useRef, useState, useTransition } from 'react';
import { startSponsorRenewalAction } from '@/app/[locale]/(public)/[orgSlug]/comercios/renovar/actions';
import type { ConditionsFacts } from '@/components/legal/conditions-dialog';
import { PaymentTermsField } from '@/components/legal/payment-terms-field';
import { useHydrated } from '@/components/ui/use-hydrated';
import { formatCents } from '@/core/finance/money';
import { legalPathOf } from '@/core/legal/legal-catalog';
import type { PaymentTermsOffer } from '@/core/legal/payment-terms';
import { PAYMENT_TERMS_DOCUMENT } from '@/core/legal/payment-terms-document';
import type { RenewalInvalidField, RenewalLevelOption } from '@/core/sponsors/sponsor-renewal-rules';
import { useFocusPainted } from '@/lib/use-focus-painted';
import { SponsorTierPicker } from './sponsor-form-fields';
import { RenewalBreakdown, RenewalDetailsFields, type RenewalDraft } from './sponsor-renewal-details';

/**
 * Pago de la renovación (Sprint 4.2d): a quién renovar lo decide el servidor con el enlace firmado. Va a la página de pago de Paycomet; si algo falla, el error se
 * anuncia aquí y el foco va a él.
 *
 * Desde el Sprint 5.16b (`L-088`), cada renovación lleva la casilla obligatoria de las condiciones para comercios con su ventana de resumen, como el primer pago. Desde
 * el 5.16c, el comercio elige el nivel (marcado el de su categoría actual, decisión 121) y ve y corrige sus datos de facturación (`L-079`); el servidor comprueba los
 * dos y recalcula el importe. Una renovación siempre es de publicidad.
 */
export function SponsorRenewalForm({
  orgSlug,
  token,
  options,
  proposedTierCents,
  initialDetails,
  taxIdMasked,
  initialTerms,
  entity,
  fund = false
}: {
  orgSlug: string;
  token: string;
  options: RenewalLevelOption[];
  proposedTierCents: number;
  initialDetails: Omit<RenewalDraft, 'taxId'>;
  taxIdMasked: string;
  initialTerms: PaymentTermsOffer | null;
  entity: { name: string; holder: string; company: ConditionsFacts['company'] };
  /** En un colegio con ánimo de lucro la renovación va a su Fondo de actividades (Sprint 5.22b): el resumen de las condiciones lo dice así. */
  fund?: boolean;
}) {
  const focusPainted = useFocusPainted();
  const t = useTranslations('portal.sponsorRenewal');
  const tTerms = useTranslations('portal.terms');
  const tSponsor = useTranslations('portal.checkout.sponsor');
  const locale = useLocale();
  const ready = useHydrated();
  const legend = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);
  const termsRef = useRef<HTMLInputElement>(null);
  const [tierCents, setTierCents] = useState(proposedTierCents);
  const [draft, setDraft] = useState<RenewalDraft>({ ...initialDetails, taxId: '' });
  const [invalidField, setInvalidField] = useState<RenewalInvalidField | null>(null);
  const [method, setMethod] = useState<'CARD' | 'BIZUM'>('CARD');
  const [terms, setTerms] = useState(initialTerms);
  const [accepted, setAccepted] = useState(false);
  const [termsError, setTermsError] = useState<'required' | 'changed' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const option = useMemo(() => options.find((entry) => entry.amountCents === tierCents) ?? options[0], [options, tierCents]);
  const proposedLevel = options.find((entry) => entry.amountCents === proposedTierCents)?.level ?? option?.level ?? 'PLATA';

  const focusField = (field: RenewalInvalidField) => {
    setInvalidField(field);
    focusPainted(() => formRef.current?.querySelector<HTMLInputElement>(field === 'form' || field === 'links' ? '[aria-invalid="true"]' : `[name="${field}"]`) ?? errorRef.current);
  };

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    setInvalidField(null);
    if (!terms || !option) {
      setError(t('errors.UNAVAILABLE'));
      focusPainted(() => errorRef.current);
      return;
    }
    if (!accepted) {
      setTermsError('required');
      focusPainted(() => termsRef.current);
      return;
    }
    startTransition(async () => {
      try {
        const result = await startSponsorRenewalAction({ orgSlug, token, method, locale, tierCents: option.amountCents, details: draft, terms: { accepted: true, version: terms.version, locale: terms.locale } });
        if (result.status === 'REDIRECT') {
          window.location.assign(result.url);
          return;
        }
        if (result.status === 'TERMS_CHANGED') {
          setTerms(result.terms);
          setAccepted(false);
          setTermsError('changed');
          focusPainted(() => termsRef.current);
          return;
        }
        if (result.status === 'INVALID_FIELD') {
          setError(t('errors.INVALID_FIELD'));
          focusField(result.field);
          return;
        }
        setError(t(`errors.${result.status}`));
      } catch {
        setError(t('errors.UNAVAILABLE'));
      }
      focusPainted(() => errorRef.current);
    });
  };

  const facts: ConditionsFacts = {
    kind: 'SPONSOR',
    entityName: entity.name,
    holder: entity.holder,
    seller: null,
    validUntilIso: null,
    company: entity.company,
    sponsor: { mode: 'ADVERTISING', certificate: false, fund },
    documentPath: legalPathOf(terms?.document ?? PAYMENT_TERMS_DOCUMENT.SPONSOR),
    version: terms?.version ?? null
  };

  return (
    <form ref={formRef} onSubmit={submit} className="flex flex-col gap-4" data-testid="sponsor-renewal-form" noValidate>
      <SponsorTierPicker tiersCents={options.map((entry) => entry.amountCents)} donation={false} selected={tierCents} onSelect={setTierCents} legend={t('levelLegend')} whole={t('levelCurrent', { level: t(`levels.${proposedLevel}`) })} />
      {option ? <RenewalBreakdown option={option} organizationName={entity.name} /> : null}
      <RenewalDetailsFields draft={draft} taxIdMasked={taxIdMasked} update={(patch) => setDraft((current) => ({ ...current, ...patch }))} invalidField={invalidField} />
      <fieldset className="flex flex-col gap-2" aria-labelledby={legend}>
        <legend id={legend} className="font-bold text-varsity-navy">
          {t('method')}
        </legend>
        {(['CARD', 'BIZUM'] as const).map((choice) => (
          <label key={choice} className="flex min-h-11 cursor-pointer items-center gap-2 rounded-xl border-2 border-stone-200 bg-white px-3 has-checked:border-varsity-navy">
            <input type="radio" name="method" value={choice} checked={method === choice} onChange={() => setMethod(choice)} className="size-5 accent-varsity-navy" />
            <span className="font-semibold">{t(`methods.${choice}`)}</span>
          </label>
        ))}
      </fieldset>
      <div className="space-y-1.5">
        <PaymentTermsField
          ref={termsRef}
          facts={facts}
          checked={accepted}
          onChange={(checked) => {
            setAccepted(checked);
            setTermsError(null);
          }}
          error={termsError ? tTerms(termsError) : null}
        />
        <p className="text-sm text-ink-soft">{tSponsor('termsLine')}</p>
      </div>
      <button type="submit" disabled={pending || !ready} className="tactile-btn w-full rounded-2xl! py-4! font-joy text-base disabled:opacity-60">
        {pending ? t('paying') : t('pay', { total: formatCents(option?.totalChargedCents ?? 0, locale === 'en' ? 'en' : locale === 'ca' ? 'ca' : 'es') })}
      </button>
      {error ? (
        <p ref={errorRef} tabIndex={-1} role="alert" className="rounded-lg border-2 border-red-700 bg-red-50 p-2 text-sm font-semibold text-red-900">
          {error}
        </p>
      ) : null}
    </form>
  );
}
