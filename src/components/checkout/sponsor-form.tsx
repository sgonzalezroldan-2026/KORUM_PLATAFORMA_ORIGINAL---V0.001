'use client';

import { useLocale, useTranslations } from 'next-intl';
import { useEffect, useId, useRef, useState, useTransition, type FormEvent } from 'react';
import type { ConditionsFacts } from '@/components/legal/conditions-dialog';
import { PaymentTermsField } from '@/components/legal/payment-terms-field';
import { CurrencyText } from '@/components/ui/currency-text';
import { useHydrated } from '@/components/ui/use-hydrated';
import { useMoney } from '@/components/portal/use-money';
import type { CheckoutMethod } from '@/core/checkout/checkout-limits';
import { legalPathOf } from '@/core/legal/legal-catalog';
import { PAYMENT_TERMS_DOCUMENT } from '@/core/legal/payment-terms-document';
import { hasLinkInAddress, hasLinkOrAddress } from '@/core/security/link-text';
import { calculateSponsorCharge, normalizeWebsite } from '@/core/sponsors/sponsor-pricing';
import type { SponsorshipInvalidField } from '@/core/sponsors/sponsorship-rules';
import { isLocale } from '@/i18n/routing';
import type { SponsorshipStart } from '@/services/checkout/sponsorship.service';
import { buildSponsorPayload, initialSponsorDraft, saveSponsorDraft, type SponsorDraft, type SponsorOffer } from './sponsor-draft';
import { SponsorContactFields, SponsorField, SponsorTierPicker, type SponsorTextField } from './sponsor-form-fields';
import { Icon } from '@/components/ui/icon';

/**
 * Pestaña «Soy comercio local» del checkout (`chk-form-comercio` del prototipo; QA-F05, QA-COM12): importe, bolsa Matching 2x opcional, datos del comercio,
 * ventaja para las familias y aviso de renovación. La gestión y los IVA se enseñan **encima** del importe íntegro, pero los recalcula el servidor. En modo
 * donación no hay ventaja, categoría ni renovación y, si la entidad emite certificados, se pide la provincia; en publicidad se suma el IVA de la entidad.
 *
 * Desde el Sprint 5.16b, junto al botón, la **casilla obligatoria** de las condiciones para comercios con su ventana de resumen (`L-088`) y una sola línea
 * visible bajo ella (primeras capas §3), en lugar del párrafo legal largo. La cabecera dice qué recibe el comercio en cada modo (revisión R-42).
 * Cada error va junto a su campo y dentro del diálogo, para que un lector de pantalla lo anuncie.
 */

type FormError = { kind: SponsorshipInvalidField | 'closed' | 'changed' | 'termsChanged' | 'rateLimited' | 'unavailable' | 'network'; field?: SponsorTextField };

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_SHAPE = /^[+\d][\d\s().-]{5,}$/;
const FIELD_ERRORS: readonly SponsorshipInvalidField[] = ['email', 'taxId', 'phone', 'address', 'website'];

export interface SponsorFormProps {
  orgSlug: string;
  /** `null`: el patrocinio de un colegio con ánimo de lucro, sin campaña, en su propia página (Sprint 5.22b, decisión 244), fuera del diálogo del pago. */
  initiativeId: number | null;
  /** Provincias del Modelo 182 (las mismas que el certificado de una familia). */
  provinces?: Array<{ code: string; name: string }>;
  offer: SponsorOffer;
  /** Quién recibe el dinero y los datos de KORUM, para la ventana de las condiciones. */
  entity: { name: string; holder: string; company: ConditionsFacts['company'] };
  initial: SponsorDraft | null;
  startAction: (payload: unknown) => Promise<SponsorshipStart>;
  /** CIF o NIF con el que se vuelve a abrir la pestaña (solo en memoria: nunca se guarda en el navegador). */
  initialTaxId?: string;
  /** Avisa de cada cambio para que quien tiene el diálogo conserve lo escrito al cambiar de pestaña. */
  onChange?: (draft: SponsorDraft, taxId: string) => void;
}

export function SponsorForm({ orgSlug, initiativeId, offer: initialOffer, entity, initial, startAction, initialTaxId = '', onChange, provinces = [] }: SponsorFormProps) {
  const t = useTranslations('portal.checkout');
  const tTerms = useTranslations('portal.terms');
  const money = useMoney();
  const current = useLocale();
  const locale = isLocale(current) ? current : 'es';
  const summaryId = useId();
  // Las condiciones pueden cambiar mientras se rellena: el servidor devuelve las nuevas y se vuelven a aceptar.
  const [offer, setOffer] = useState<SponsorOffer>(initialOffer);
  const donation = offer.mode === 'DONATION';
  // En donación no hay moderación, categoría, directorio ni devolución: sus textos son otros (auditoría de seguridad del 5.16a, H2).
  const copy = (key: 'intro.title' | 'matching.label' | 'matching.help' | 'tier.legend' | 'tier.whole') => t(donation ? `sponsor.donation.${key}` : `sponsor.${key}`);
  // El patrocinio de un colegio con ánimo de lucro no va a una iniciativa: llega a su Fondo de actividades (Sprint 5.22b, decisión 244).
  const school = initiativeId === null;
  const [draft, setDraft] = useState<SponsorDraft>(initial ?? initialSponsorDraft(offer));
  const [taxId, setTaxId] = useState(initialTaxId);
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  const [pending, startTransition] = useTransition();
  const ready = useHydrated();
  const form = useRef<HTMLFormElement>(null);
  const termsRef = useRef<HTMLInputElement>(null);

  const update = (patch: Partial<SponsorDraft>) => {
    const next = { ...draft, ...patch };
    setDraft(next);
    onChange?.(next, taxId);
    setError(null);
  };
  const changeTaxId = (value: string) => {
    setTaxId(value);
    onChange?.(draft, value);
    setError(null);
  };
  const charge = calculateSponsorCharge(draft.tierCents, offer.feeBps, offer.mode);
  const feePercent = new Intl.NumberFormat(locale).format(offer.feeBps / 100);

  function validate(): FormError | null {
    // Sin enlaces, webs ni emails en el nombre, el contacto y la dirección: viajan en emails de KORUM y el nombre se publica sin moderar.
    for (const field of ['businessName', 'contactPerson'] as const) if (hasLinkOrAddress(draft[field])) return { kind: 'links', field };
    if (hasLinkInAddress(draft.address)) return { kind: 'links', field: 'address' };
    if (!donation && hasLinkOrAddress(draft.billingName)) return { kind: 'links', field: 'billingName' };
    if (!donation && hasLinkInAddress(draft.billingAddress)) return { kind: 'links', field: 'billingAddress' };
    if (draft.businessName.trim().length < 2) return { kind: 'form', field: 'businessName' };
    if (taxId.trim().length < 5) return { kind: 'taxId', field: 'taxId' };
    if (draft.contactPerson.trim().length < 2) return { kind: 'form', field: 'contactPerson' };
    if (!PHONE_SHAPE.test(draft.phone.trim())) return { kind: 'phone', field: 'phone' };
    if (!EMAIL_SHAPE.test(draft.email.trim())) return { kind: 'email', field: 'email' };
    if (draft.address.trim().length < 5) return { kind: 'address', field: 'address' };
    if (normalizeWebsite(draft.website) === null) return { kind: 'website', field: 'website' };
    if (!offer.terms) return { kind: 'unavailable' };
    if (!termsAccepted) return { kind: 'terms' };
    return null;
  }

  function handleResult(result: SponsorshipStart) {
    switch (result.status) {
      case 'REDIRECT':
        window.location.assign(result.url);
        return;
      case 'INVALID':
        setError({ kind: result.field, field: FIELD_ERRORS.includes(result.field) ? (result.field as SponsorTextField) : undefined });
        return;
      case 'TERMS_CHANGED':
        setOffer((previous) => ({ ...previous, terms: result.terms }));
        setTermsAccepted(false);
        setError({ kind: 'termsChanged' });
        return;
      case 'CLOSED':
        setError({ kind: 'closed' });
        return;
      case 'CHANGED':
        setError({ kind: 'changed' });
        return;
      case 'RATE_LIMITED':
        setError({ kind: 'rateLimited' });
        return;
      case 'UNAVAILABLE':
        setError({ kind: 'unavailable' });
        return;
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const submitter = (event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
    const method: CheckoutMethod = submitter?.value === 'CARD' ? 'CARD' : 'BIZUM';
    const problem = validate();
    if (problem) {
      setError(problem);
      return;
    }
    if (initiativeId !== null) saveSponsorDraft(initiativeId, draft);
    startTransition(async () => {
      try {
        handleResult(await startAction(buildSponsorPayload({ orgSlug, initiativeId, locale, method, draft, taxId, offer, termsAccepted })));
      } catch {
        setError({ kind: 'network' });
      }
    });
  }

  // Un error de un campo lleva el foco a ese campo (en el móvil puede quedar varias pantallas más arriba del botón): WCAG 3.3.1. El de la casilla, a la casilla.
  useEffect(() => {
    if (!error) return;
    const target = error.kind === 'terms' || error.kind === 'termsChanged' ? termsRef.current : error.field ? form.current?.querySelector<HTMLElement>('[aria-invalid="true"]') : null;
    target?.focus();
    target?.scrollIntoView({ block: 'center' });
  }, [error]);

  const formMessage = error && !error.field && error.kind !== 'terms' && error.kind !== 'termsChanged' ? t(school && error.kind === 'closed' ? 'sponsor.errors.closedSchool' : `sponsor.errors.${error.kind}`) : null;
  const termsFacts: ConditionsFacts = {
    kind: 'SPONSOR',
    entityName: entity.name,
    holder: entity.holder,
    seller: null,
    validUntilIso: null,
    company: entity.company,
    sponsor: { mode: offer.mode, certificate: offer.certificate, fund: school },
    documentPath: legalPathOf(offer.terms?.document ?? PAYMENT_TERMS_DOCUMENT.SPONSOR),
    version: offer.terms?.version ?? null
  };

  return (
    <form ref={form} onSubmit={submit} noValidate className="space-y-4" id="chk-form-comercio">
      {/* Qué recibe el comercio, lo primero (revisión R-42): en donación, sus documentos; en publicidad, su distintivo, su ventaja y su cartel. */}
      <div className="space-y-1 rounded-[var(--radius-control)] border border-s-[5px] border-varsity-line border-s-varsity-gold bg-white p-3.5 text-sm text-ink" data-testid="sponsor-intro">
        <p className="flex items-center gap-2 font-extrabold text-varsity-navy">
          <Icon name="store" />
          {copy('intro.title')}
        </p>
        <p>{donation ? t(offer.certificate ? 'sponsor.donation.intro.bodyCertificate' : 'sponsor.donation.intro.body') : t(school ? 'sponsor.intro.bodySchool' : 'sponsor.intro.body')}</p>
      </div>

      <SponsorTierPicker tiersCents={offer.tiersCents} donation={donation} selected={draft.tierCents} onSelect={(cents) => update({ tierCents: cents })} legend={copy('tier.legend')} whole={school ? t('sponsor.tier.wholeSchool') : copy('tier.whole')} />

      {offer.matchingAvailable ? (
        <label className="flex min-h-11 cursor-pointer items-start gap-2 rounded-[var(--radius-control)] border-[1.5px] border-varsity-line bg-white p-3 text-sm">
          <input type="checkbox" checked={draft.matchingPool} onChange={(event) => update({ matchingPool: event.target.checked })} className="korum-check korum-check-start text-emerald-700" />
          <span>
            <span className="flex items-center gap-1.5 font-bold text-ink">
              <Icon name="star" size={16} className="text-amber-800" />
              {copy('matching.label')}
            </span>
            <span className="block text-ink-soft">{copy('matching.help')}</span>
          </span>
        </label>
      ) : null}

      <SponsorContactFields offer={offer} draft={draft} taxId={taxId} provinces={provinces} update={update} changeTaxId={changeTaxId} invalidField={error?.field ?? null} invalidKind={error?.kind ?? null} />

      {donation ? null : (
        <fieldset className="space-y-3 rounded-[var(--radius-control)] border-[1.5px] border-varsity-line bg-white p-3">
          <legend className="flex items-center gap-2 px-1 font-extrabold text-varsity-navy">
            <Icon name="gift" />
            {t('sponsor.perk.legend')}
          </legend>
          <SponsorField name="promo" label={t('sponsor.fields.promo')} value={draft.promo} onChange={(value) => update({ promo: value })} placeholder={t('sponsor.fields.promoPlaceholder')} maxLength={140} optional />
          <SponsorField name="promoCode" label={t('sponsor.fields.promoCode')} value={draft.promoCode} onChange={(value) => update({ promoCode: value.replace(/[^A-Za-z0-9_-]/g, '') })} placeholder={t('sponsor.fields.promoCodePlaceholder')} hint={t('sponsor.fields.promoCodeHint')} maxLength={30} optional />
        </fieldset>
      )}

      {donation ? null : (
        <div className="space-y-1">
          <label className="flex min-h-11 cursor-pointer items-start gap-2 rounded-[var(--radius-control)] bg-emerald-50 p-3 text-sm font-semibold text-emerald-950">
            <input type="checkbox" checked={draft.autoRenew} onChange={(event) => update({ autoRenew: event.target.checked })} className="korum-check korum-check-start text-emerald-700" />
            <span className="flex items-start gap-1.5">
              <Icon name="repeat" size={16} className="mt-0.5" />
              {t('sponsor.renewal')}
            </span>
          </label>
          <p className="px-1 text-sm text-ink-soft">{t('sponsor.renewalNote')}</p>
        </div>
      )}

      <div className="space-y-1.5">
        <PaymentTermsField
          ref={termsRef}
          facts={termsFacts}
          checked={termsAccepted}
          onChange={(checked) => {
            setTermsAccepted(checked);
            setError(null);
          }}
          error={error?.kind === 'terms' ? tTerms('required') : error?.kind === 'termsChanged' ? tTerms('changed') : null}
        />
        <p className="text-sm text-ink-soft" data-testid="sponsor-terms-line">
          {t('sponsor.termsLine')}
        </p>
      </div>

      {/* Fijo al pie solo en pantallas altas: en una de ~667 px tapaba casi la mitad del formulario. */}
      <div className={`z-10 space-y-2 border-t-[3px] border-varsity-navy bg-white pb-4 pt-3 shadow-[0_-10px_16px_-14px_rgb(16_31_56/0.45)] [@media(min-height:760px)]:sticky [@media(min-height:760px)]:bottom-0 ${school ? 'px-1' : '-mx-5 -mb-5 px-5 sm:-mx-6 sm:-mb-6 sm:px-6'}`}>
        <div id={summaryId} aria-live="polite" className="flex flex-wrap items-baseline justify-between gap-x-3" data-testid="sponsor-summary">
          <p className="text-sm text-ink-soft">
            <span className="sr-only">{`${t('summary.label')}: `}</span>
            {donation
              ? t('sponsor.summaryDonation', { amount: money(charge.amountCents), fee: money(charge.feeCents), pct: feePercent, vat: money(charge.vatCents) })
              : t(school ? 'sponsor.summarySchool' : 'sponsor.summary', { amount: money(charge.amountCents), entityVat: money(charge.entityVatCents), fee: money(charge.feeCents), pct: feePercent, vat: money(charge.vatCents) })}
          </p>
          <p className="font-corp text-xl font-extrabold whitespace-nowrap text-varsity-navy">
            {`${t('summary.total')}: `}
            <CurrencyText cents={charge.totalChargedCents} />
          </p>
        </div>

        {formMessage ? (
          <div role="alert" className="rounded-[var(--radius-control)] border border-red-300 bg-red-50 p-3 text-sm font-bold text-red-900">
            <p>{formMessage}</p>
          </div>
        ) : null}

        <div className="space-y-2">
          <button type="submit" name="method" value="BIZUM" disabled={pending || !ready} aria-describedby={summaryId} className="tactile-btn min-h-14 w-full text-base">
            <Icon name="smartphone" size={20} />
            {t('pay.bizum', { total: money(charge.totalChargedCents) })}
          </button>
          <button
            type="submit"
            name="method"
            value="CARD"
            disabled={pending || !ready}
            aria-describedby={summaryId}
            className="korum-btn-navy min-h-14 w-full text-base"
          >
            <Icon name="creditCard" size={20} />
            {t('pay.card')}
          </button>
          <p role="status" className="text-center text-sm text-ink-soft">
            {pending ? t('pay.pending') : t('pay.secure')}
          </p>
        </div>
      </div>
    </form>
  );
}
