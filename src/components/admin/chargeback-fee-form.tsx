'use client';

import { useLocale, useTranslations } from 'next-intl';
import { useId, useState } from 'react';
import { saveChargebackFeeAction } from '@/app/[locale]/(superadmin)/admin/reglas/actions';
import { CHARGEBACK_FEE_MAX_CENTS } from '@/core/finance/chargeback-review-rules';
import { formatCents, MoneyParseError, parseEurosToCents } from '@/core/finance/money';
import { isLocale } from '@/i18n/routing';
import { FIELD, PRIMARY } from './entity-action';
import { toInputText } from './global-rules-model';
import { RulesOutcome, useRulesAction } from './rules-action';
import { useFocusPainted } from '@/lib/use-focus-painted';

/**
 * Tasa por contracargo de PAYCOMET (Sprint 5.19b, decisión 72), en el motor de reglas: lo que PAYCOMET cobra por cada contracargo y KORUM asienta como coste.
 * 0 € hasta que PAYCOMET diga su tarifa. Vale para los contracargos que lleguen desde que se guarda. Guardar pide el segundo factor reciente y queda en la auditoría.
 */
export function ChargebackFeeForm({ currentCents }: { currentCents: number }) {
  const t = useTranslations('admin.chargebackFee');
  const current = useLocale();
  const locale = isLocale(current) ? current : 'es';
  const decimal = locale === 'en' ? '.' : ',';
  const id = useId();
  const focusPainted = useFocusPainted();
  const statusId = 'chargeback-fee-status';
  const action = useRulesAction({ successFocusId: statusId, failureFocusId: `${id}-save` });
  const [text, setText] = useState(() => toInputText(currentCents, decimal));
  // Al guardar, la página trae lo guardado: el campo se pone al día sin volver a montar el módulo, para que el foco que vuelve al estado no se pierda.
  const [shownCents, setShownCents] = useState(currentCents);
  if (shownCents !== currentCents) {
    setShownCents(currentCents);
    setText(toInputText(currentCents, decimal));
  }
  const [showInvalid, setShowInvalid] = useState(false);

  const parsed = ((): number | null => {
    try {
      const cents = parseEurosToCents(text.trim() === '' ? '0' : text, locale);
      return cents >= 0 && cents <= CHARGEBACK_FEE_MAX_CENTS ? cents : null;
    } catch (error) {
      if (error instanceof MoneyParseError) return null;
      throw error;
    }
  })();

  const money = (cents: number) => formatCents(cents, locale);
  const save = () => {
    if (parsed === null) {
      setShowInvalid(true);
      focusPainted(() => document.getElementById(`${id}-input`));
      return;
    }
    setShowInvalid(false);
    action.run(() => saveChargebackFeeAction({ feeCents: parsed, expectedCents: currentCents }), () => t('saved', { amount: money(parsed) }));
  };

  const wrong = showInvalid && parsed === null;
  return (
    <div className="flex flex-col gap-3" data-testid="chargeback-fee">
      <p id={statusId} tabIndex={-1} className="font-semibold text-varsity-navy outline-offset-4" data-testid="chargeback-fee-status">
        {currentCents === 0 ? t('none') : t('current', { amount: money(currentCents) })}
      </p>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${id}-input`} className="text-sm font-semibold text-ink-soft">
          {t('label')}
        </label>
        <input
          id={`${id}-input`}
          type="text"
          inputMode="decimal"
          value={text}
          disabled={action.pending}
          aria-invalid={wrong}
          aria-describedby={`${id}-hint${wrong ? ` ${id}-error` : ''}`}
          onChange={(event) => setText(event.target.value)}
          className={`${FIELD} max-w-xs tabular-nums`}
          autoComplete="off"
          data-testid="chargeback-fee-input"
        />
        <p id={`${id}-hint`} className="text-sm text-ink-soft">
          {t('fieldHint')}
        </p>
        {wrong ? (
          <p id={`${id}-error`} role="alert" className="text-sm font-semibold text-red-900">
            {t('error', { max: money(CHARGEBACK_FEE_MAX_CENTS) })}
          </p>
        ) : null}
      </div>
      <button id={`${id}-save`} type="button" onClick={save} disabled={action.pending} className={`${PRIMARY} self-start`} data-testid="chargeback-fee-save">
        {action.pending ? t('saving') : t('save')}
      </button>
      <RulesOutcome outcome={action.outcome} failed={action.failed} />
    </div>
  );
}
