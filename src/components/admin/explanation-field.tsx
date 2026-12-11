'use client';

import { CHARGEBACK_EXPLANATION_MAX } from '@/core/finance/chargeback-review-rules';

/**
 * El campo de la explicación que recibe la entidad (contracargos, revisiones y deudas de la consola): su etiqueta, el texto, la pista y el error ya traducido.
 * Con error, el campo lo anuncia (`aria-invalid`) y lo enlaza junto a la pista.
 */
export function ExplanationField({
  id,
  label,
  value,
  onChange,
  hint,
  error,
  testId
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  hint: string;
  error: string | null;
  testId: string;
}) {
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={`${id}-explanation`} className="font-bold text-varsity-navy">
        {label}
      </label>
      <textarea
        id={`${id}-explanation`}
        className="min-h-28 w-full rounded-xl border-2 border-varsity-navy bg-white p-3 text-base aria-invalid:border-red-700"
        maxLength={CHARGEBACK_EXPLANATION_MAX}
        value={value}
        aria-invalid={error !== null ? true : undefined}
        aria-describedby={`${id}-explanation-hint${error !== null ? ` ${id}-explanation-error` : ''}`}
        onChange={(event) => onChange(event.target.value)}
        data-testid={testId}
      />
      <p id={`${id}-explanation-hint`} className="text-sm text-ink-soft">
        {hint}
      </p>
      {error !== null ? (
        <p id={`${id}-explanation-error`} role="alert" className="text-sm font-semibold text-red-800">
          {error}
        </p>
      ) : null}
    </div>
  );
}
