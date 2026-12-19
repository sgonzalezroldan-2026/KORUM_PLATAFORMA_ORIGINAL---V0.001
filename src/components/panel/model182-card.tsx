'use client';

import { useLocale, useTranslations } from 'next-intl';
import { useId, useRef, useState } from 'react';
import { formatCents } from '@/core/finance/money';
import { isValidContactPhone } from '@/core/tax/contact-phone';
import { CONTACT_NAME_MAX_LENGTH, CONTACT_NAME_MIN_LENGTH, DECLARATION_NUMBER_LENGTH, isDeclarationNumber } from '@/core/tax/model182-number';
import { isLocale } from '@/i18n/routing';

/**
 * Modelo 182 en el panel (Sprint 4.1, QA-REG02; Sprint 5.22a, QA-FIS14). Solo se ofrece la descarga si la Ley 49/2002 de la entidad está **verificada**;
 * si no, se explica qué reciben las familias en su lugar (un justificante nominativo de aportación, sin efectos fiscales). El fichero lo genera el
 * servidor; aquí se piden el ejercicio, el teléfono y la persona de contacto (que van a la Agencia Tributaria), el tipo de declaración y, en una
 * complementaria o una sustitutiva, el número de la anterior. Al terminar se dice el número de justificante, cuántas personas entraron y qué quedó fuera.
 */

export interface Model182CardProps {
  orgSlug: string;
  verified: boolean;
  years: number[];
  defaultYear: number;
  defaultPhone: string;
  defaultContactName: string;
  /** Dentro del plegado de «Hoy» (Sprint 5.28): el título ya lo dice el plegado; el encabezado queda para los lectores de pantalla. */
  titleHidden?: boolean;
}

type Kind = 'NORMAL' | 'COMPLEMENTARY' | 'SUBSTITUTE';
const KINDS: Kind[] = ['NORMAL', 'COMPLEMENTARY', 'SUBSTITUTE'];
type Outcome = { number: string; donors: number; totalCents: number; excluded: number; excludedCents: number; unresolved: number; unresolvedCents: number; returned: number; returnedCents: number; disputed: number; disputedCents: number; complementary: boolean };
const KNOWN_ERRORS = [
  'PHONE_INVALID',
  'CONTACT_NAME_INVALID',
  'PREVIOUS_INVALID',
  'NUMBER_INVALID',
  'PREVIOUS_UNKNOWN',
  'PREVIOUS_SUPERSEDED',
  'DECLARED_CHANGED',
  'NOTHING_TO_ADD',
  'NUMBER_USED',
  'LEY49_NOT_VERIFIED',
  'DECLARANT_INCOMPLETE',
  'FORMAT',
  'FORBIDDEN',
  'BUSY'
] as const;
type ErrorKey = (typeof KNOWN_ERRORS)[number] | 'GENERIC';
type Field = 'phone' | 'name' | 'previous' | 'number';
const FIELD_OF: Partial<Record<ErrorKey, Field>> = { PHONE_INVALID: 'phone', CONTACT_NAME_INVALID: 'name', PREVIOUS_INVALID: 'previous', PREVIOUS_UNKNOWN: 'previous', PREVIOUS_SUPERSEDED: 'previous', NUMBER_INVALID: 'number', NUMBER_USED: 'number' };

const inputClass = 'min-h-11 rounded-xl border-2 border-varsity-navy bg-white px-3 text-base text-ink aria-invalid:border-red-700';

export function Model182Card({ orgSlug, verified, years, defaultYear, defaultPhone, defaultContactName, titleHidden = false }: Model182CardProps) {
  const t = useTranslations('panel.model182');
  const locale = useLocale();
  const money = (cents: number) => formatCents(cents, isLocale(locale) ? locale : 'es');
  const ids = { year: useId(), phone: useId(), name: useId(), kind: useId(), previous: useId(), number: useId(), hint: useId(), error: useId() };
  const phoneRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const previousRef = useRef<HTMLInputElement>(null);
  const numberRef = useRef<HTMLInputElement>(null);
  const [year, setYear] = useState(defaultYear);
  const [phone, setPhone] = useState(defaultPhone);
  const [contactName, setContactName] = useState(defaultContactName.slice(0, CONTACT_NAME_MAX_LENGTH));
  const [kind, setKind] = useState<Kind>('NORMAL');
  const [previous, setPrevious] = useState('');
  const [number, setNumber] = useState('');
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [error, setError] = useState<ErrorKey | null>(null);

  if (!verified) {
    return (
      <section id="modelo-182" aria-labelledby={`${ids.year}-title`} className={titleHidden ? 'flex scroll-mt-4 flex-col gap-2' : 'korum-notebook-sheet flex scroll-mt-4 flex-col gap-2'}>
        <h2 id={`${ids.year}-title`} className={titleHidden ? 'sr-only' : 'font-corp text-lg font-extrabold text-varsity-navy'}>
          {t('title')}
        </h2>
        <p className="text-sm text-ink-soft">{t('notVerified')}</p>
      </section>
    );
  }

  const fail = (key: ErrorKey) => {
    setError(key);
    const field = FIELD_OF[key];
    const target = field === 'phone' ? phoneRef : field === 'name' ? nameRef : field === 'previous' ? previousRef : field === 'number' ? numberRef : null;
    target?.current?.focus();
  };
  const invalid = (field: Field) => error !== null && FIELD_OF[error] === field;
  const describedBy = (field: Field, hint?: string) => [hint, invalid(field) ? ids.error : undefined].filter(Boolean).join(' ') || undefined;

  async function download() {
    setOutcome(null);
    if (!isValidContactPhone(phone)) return fail('PHONE_INVALID');
    if (contactName.trim().length < CONTACT_NAME_MIN_LENGTH) return fail('CONTACT_NAME_INVALID');
    if (kind !== 'NORMAL' && !isDeclarationNumber(previous.trim())) return fail('PREVIOUS_INVALID');
    if (number.trim() !== '' && (!isDeclarationNumber(number.trim()) || (kind !== 'NORMAL' && number.trim() === previous.trim()))) return fail('NUMBER_INVALID');
    setError(null);
    setBusy(true);
    try {
      const body = {
        orgSlug,
        fiscalYear: year,
        contactPhone: phone,
        contactName: contactName.trim(),
        kind,
        ...(kind === 'NORMAL' ? {} : { previousDeclarationNumber: previous.trim() }),
        ...(number.trim() ? { declarationNumber: number.trim() } : {})
      };
      const response = await fetch('/api/panel/modelo-182', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (!response.ok) {
        const answer = (await response.json().catch(() => ({}))) as { error?: string };
        return fail(KNOWN_ERRORS.find((candidate) => candidate === answer.error) ?? 'GENERIC');
      }
      const count = (name: string) => Number(response.headers.get(name) ?? 0);
      setOutcome({
        number: response.headers.get('x-korum-declaration-number') ?? '',
        donors: count('x-korum-donors'),
        totalCents: count('x-korum-total-cents'),
        excluded: count('x-korum-excluded'),
        excludedCents: count('x-korum-excluded-cents'),
        unresolved: count('x-korum-unresolved'),
        unresolvedCents: count('x-korum-unresolved-cents'),
        returned: count('x-korum-returned'),
        returnedCents: count('x-korum-returned-cents'),
        disputed: count('x-korum-disputed'),
        disputedCents: count('x-korum-disputed-cents'),
        complementary: kind === 'COMPLEMENTARY'
      });
      setNumber('');
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = /filename="([^"]+)"/.exec(response.headers.get('content-disposition') ?? '')?.[1] ?? `modelo182-${year}.txt`;
      document.body.append(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch {
      setError('GENERIC');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section id="modelo-182" aria-labelledby={`${ids.year}-title`} className={titleHidden ? 'flex scroll-mt-4 flex-col gap-3' : 'korum-trust-vault flex scroll-mt-4 flex-col gap-3 p-5'}>
      <h2 id={`${ids.year}-title`} className={titleHidden ? 'sr-only' : 'font-corp text-lg font-extrabold text-varsity-navy'}>
        {t('title')}
      </h2>
      <p className="text-sm text-ink-soft">{t('intro')}</p>
      <div className="mobile-stack grid gap-3 md:grid-cols-2">
        <label htmlFor={ids.year} className="flex flex-col gap-1 text-sm font-bold text-varsity-navy">
          {t('year')}
          <select id={ids.year} className={inputClass} value={year} onChange={(event) => setYear(Number(event.target.value))}>
            {years.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </select>
        </label>
        <div className="flex flex-col gap-1">
          <label htmlFor={ids.phone} className="text-sm font-bold text-varsity-navy">
            {t('phone')}
          </label>
          <input ref={phoneRef} id={ids.phone} type="tel" inputMode="tel" autoComplete="tel" value={phone} onChange={(event) => setPhone(event.target.value)} aria-invalid={invalid('phone')} aria-describedby={describedBy('phone', ids.hint)} className={inputClass} />
        </div>
        <div className="flex flex-col gap-1 md:col-span-2">
          <label htmlFor={ids.name} className="text-sm font-bold text-varsity-navy">
            {t('contactName')}
          </label>
          <input ref={nameRef} id={ids.name} type="text" autoComplete="name" maxLength={CONTACT_NAME_MAX_LENGTH} value={contactName} onChange={(event) => setContactName(event.target.value)} aria-invalid={invalid('name')} aria-describedby={describedBy('name', ids.hint)} className={inputClass} />
        </div>
      </div>
      <p id={ids.hint} className="text-sm text-ink-soft">
        {t('contactHint')}
      </p>
      <fieldset className="flex flex-col gap-2">
        <legend className="text-sm font-bold text-varsity-navy">{t('kindLegend')}</legend>
        {KINDS.map((value) => (
          <label key={value} className="flex min-h-11 items-start gap-2 text-sm text-ink">
            <input
              type="radio"
              name={ids.kind}
              value={value}
              checked={kind === value}
              onChange={() => {
                // El aviso del intento anterior era de otro tipo de declaración: no se deja a la vista.
                setKind(value);
                setError(null);
              }}
              className="mt-1 size-5 shrink-0 accent-varsity-navy"
            />
            <span>
              <span className="font-bold text-varsity-navy">{t(`kind.${value}.label`)}</span> {t(`kind.${value}.hint`)}
            </span>
          </label>
        ))}
      </fieldset>
      <div className="mobile-stack grid gap-3 md:grid-cols-2">
        {kind === 'NORMAL' ? null : (
          <div className="flex flex-col gap-1">
            <label htmlFor={ids.previous} className="text-sm font-bold text-varsity-navy">
              {t('previousNumber')}
            </label>
            <input ref={previousRef} id={ids.previous} type="text" inputMode="numeric" maxLength={DECLARATION_NUMBER_LENGTH} value={previous} onChange={(event) => setPrevious(event.target.value)} aria-invalid={invalid('previous')} aria-describedby={describedBy('previous')} className={`${inputClass} font-mono`} />
          </div>
        )}
        <div className="flex flex-col gap-1">
          <label htmlFor={ids.number} className="text-sm font-bold text-varsity-navy">
            {t('ownNumber')}
          </label>
          <input ref={numberRef} id={ids.number} type="text" inputMode="numeric" maxLength={DECLARATION_NUMBER_LENGTH} value={number} onChange={(event) => setNumber(event.target.value)} aria-invalid={invalid('number')} aria-describedby={describedBy('number', `${ids.number}-hint`)} className={`${inputClass} font-mono`} />
          <p id={`${ids.number}-hint`} className="text-sm text-ink-soft">
            {t('ownNumberHint')}
          </p>
        </div>
      </div>
      {kind === 'SUBSTITUTE' ? <p className="rounded-xl border-2 border-amber-600 bg-amber-50 p-3 text-sm font-semibold text-amber-950">{t('substituteWarning')}</p> : null}
      <button type="button" className="tactile-btn self-start" disabled={busy} onClick={() => void download()}>
        <span aria-hidden="true">{'📥 '}</span>
        {busy ? t('downloading') : t('download')}
      </button>
      <div id={ids.error} role="alert" className="text-sm font-semibold text-red-800">
        {error ? t(`errors.${error}`) : ''}
      </div>
      <div role="status" className="flex flex-col gap-1 text-sm text-varsity-navy">
        {outcome ? (
          <>
            <p className="font-bold">{t('result.done', { donors: outcome.donors, total: money(outcome.totalCents), year })}</p>
            <p>{t('result.number', { number: outcome.number })}</p>
            {outcome.excluded > 0 ? <p>{t('result.excluded', { count: outcome.excluded, amount: money(outcome.excludedCents) })}</p> : null}
            {outcome.returned > 0 ? <p>{t('result.returned', { count: outcome.returned, amount: money(outcome.returnedCents) })}</p> : null}
            {outcome.unresolved > 0 ? <p>{t('result.unresolved', { count: outcome.unresolved, amount: money(outcome.unresolvedCents) })}</p> : null}
            {outcome.disputed > 0 ? <p>{t('result.disputed', { count: outcome.disputed, amount: money(outcome.disputedCents) })}</p> : null}
            {/* En una complementaria, el número de donantes es el de la complementaria y lo que no entra, del ejercicio entero (N131 (6)). */}
            {outcome.complementary && outcome.excluded + outcome.returned + outcome.unresolved + outcome.disputed > 0 ? <p>{t('result.complementaryNote')}</p> : null}
          </>
        ) : null}
      </div>
    </section>
  );
}
