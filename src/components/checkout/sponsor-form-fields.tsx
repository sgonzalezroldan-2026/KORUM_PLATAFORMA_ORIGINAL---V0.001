'use client';

import clsx from 'clsx';
import { useTranslations } from 'next-intl';
import { useId } from 'react';
import { useMoney } from '@/components/portal/use-money';
import { sponsorLevelOf } from '@/core/sponsors/sponsorship-rules';
import type { SponsorDraft, SponsorOffer } from './sponsor-draft';

/**
 * Datos del comercio en la pestaña «Soy comercio local» (Sprint 5.16b, decisiones 52 y 114; revisión R-42 de los campos): seis obligatorios (nombre, NIF,
 * persona, teléfono, email y dirección) y dos opcionales juntos (web y tipo de negocio). En publicidad, la razón social y el domicilio fiscal de la factura de la
 * entidad van plegados y solo se rellenan si son distintos; en una donación con certificado, la provincia para el Modelo 182. Cada error va junto a su campo.
 */

export type SponsorTextField = 'businessName' | 'taxId' | 'contactPerson' | 'phone' | 'email' | 'address' | 'website' | 'billingName' | 'billingAddress';

export const sponsorInputClass = 'min-h-11 w-full rounded-xl border-2 border-patio-rule-strong bg-white px-3 font-semibold text-ink aria-invalid:border-red-700';

interface FieldProps {
  name: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  invalid?: boolean;
  errorText?: string;
  type?: string;
  autoComplete?: string;
  placeholder?: string;
  inputMode?: 'text' | 'tel' | 'email' | 'url';
  maxLength?: number;
  optional?: boolean;
  /** Ayuda permanente bajo el campo (formato esperado). */
  hint?: string;
}

export function SponsorField({ name, label, value, onChange, invalid = false, errorText, type = 'text', autoComplete, placeholder, inputMode, maxLength, optional = false, hint }: FieldProps) {
  const id = useId();
  const errorId = `${id}-error`;
  const hintId = `${id}-hint`;
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block font-bold text-ink">
        {label}
      </label>
      <input
        id={id}
        name={name}
        type={type}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        required={!optional}
        aria-required={!optional}
        aria-invalid={invalid}
        aria-describedby={[invalid ? errorId : null, hint ? hintId : null].filter(Boolean).join(' ') || undefined}
        autoComplete={autoComplete}
        inputMode={inputMode}
        placeholder={placeholder}
        maxLength={maxLength}
        className={sponsorInputClass}
      />
      {hint ? (
        <p id={hintId} className="text-sm text-ink-soft">
          {hint}
        </p>
      ) : null}
      {invalid && errorText ? (
        <p id={errorId} role="alert" className="text-sm font-bold text-red-800">
          {errorText}
        </p>
      ) : null}
    </div>
  );
}

export interface SponsorContactFieldsProps {
  offer: SponsorOffer;
  draft: SponsorDraft;
  taxId: string;
  provinces: Array<{ code: string; name: string }>;
  update: (patch: Partial<SponsorDraft>) => void;
  changeTaxId: (value: string) => void;
  /** El campo con error, si lo hay, y qué le pasa (`links`: lleva un enlace, una web o un email). */
  invalidField: SponsorTextField | null;
  invalidKind?: string | null;
}

export function SponsorContactFields({ offer, draft, taxId, provinces, update, changeTaxId, invalidField, invalidKind = null }: SponsorContactFieldsProps) {
  const t = useTranslations('portal.checkout.sponsor');
  const provinceId = useId();
  const donation = offer.mode === 'DONATION';
  const invalid = (field: SponsorTextField) => invalidField === field;
  const message = (field: SponsorTextField) => (invalidKind === 'links' ? t('errors.links') : field === 'taxId' || field === 'email' || field === 'phone' || field === 'address' || field === 'website' ? t(`errors.${field}`) : t('errors.required'));
  // En donación el email solo sirve para los documentos; en publicidad, también para pedir el logotipo (deuda N4 del 5.16a).
  const emailLabel = donation ? t('donation.email') : t('fields.email');

  return (
    <div className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <SponsorField name="businessName" label={donation && offer.certificate ? t('donation.businessName') : t('fields.businessName')} value={draft.businessName} onChange={(value) => update({ businessName: value })} invalid={invalid('businessName')} errorText={message('businessName')} autoComplete="organization" maxLength={120} hint={donation ? t('donation.businessNameHint') : undefined} />
        <SponsorField name="taxId" label={t('fields.taxId')} value={taxId} onChange={changeTaxId} invalid={invalid('taxId')} errorText={message('taxId')} maxLength={20} />
        <SponsorField name="contactPerson" label={t('fields.contactPerson')} value={draft.contactPerson} onChange={(value) => update({ contactPerson: value })} invalid={invalid('contactPerson')} errorText={message('contactPerson')} autoComplete="name" maxLength={120} />
        <SponsorField name="phone" label={t('fields.phone')} value={draft.phone} onChange={(value) => update({ phone: value })} invalid={invalid('phone')} errorText={message('phone')} type="tel" inputMode="tel" autoComplete="tel" maxLength={30} />
        <div className="sm:col-span-2">
          <SponsorField name="email" label={emailLabel} value={draft.email} onChange={(value) => update({ email: value })} invalid={invalid('email')} errorText={message('email')} type="email" inputMode="email" autoComplete="email" maxLength={254} />
        </div>
        <div className="sm:col-span-2">
          <SponsorField name="address" label={t('fields.address')} value={draft.address} onChange={(value) => update({ address: value })} invalid={invalid('address')} errorText={message('address')} autoComplete="street-address" placeholder={t('fields.addressPlaceholder')} maxLength={200} />
        </div>
        <SponsorField name="website" label={t('fields.website')} value={draft.website} onChange={(value) => update({ website: value })} invalid={invalid('website')} errorText={message('website')} inputMode="url" autoComplete="url" placeholder={t('fields.websitePlaceholder')} maxLength={200} optional />
        <SponsorField name="sector" label={t('fields.sector')} value={draft.sector} onChange={(value) => update({ sector: value })} placeholder={t('fields.sectorPlaceholder')} maxLength={80} optional />
      </div>

      {donation ? null : (
        // Plegado: casi siempre la factura va al mismo nombre y a la misma dirección (revisión R-42 de los campos).
        <details className="rounded-2xl border border-patio-rule-strong bg-white p-3" open={draft.billingName !== '' || draft.billingAddress !== '' || invalid('billingName') || invalid('billingAddress')}>
          <summary className="min-h-11 cursor-pointer content-center font-bold text-varsity-navy">{t('billing.summary')}</summary>
          <div className="mt-2 space-y-3">
            <p className="text-sm text-ink-soft">{t('billing.help')}</p>
            <SponsorField name="billingName" label={t('billing.name')} value={draft.billingName} onChange={(value) => update({ billingName: value })} invalid={invalid('billingName')} errorText={message('billingName')} autoComplete="organization" maxLength={120} optional />
            <SponsorField name="billingAddress" label={t('billing.address')} value={draft.billingAddress} onChange={(value) => update({ billingAddress: value })} invalid={invalid('billingAddress')} errorText={message('billingAddress')} maxLength={200} optional />
          </div>
        </details>
      )}

      {donation && offer.certificate && provinces.length > 0 ? (
        <div className="space-y-1">
          <label htmlFor={provinceId} className="block font-bold text-ink">
            {t('fields.province')}
          </label>
          <select id={provinceId} name="provinceCode" value={draft.provinceCode} onChange={(event) => update({ provinceCode: event.target.value })} aria-describedby={`${provinceId}-hint`} className={sponsorInputClass}>
            <option value="">{t('fields.provinceNone')}</option>
            {provinces.map((province) => (
              <option key={province.code} value={province.code}>
                {province.name}
              </option>
            ))}
          </select>
          <p id={`${provinceId}-hint`} className="text-sm text-ink-soft">
            {t('fields.provinceHint')}
          </p>
        </div>
      ) : null}
    </div>
  );
}

/** El importe entre los niveles de la entidad: en publicidad, con su categoría; en donación (decisión 23), solo el importe y cuál se sugiere. */
export function SponsorTierPicker({ tiersCents, donation, selected, onSelect, legend, whole }: { tiersCents: number[]; donation: boolean; selected: number; onSelect: (cents: number) => void; legend: string; whole: string }) {
  const t = useTranslations('portal.checkout.sponsor');
  const money = useMoney();
  const sortedTiers = [...tiersCents].sort((a, b) => a - b);
  return (
    <fieldset className="space-y-2">
      <legend className="mb-1 font-extrabold text-varsity-navy">{legend}</legend>
      <div className="grid grid-cols-3 gap-2">
        {sortedTiers.map((cents) => {
          const { level } = sponsorLevelOf(cents, sortedTiers);
          const checked = selected === cents;
          return (
            <label
              key={cents}
              className={clsx(
                'flex min-h-14 cursor-pointer flex-col items-center justify-center rounded-xl border-2 px-1 py-1 text-center has-focus-visible:outline-3 has-focus-visible:outline-offset-2 has-focus-visible:outline-varsity-gold',
                checked ? 'border-amber-600 bg-amber-50 text-ink' : 'border-patio-rule-strong bg-white text-ink-soft'
              )}
            >
              <input type="radio" name="sponsor-tier" className="sr-only" checked={checked} onChange={() => onSelect(cents)} />
              {/* En donación no hay categorías (decisión 23): solo el importe y cuál se sugiere. */}
              {donation ? (
                level === 'PLATA' ? <span className="text-xs font-bold">{t('donation.tier.suggested')}</span> : null
              ) : (
                <span className="text-xs font-bold">
                  <span aria-hidden="true">{level === 'ORO' ? '🥇 ' : level === 'PLATA' ? '🥈 ' : '🥉 '}</span>
                  {t(`tier.${level}`)}
                </span>
              )}
              <span className="font-corp font-extrabold tabular-nums">{money(cents)}</span>
            </label>
          );
        })}
      </div>
      <p className="text-sm text-ink-soft">{whole}</p>
    </fieldset>
  );
}
