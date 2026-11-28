'use client';

import { useLocale, useTranslations } from 'next-intl';
import { useId, useRef, useState, useTransition } from 'react';
import { startSponsorRenewalAction } from '@/app/[locale]/(public)/[orgSlug]/comercios/renovar/actions';
import type { ConditionsFacts } from '@/components/legal/conditions-dialog';
import { PaymentTermsField } from '@/components/legal/payment-terms-field';
import { useHydrated } from '@/components/ui/use-hydrated';
import { legalPathOf } from '@/core/legal/legal-catalog';
import { PAYMENT_TERMS_DOCUMENT, type PaymentTermsOffer } from '@/core/legal/payment-terms';
import { useFocusPainted } from '@/lib/use-focus-painted';

/**
 * Pago de la renovación (Sprint 4.2d): el comercio solo elige tarjeta o Bizum. El importe, el fee y a quién renovar los decide el servidor con el enlace
 * firmado. Va a la página de pago de Paycomet; si algo falla, el error se anuncia aquí y el foco va a él.
 *
 * Desde el Sprint 5.16b (`L-088`), cada renovación lleva la casilla obligatoria de las condiciones para comercios con su ventana de resumen, como el primer
 * pago: sin marcarla no se paga, y si la versión cambió mientras tanto se enseña la nueva y se vuelve a marcar. Una renovación siempre es de publicidad.
 */
export function SponsorRenewalForm({
  orgSlug,
  token,
  totalLabel,
  initialTerms,
  entity
}: {
  orgSlug: string;
  token: string;
  totalLabel: string;
  initialTerms: PaymentTermsOffer | null;
  entity: { name: string; holder: string; company: ConditionsFacts['company'] };
}) {
  const focusPainted = useFocusPainted();
  const t = useTranslations('portal.sponsorRenewal');
  const tTerms = useTranslations('portal.terms');
  const tSponsor = useTranslations('portal.checkout.sponsor');
  const locale = useLocale();
  const ready = useHydrated();
  const legend = useId();
  const errorRef = useRef<HTMLParagraphElement>(null);
  const termsRef = useRef<HTMLInputElement>(null);
  const [method, setMethod] = useState<'CARD' | 'BIZUM'>('CARD');
  const [terms, setTerms] = useState(initialTerms);
  const [accepted, setAccepted] = useState(false);
  const [termsError, setTermsError] = useState<'required' | 'changed' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    if (!terms) {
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
        const result = await startSponsorRenewalAction({ orgSlug, token, method, locale, terms: { accepted: true, version: terms.version, locale: terms.locale } });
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
    sponsor: { mode: 'ADVERTISING', certificate: false },
    documentPath: legalPathOf(terms?.document ?? PAYMENT_TERMS_DOCUMENT.SPONSOR),
    version: terms?.version ?? null
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-3" data-testid="sponsor-renewal-form" noValidate>
      <fieldset className="flex flex-col gap-2" aria-labelledby={legend}>
        <legend id={legend} className="font-bold text-varsity-navy">
          {t('method')}
        </legend>
        {(['CARD', 'BIZUM'] as const).map((option) => (
          <label key={option} className="flex min-h-11 cursor-pointer items-center gap-2 rounded-xl border-2 border-stone-200 bg-white px-3 has-checked:border-varsity-navy">
            <input type="radio" name="method" value={option} checked={method === option} onChange={() => setMethod(option)} className="size-5 accent-varsity-navy" />
            <span className="font-semibold">{t(`methods.${option}`)}</span>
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
        {pending ? t('paying') : t('pay', { total: totalLabel })}
      </button>
      {error ? (
        <p ref={errorRef} tabIndex={-1} role="alert" className="rounded-lg border-2 border-red-700 bg-red-50 p-2 text-sm font-semibold text-red-900">
          {error}
        </p>
      ) : null}
    </form>
  );
}
