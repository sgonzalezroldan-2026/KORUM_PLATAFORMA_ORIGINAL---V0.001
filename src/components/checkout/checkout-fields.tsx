'use client';

import clsx from 'clsx';
import { useTranslations } from 'next-intl';
import { useId, useState } from 'react';
import { DONATION_MAX_CENTS, DONATION_MIN_CENTS } from '@/core/checkout/checkout-limits';
import { maxSelectableTickets } from '@/core/checkout/checkout-summary';
import { useMoney } from '@/components/portal/use-money';
import { Icon } from '@/components/ui/icon';
import type { CheckoutDraft, CheckoutOffer } from './checkout-draft';

/**
 * Campos del checkout: importe de la donación, cantidad de entradas, grupo del reto y email del invitado. Cada error va junto a su campo
 * (`aria-describedby` + `role="alert"`), dentro del diálogo, para que un lector de pantalla lo anuncie (skill de interfaz §4).
 */

type Update = (patch: Partial<CheckoutDraft>) => void;
/** Campo de texto del pago (propuesta C, Sprint 5.28): borde marino, 48 px de alto y letra de 16 px (el móvil no amplía la página al escribir). */
export const CHECKOUT_INPUT_CLASS = 'min-h-12 w-full rounded-[var(--radius-control)] border-[1.5px] border-varsity-navy bg-white px-3.5 text-base font-semibold text-ink aria-invalid:border-2 aria-invalid:border-red-700';
const inputClass = CHECKOUT_INPUT_CLASS;

export function FieldError({ id, message }: { id: string; message: string | null }) {
  if (!message) return null;
  return (
    <p id={id} role="alert" className="text-sm font-bold text-red-800">
      {message}
    </p>
  );
}

export function DonationAmountField({ offer, draft, update, error }: { offer: CheckoutOffer; draft: CheckoutDraft; update: Update; error: boolean }) {
  const t = useTranslations('portal.checkout.donation');
  const money = useMoney();
  const otherId = useId();
  const errorId = useId();
  const presets = offer.donation?.presetsCents ?? [];

  return (
    <fieldset className="space-y-2">
      <legend className="mb-1 text-lg font-extrabold text-varsity-navy">{t('legend')}</legend>
      <div className="grid grid-cols-3 gap-2">
        {presets.map((cents, index) => {
          const checked = draft.presetIdx === index;
          return (
            <label
              key={cents}
              className={clsx(
                'flex min-h-16 cursor-pointer flex-col items-center justify-center gap-0.5 rounded-[var(--radius-control)] px-2 py-1 text-center font-corp text-lg font-extrabold tabular-nums has-focus-visible:outline-3 has-focus-visible:outline-offset-2 has-focus-visible:outline-varsity-gold-deep',
                checked ? 'border-2 border-varsity-navy bg-varsity-navy text-white forced-colors:border-4 forced-colors:border-[Highlight]' : 'border-[1.5px] border-varsity-navy bg-white text-varsity-navy hover:bg-varsity-sand'
              )}
            >
              <input type="radio" name="donation-amount" className="sr-only" checked={checked} onChange={() => update({ presetIdx: index, customAmount: '' })} />
              <span>{money(cents)}</span>
              {index === offer.donation?.defaultIdx ? (
                <span className={clsx('flex items-center gap-1 text-xs font-bold', checked ? 'text-varsity-gold' : 'text-amber-900')}>
                  <Icon name="star" size={12} strokeWidth={2.2} />
                  {t('suggested')}
                </span>
              ) : null}
            </label>
          );
        })}
      </div>
      <div className="space-y-1">
        <label htmlFor={otherId} className="block text-sm font-bold text-varsity-navy">
          {t('otherLabel')}
        </label>
        <input
          id={otherId}
          inputMode="decimal"
          autoComplete="off"
          value={draft.customAmount}
          onChange={(event) => update({ customAmount: event.target.value, presetIdx: event.target.value === '' ? (offer.donation?.defaultIdx ?? 0) : null })}
          aria-invalid={error || undefined}
          aria-describedby={error ? errorId : undefined}
          className={inputClass}
        />
        <p className="text-sm text-ink-soft">{t('otherHint', { min: money(DONATION_MIN_CENTS), max: money(DONATION_MAX_CENTS) })}</p>
        <FieldError id={errorId} message={error ? t('error', { min: money(DONATION_MIN_CENTS), max: money(DONATION_MAX_CENTS) }) : null} />
      </div>
    </fieldset>
  );
}

export function TicketQuantityField({ offer, draft, update, error }: { offer: CheckoutOffer; draft: CheckoutDraft; update: Update; error: string | null }) {
  const t = useTranslations('portal.checkout.ticket');
  const money = useMoney();
  const valueId = useId();
  const errorId = useId();
  const ticket = offer.ticket;
  if (!ticket) return null;
  const max = maxSelectableTickets(ticket.available);
  const { pricing } = ticket;

  return (
    <div className="space-y-3">
      <div className="space-y-1.5 rounded-[var(--radius-control)] bg-varsity-navy p-3.5 text-white">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="korum-flag">
            <Icon name="ticket" size={14} className="me-1.5" />
            {t('badge')}
          </span>
          <span className="font-corp font-extrabold tabular-nums">{t('available', { available: ticket.available, max: ticket.max })}</span>
        </div>
        {ticket.venue ? (
          <p className="flex items-start gap-2 text-sm text-slate-200">
            <Icon name="mapPin" size={16} className="mt-0.5" />
            {t('venue', { venue: ticket.venue })}
          </p>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-control)] border border-varsity-line bg-white p-3.5">
        <div>
          <p id={valueId} className="font-extrabold text-varsity-navy">
            {t('quantity')}
          </p>
          <p className="text-sm text-ink-soft">
            {pricing.mode === 'ADD' ? t('unitAdd', { price: money(pricing.priceCents), fee: money(pricing.feeUnitCents) }) : t('unitInc', { price: money(pricing.priceCents) })}
          </p>
        </div>
        <div className="flex items-center gap-2" role="group" aria-labelledby={valueId}>
          <button
            type="button"
            onClick={() => update({ quantity: Math.max(1, draft.quantity - 1) })}
            disabled={draft.quantity <= 1}
            aria-label={t('less')}
            className="inline-flex size-11 items-center justify-center rounded-[var(--radius-control)] border-[1.5px] border-varsity-navy bg-white text-varsity-navy disabled:opacity-50"
          >
            <Icon name="minus" size={20} />
          </button>
          <output aria-live="polite" aria-labelledby={valueId} className="min-w-10 text-center font-corp text-2xl font-extrabold tabular-nums text-varsity-navy" data-testid="ticket-quantity">
            {draft.quantity}
          </output>
          <button
            type="button"
            onClick={() => update({ quantity: Math.min(max, draft.quantity + 1) })}
            disabled={draft.quantity >= max}
            aria-label={t('more')}
            aria-describedby={draft.quantity >= max ? errorId : undefined}
            className="inline-flex size-11 items-center justify-center rounded-[var(--radius-control)] bg-varsity-navy text-white disabled:opacity-50"
          >
            <Icon name="plus" size={20} />
          </button>
        </div>
      </div>
      {draft.quantity >= max && max > 0 && !error ? (
        <p id={errorId} className="text-sm font-semibold text-ink-soft">
          {t('limit', { max })}
        </p>
      ) : null}
      <FieldError id={errorId} message={error} />
    </div>
  );
}

/**
 * Curso, equipo o grupo del reto, **plegado** (Sprint 5.25a, R-02): es opcional y ocupaba media pantalla en el móvil. Se abre solo si ya trae uno (un reintento o
 * un enlace compartido con su curso); el resumen dice el elegido aunque esté cerrado.
 */
export function GroupField({ offer, draft, update }: { offer: CheckoutOffer; draft: CheckoutDraft; update: Update }) {
  const t = useTranslations('portal.checkout.group');
  const selectId = useId();
  const hintId = useId();
  const [open, setOpen] = useState(draft.groupName !== '');
  if (offer.groups.length === 0) return null;
  const vertical = offer.vertical === 'SPORTS_CLUB' || offer.vertical === 'CULTURAL' ? offer.vertical : 'SCHOOL';

  return (
    <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)} className="group rounded-[var(--radius-control)] border-[1.5px] border-varsity-line bg-white" data-testid="checkout-group">
      <summary className="flex min-h-12 cursor-pointer list-none items-center justify-between gap-2 rounded-[var(--radius-control)] px-3.5 py-2 font-extrabold text-varsity-navy [&::-webkit-details-marker]:hidden">
        <span>
          {t(`summary.${vertical}`)}
          {draft.groupName !== '' ? <span className="font-semibold text-ink">{` · ${draft.groupName}`}</span> : null}
        </span>
        <Icon name="chevronDown" className="transition-transform group-open:rotate-180 motion-reduce:transition-none" />
      </summary>
      <div className="space-y-1 px-3.5 pb-3.5">
      <label htmlFor={selectId} className="block text-sm font-bold text-varsity-navy">
        {t(`label.${vertical}`)}
      </label>
      <select id={selectId} value={draft.groupName} onChange={(event) => update({ groupName: event.target.value })} aria-describedby={hintId} className={inputClass}>
        <option value="">{t('none')}</option>
        {offer.groups.map((cluster) => (
          <optgroup key={cluster.group} label={cluster.group}>
            {cluster.items.map((item) => (
              <option key={item} value={item}>
                {item}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
      <p id={hintId} className="text-sm text-ink-soft">
        {t('hint')}
      </p>
      </div>
    </details>
  );
}

export function EmailField({ offer, draft, update, error }: { offer: CheckoutOffer; draft: CheckoutDraft; update: Update; error: boolean }) {
  const t = useTranslations('portal.checkout.email');
  const inputId = useId();
  const errorId = useId();
  if (offer.sessionEmail) {
    return <p className="rounded-[var(--radius-control)] bg-varsity-sand p-3 text-sm font-semibold text-ink">{t('signedIn', { email: offer.sessionEmail })}</p>;
  }
  return (
    <div className="space-y-1">
      <label htmlFor={inputId} className="block text-sm leading-snug font-bold text-varsity-navy">
        {t('label')}
      </label>
      <input
        id={inputId}
        type="email"
        inputMode="email"
        autoComplete="email"
        required
        value={draft.email}
        onChange={(event) => update({ email: event.target.value })}
        aria-invalid={error || undefined}
        aria-describedby={error ? errorId : undefined}
        className={inputClass}
      />
      <FieldError id={errorId} message={error ? t('error') : null} />
    </div>
  );
}
