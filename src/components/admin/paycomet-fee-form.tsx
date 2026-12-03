'use client';

import { useLocale, useTranslations } from 'next-intl';
import { useId, useState } from 'react';
import { saveChargebackFeeAction, saveRefundFeeAction } from '@/app/[locale]/(superadmin)/admin/reglas/actions';
import { CHARGEBACK_FEE_MAX_CENTS } from '@/core/finance/chargeback-review-rules';
import { formatCents, MoneyParseError, parseEurosToCents } from '@/core/finance/money';
import { REFUND_FEE_MAX_CENTS } from '@/core/finance/refund-costs';
import { isLocale } from '@/i18n/routing';
import { FIELD, PRIMARY } from './entity-action';
import { toInputText } from './global-rules-model';
import { RulesOutcome, useRulesAction } from './rules-action';
import { useFocusPainted } from '@/lib/use-focus-painted';

/**
 * Lo que PAYCOMET cobra por una operación y KORUM asienta como coste, en el motor de reglas: por cada contracargo (Sprint 5.19b, decisión 72) o por cada
 * devolución confirmada, entera o parcial (Sprint 5.20a3, decisión 175). 0 € hasta que PAYCOMET diga su tarifa. Vale para lo que llegue desde que se guarda.
 * Guardar pide el segundo factor reciente y queda en la auditoría.
 */
const KINDS = {
  chargeback: { namespace: 'admin.chargebackFee', maxCents: CHARGEBACK_FEE_MAX_CENTS, save: saveChargebackFeeAction, testId: 'chargeback-fee' },
  refund: { namespace: 'admin.refundFee', maxCents: REFUND_FEE_MAX_CENTS, save: saveRefundFeeAction, testId: 'refund-fee' }
} as const;

export type PaycometFeeKind = keyof typeof KINDS;

export function PaycometFeeForm({ kind, currentCents }: { kind: PaycometFeeKind; currentCents: number }) {
  const { namespace, maxCents, save: saveAction, testId } = KINDS[kind];
  const t = useTranslations(namespace);
  const current = useLocale();
  const locale = isLocale(current) ? current : 'es';
  const decimal = locale === 'en' ? '.' : ',';
  const id = useId();
  const focusPainted = useFocusPainted();
  const statusId = `${testId}-status`;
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
      return cents >= 0 && cents <= maxCents ? cents : null;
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
    action.run(() => saveAction({ feeCents: parsed, expectedCents: currentCents }), () => t('saved', { amount: money(parsed) }));
  };

  const wrong = showInvalid && parsed === null;
  return (
    <div className="flex flex-col gap-3" data-testid={testId}>
      <p id={statusId} tabIndex={-1} className="font-semibold text-varsity-navy outline-offset-4" data-testid={`${testId}-status`}>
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
          data-testid={`${testId}-input`}
        />
        <p id={`${id}-hint`} className="text-sm text-ink-soft">
          {t('fieldHint')}
        </p>
        {wrong ? (
          <p id={`${id}-error`} role="alert" className="text-sm font-semibold text-red-900">
            {t('error', { max: money(maxCents) })}
          </p>
        ) : null}
      </div>
      <button id={`${id}-save`} type="button" onClick={save} disabled={action.pending} className={`${PRIMARY} self-start`} data-testid={`${testId}-save`}>
        {action.pending ? t('saving') : t('save')}
      </button>
      <RulesOutcome outcome={action.outcome} failed={action.failed} />
    </div>
  );
}
