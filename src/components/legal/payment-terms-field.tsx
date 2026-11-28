'use client';

import { useTranslations } from 'next-intl';
import { forwardRef, useId, useRef } from 'react';
import { ConditionsDialog, type ConditionsDialogHandle, type ConditionsFacts } from './conditions-dialog';

/**
 * Casilla obligatoria de las condiciones junto al botón de pago (Sprint 5.15, decisión 48; `docs/legal/primeras-capas.md`): desmarcada al abrir, con «las
 * condiciones» como botón que abre la ventana del resumen y, al lado, «Cómo usamos tus datos», que la abre por el bloque de los datos. Sin marcarla, al pulsar
 * pagar aparece junto a ella «Marca la casilla para continuar» y recibe el foco (quien llama lo pide con la referencia).
 */

const LINK_BUTTON = 'inline font-semibold text-varsity-navy underline underline-offset-4 hover:text-varsity-navy-deep';

export interface PaymentTermsFieldProps {
  facts: ConditionsFacts;
  checked: boolean;
  onChange: (checked: boolean) => void;
  /** Texto del error («Marca la casilla para continuar» o «las condiciones han cambiado»), o `null`. */
  error: string | null;
}

export const PaymentTermsField = forwardRef<HTMLInputElement, PaymentTermsFieldProps>(function PaymentTermsField({ facts, checked, onChange, error }, ref) {
  const t = useTranslations('portal.terms');
  const checkId = useId();
  const errorId = useId();
  const dialog = useRef<ConditionsDialogHandle>(null);
  const label = facts.kind === 'PLEDGE' ? 'checkboxPledge' : facts.kind === 'DONATION' ? 'checkbox' : facts.kind === 'SPONSOR' ? 'checkboxSponsor' : 'checkboxPurchase';

  return (
    <div className="space-y-1.5" data-testid="payment-terms">
      <div className="flex items-start gap-3">
        <input
          ref={ref}
          id={checkId}
          type="checkbox"
          checked={checked}
          onChange={(event) => onChange(event.target.checked)}
          required
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          className="korum-check korum-check-start"
          data-testid="payment-terms-check"
        />
        <div className="flex flex-wrap items-center gap-x-4 text-sm leading-relaxed text-ink">
          {/* «las condiciones» es un botón dentro de la etiqueta: pulsarlo abre el resumen y no marca la casilla. */}
          <label htmlFor={checkId} className="cursor-pointer">
            {t.rich(label, {
              terms: (chunks) => (
                <button type="button" onClick={() => dialog.current?.open('accept')} className={LINK_BUTTON} data-testid="payment-terms-open">
                  {chunks}
                </button>
              )
            })}
          </label>
          <button type="button" onClick={() => dialog.current?.open('data')} className={`${LINK_BUTTON} inline-flex min-h-11 items-center`} data-testid="payment-terms-data">
            {t(facts.kind === 'SPONSOR' ? 'dataLinkSponsor' : 'dataLink')}
          </button>
        </div>
      </div>
      {error ? (
        <p id={errorId} role="alert" className="text-sm font-bold text-red-800" data-testid="payment-terms-error">
          {error}
        </p>
      ) : null}
      <ConditionsDialog ref={dialog} facts={facts} />
    </div>
  );
});
