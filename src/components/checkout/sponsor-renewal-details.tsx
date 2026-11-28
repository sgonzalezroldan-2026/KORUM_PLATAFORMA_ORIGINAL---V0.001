'use client';

import { useTranslations } from 'next-intl';
import { CurrencyText } from '@/components/ui/currency-text';
import type { RenewalInvalidField, RenewalLevelOption } from '@/core/sponsors/sponsor-renewal-rules';
import { SponsorField } from './sponsor-form-fields';

/**
 * Piezas de la página de renovación (Sprint 5.16c): el desglose del nivel elegido y los datos de facturación del año anterior para corregirlos (`L-079`). El NIF se
 * enseña tapado y solo se cambia si se escribe otro.
 */

export interface RenewalDraft {
  businessName: string;
  taxId: string;
  contactPerson: string;
  phone: string;
  email: string;
  address: string;
  website: string;
  billingName: string;
  billingAddress: string;
}

export function RenewalBreakdown({ option, organizationName }: { option: RenewalLevelOption; organizationName: string }) {
  const t = useTranslations('portal.sponsorRenewal');
  return (
    <dl className="korum-trust-vault grid grid-cols-[1fr_auto] gap-2 p-4 tabular-nums" data-testid="renewal-breakdown">
      <dt className="font-bold text-ink-soft">{t('amount')}</dt>
      <dd className="text-end">
        <CurrencyText cents={option.amountCents} className="font-extrabold text-varsity-emerald" />
      </dd>
      {option.entityVatCents > 0 ? (
        <>
          <dt className="font-bold text-ink-soft">{t('entityVat', { organization: organizationName })}</dt>
          <dd className="text-end">
            <CurrencyText cents={option.entityVatCents} />
          </dd>
        </>
      ) : null}
      <dt className="font-bold text-ink-soft">{t('fee')}</dt>
      <dd className="text-end">
        <CurrencyText cents={option.feeCents} />
      </dd>
      <dt className="font-bold text-ink-soft">{t('vat')}</dt>
      <dd className="text-end">
        <CurrencyText cents={option.vatCents} />
      </dd>
      <dt className="border-t-2 border-varsity-navy/20 pt-2 font-extrabold text-varsity-navy">{t('total')}</dt>
      <dd className="border-t-2 border-varsity-navy/20 pt-2 text-end">
        <CurrencyText cents={option.totalChargedCents} className="text-lg font-extrabold text-varsity-navy" />
      </dd>
    </dl>
  );
}

export function RenewalDetailsFields({ draft, taxIdMasked, update, invalidField }: { draft: RenewalDraft; taxIdMasked: string; update: (patch: Partial<RenewalDraft>) => void; invalidField: RenewalInvalidField | null }) {
  const t = useTranslations('portal.checkout.sponsor');
  const tRenewal = useTranslations('portal.sponsorRenewal.details');
  const invalid = (field: keyof RenewalDraft) => invalidField === field || (invalidField === 'form' && draft[field].trim() === '' && field !== 'website' && field !== 'billingName' && field !== 'billingAddress' && field !== 'taxId');
  const message = (field: keyof RenewalDraft) =>
    invalidField === 'links' ? t('errors.links') : field === 'taxId' || field === 'email' || field === 'phone' || field === 'address' || field === 'website' ? t(`errors.${field}`) : t('errors.required');
  return (
    <details className="rounded-xl border-2 border-patio-rule bg-white p-3" open data-testid="renewal-details">
      <summary className="min-h-11 cursor-pointer content-center font-extrabold text-varsity-navy">{tRenewal('summary')}</summary>
      <div className="mt-2 grid gap-3">
        <p className="text-sm text-ink-soft">{tRenewal('intro')}</p>
        <SponsorField name="businessName" label={t('fields.businessName')} value={draft.businessName} onChange={(value) => update({ businessName: value })} invalid={invalid('businessName')} errorText={message('businessName')} autoComplete="organization" maxLength={120} />
        <SponsorField
          name="taxId"
          label={tRenewal('taxId')}
          value={draft.taxId}
          onChange={(value) => update({ taxId: value })}
          invalid={invalid('taxId')}
          errorText={message('taxId')}
          maxLength={20}
          optional
          hint={taxIdMasked ? tRenewal('taxIdHint', { masked: taxIdMasked }) : tRenewal('taxIdHintNone')}
        />
        <SponsorField name="contactPerson" label={t('fields.contactPerson')} value={draft.contactPerson} onChange={(value) => update({ contactPerson: value })} invalid={invalid('contactPerson')} errorText={message('contactPerson')} autoComplete="name" maxLength={120} />
        <SponsorField name="phone" label={t('fields.phone')} value={draft.phone} onChange={(value) => update({ phone: value })} invalid={invalid('phone')} errorText={message('phone')} type="tel" inputMode="tel" autoComplete="tel" maxLength={30} />
        <SponsorField name="email" label={t('fields.email')} value={draft.email} onChange={(value) => update({ email: value })} invalid={invalid('email')} errorText={message('email')} type="email" inputMode="email" autoComplete="email" maxLength={254} />
        <SponsorField name="address" label={t('fields.address')} value={draft.address} onChange={(value) => update({ address: value })} invalid={invalid('address')} errorText={message('address')} autoComplete="street-address" placeholder={t('fields.addressPlaceholder')} maxLength={200} />
        <SponsorField name="website" label={t('fields.website')} value={draft.website} onChange={(value) => update({ website: value })} invalid={invalid('website')} errorText={message('website')} inputMode="url" autoComplete="url" placeholder={t('fields.websitePlaceholder')} maxLength={200} optional />
        <p className="text-sm text-ink-soft">{t('billing.help')}</p>
        <SponsorField name="billingName" label={t('billing.name')} value={draft.billingName} onChange={(value) => update({ billingName: value })} invalid={invalid('billingName')} errorText={message('billingName')} autoComplete="organization" maxLength={120} optional />
        <SponsorField name="billingAddress" label={t('billing.address')} value={draft.billingAddress} onChange={(value) => update({ billingAddress: value })} invalid={invalid('billingAddress')} errorText={message('billingAddress')} maxLength={200} optional />
      </div>
    </details>
  );
}
