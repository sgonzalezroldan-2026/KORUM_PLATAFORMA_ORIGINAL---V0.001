'use client';

import { useTranslations } from 'next-intl';
import { useEffect, useId, useRef, useState } from 'react';
import type { CheckoutDraft, CheckoutOffer } from './checkout-draft';
import { FieldError } from './checkout-fields';

export type FiscalError = 'taxId' | 'fields' | null;
/** Lo que guarda el navegador del certificado (nunca el NIF). También lo usa el alta de Mi Hucha. */
export type FiscalDraft = Pick<CheckoutDraft, 'wantsCertificate' | 'fullName' | 'provinceCode'>;

const inputClass = 'min-h-11 w-full rounded-xl border-2 border-patio-rule-strong bg-white px-3 font-semibold text-ink aria-invalid:border-red-700';

/**
 * «Quiero mi certificado fiscal» (QA-F04 punto 4): **opcional** y solo si la entidad puede emitir certificado (Ley 49/2002 verificada). Pide lo
 * que necesita el Modelo 182: NIF, apellidos y nombre (en ese orden) y provincia. El NIF no se guarda en el navegador: lo cifra el servidor.
 *
 * En el pago (`collapsed`, Sprint 5.25a, R-02) empieza como un enlace: al pulsarlo se marca la casilla, se abren los campos y el foco va al NIF. Se abre ya si
 * vuelve marcado (un reintento) o si hay que escribir el NIF otra vez.
 */
export function FiscalFields({
  offer,
  draft,
  update,
  taxId,
  onTaxIdChange,
  error,
  askAgain,
  collapsed = false
}: {
  /** `legalName`: el titular, que es quien usa los datos fiscales (primeras capas §1). */
  offer: Pick<CheckoutOffer, 'certificate' | 'provinces' | 'legalName'>;
  draft: FiscalDraft;
  update: (patch: Partial<FiscalDraft>) => void;
  taxId: string;
  onTaxIdChange: (value: string) => void;
  error: FiscalError;
  /** Se vuelve de un pago rechazado con el certificado pedido: el NIF hay que escribirlo otra vez. */
  askAgain: boolean;
  /** Empieza como un enlace «Quiero mi certificado fiscal» (el pago de una donación). */
  collapsed?: boolean;
}) {
  const t = useTranslations('portal.checkout.fiscal');
  const toggleId = useId();
  const hintId = useId();
  const taxIdId = useId();
  const nameId = useId();
  const nameHintId = useId();
  const provinceId = useId();
  const errorId = useId();
  const taxIdRef = useRef<HTMLInputElement>(null);
  const [revealed, setRevealed] = useState(false);
  // Solo al abrirlo desde el enlace: volver a marcar la casilla no se lleva el foco de ella.
  const focusTaxId = useRef(false);
  useEffect(() => {
    if (!focusTaxId.current || !draft.wantsCertificate) return;
    focusTaxId.current = false;
    taxIdRef.current?.focus();
  }, [revealed, draft.wantsCertificate]);
  if (!offer.certificate) return null;

  // Una vez abierto, se queda abierto: desmarcar la casilla no la quita de debajo del foco (WCAG 2.4.3).
  if (collapsed && !revealed && !draft.wantsCertificate && !askAgain) {
    return (
      <button
        type="button"
        onClick={() => {
          focusTaxId.current = true;
          update({ wantsCertificate: true });
          setRevealed(true);
        }}
        aria-expanded="false"
        className="inline-flex min-h-11 items-center gap-1 text-left font-bold text-varsity-navy underline underline-offset-4 hover:text-varsity-emerald"
        data-testid="fiscal-reveal"
      >
        <span aria-hidden="true">{'🧾 '}</span>
        {t('reveal')}
      </button>
    );
  }

  return (
    <div className="space-y-3 rounded-2xl border border-patio-rule-strong bg-white p-3.5">
      <div className="flex items-start gap-3">
        <input
          id={toggleId}
          type="checkbox"
          checked={draft.wantsCertificate}
          onChange={(event) => update({ wantsCertificate: event.target.checked })}
          aria-describedby={hintId}
          className="korum-check korum-check-start text-varsity-navy"
        />
        <div>
          <label htmlFor={toggleId} className="block cursor-pointer font-extrabold text-varsity-navy">
            <span aria-hidden="true">{'🧾 '}</span>
            {t('toggle')}
          </label>
          <p id={hintId} className="text-sm text-ink-soft">
            {t('hint', { holder: offer.legalName })}
          </p>
        </div>
      </div>
      {draft.wantsCertificate ? (
        <div className="space-y-3">
          {askAgain && taxId === '' ? (
            <p role="status" className="rounded-lg bg-amber-50 p-2 text-sm font-bold text-amber-950">
              {t('retryNotice')}
            </p>
          ) : null}
          <div className="space-y-1">
            <label htmlFor={taxIdId} className="block text-sm font-bold text-varsity-navy">
              {t('taxId')}
            </label>
            <input
              ref={taxIdRef}
              id={taxIdId}
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              value={taxId}
              onChange={(event) => onTaxIdChange(event.target.value)}
              aria-invalid={error === 'taxId' || undefined}
              aria-describedby={error === 'taxId' ? errorId : undefined}
              className={`${inputClass} font-mono uppercase`}
            />
          </div>
          <div className="space-y-1">
            <label htmlFor={nameId} className="block text-sm font-bold text-varsity-navy">
              {t('fullName')}
            </label>
            <input
              id={nameId}
              autoComplete="name"
              value={draft.fullName}
              onChange={(event) => update({ fullName: event.target.value })}
              aria-invalid={(error === 'fields' && draft.fullName.trim().length < 3) || undefined}
              aria-describedby={error === 'fields' ? `${nameHintId} ${errorId}` : nameHintId}
              className={inputClass}
            />
            <p id={nameHintId} className="text-sm text-ink-soft">
              {t('fullNameHint')}
            </p>
          </div>
          <div className="space-y-1">
            <label htmlFor={provinceId} className="block text-sm font-bold text-varsity-navy">
              {t('province')}
            </label>
            <select
              id={provinceId}
              value={draft.provinceCode}
              onChange={(event) => update({ provinceCode: event.target.value })}
              aria-invalid={(error === 'fields' && draft.provinceCode === '') || undefined}
              aria-describedby={error === 'fields' ? errorId : undefined}
              className={inputClass}
            >
              <option value="">{t('provincePlaceholder')}</option>
              {offer.provinces.map((province) => (
                <option key={province.code} value={province.code}>
                  {province.name}
                </option>
              ))}
            </select>
          </div>
          <FieldError id={errorId} message={error === 'taxId' ? t('taxIdError') : error === 'fields' ? t('fieldsError') : null} />
        </div>
      ) : null}
    </div>
  );
}
