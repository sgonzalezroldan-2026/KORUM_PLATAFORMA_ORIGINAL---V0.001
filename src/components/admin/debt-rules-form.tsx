'use client';

import { useLocale, useTranslations } from 'next-intl';
import { useEffect, useId, useState } from 'react';
import { saveDebtRulesAction } from '@/app/[locale]/(superadmin)/admin/reglas/actions';
import { CHARGEBACK_EXPLANATION_MAX, CHARGEBACK_EXPLANATION_MIN, explanationLength } from '@/core/finance/chargeback-review-rules';
import { debtRulesStricter, type DebtRules } from '@/core/finance/entity-debt-rules';
import { formatBps, formatCents } from '@/core/finance/money';
import { isLocale } from '@/i18n/routing';
import { useFocusPainted } from '@/lib/use-focus-painted';
import { DebtRulesInputs, useDebtRulesFields } from './debt-rules-fields';
import { FIELD, PRIMARY } from './entity-action';
import { RulesOutcome, useRulesAction } from './rules-action';

/**
 * Deudas de las entidades con KORUM (Sprint 5.20c, decisión 191), en el motor de reglas: el plazo para pagar, desde cuándo se cobra entera, el importe pequeño que
 * se cobra entero de una vez y el porcentaje de lo que recibe la entidad que se descuenta de cada liquidación en plazo y vencida. Vale para las entidades sin
 * umbrales propios (Sprint 5.20c2b, decisión 209): al momento para las liquidaciones que se aprueben y, el plazo y el cobro entero, para las deudas que nazcan (las
 * que ya existen conservan los suyos, decisión 199). Guardar pide el segundo factor reciente y queda en la auditoría.
 *
 * Si algún umbral queda más exigente (decisión 210), antes de guardar se dice que las entidades que siguen los generales recibirán un email con los valores y el
 * motivo, y el motivo es obligatorio; si solo mejoran, el motivo es opcional y nadie recibe nada.
 */
export function DebtRulesForm({ current }: { current: DebtRules }) {
  const t = useTranslations('admin.debtRules');
  const currentLocale = useLocale();
  const locale = isLocale(currentLocale) ? currentLocale : 'es';
  const id = useId();
  const focusPainted = useFocusPainted();
  const statusId = 'debt-rules-status';
  const action = useRulesAction({ successFocusId: statusId, failureFocusId: `${id}-save` });
  const fields = useDebtRulesFields(current, locale);
  const [explanation, setExplanation] = useState('');
  const [showInvalid, setShowInvalid] = useState(false);

  const stricter = fields.rules === null ? [] : debtRulesStricter(current, fields.rules);
  const trimmed = explanation.trim();
  const explanationLengthNow = explanationLength(trimmed);
  const explanationFits = explanationLengthNow >= CHARGEBACK_EXPLANATION_MIN && explanationLengthNow <= CHARGEBACK_EXPLANATION_MAX;
  // Obligatorio solo si alguno se endurece; si se escribe sin que haga falta, también tiene que caber.
  const explanationOk = trimmed.length === 0 ? stricter.length === 0 : explanationFits;
  // El servidor rechaza un motivo con datos personales o enlaces, o lo pide si otra persona endureció antes (`fields: ['explanation']`): se dice junto al campo.
  const serverExplanationError = action.outcome?.status === 'REJECTED' && action.outcome.fields.includes('explanation');
  useEffect(() => {
    // Solo cuando la acción ha terminado: mientras tanto el campo está deshabilitado y no recibe el foco.
    if (serverExplanationError && !action.pending) focusPainted(() => document.getElementById(`${id}-explanation`));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [action.outcome, action.pending]);

  const save = () => {
    if (fields.rules === null || !explanationOk) {
      setShowInvalid(true);
      focusPainted(() => document.getElementById(fields.rules === null ? `${id}-${fields.invalid[0] ?? 'termDays'}` : `${id}-explanation`));
      return;
    }
    setShowInvalid(false);
    const rules = fields.rules;
    action.run(
      () => saveDebtRulesAction({ rules, expected: current, ...(trimmed.length > 0 ? { explanation } : {}) }),
      () => t('saved'),
      () => setExplanation('')
    );
  };

  const explanationWrong = (showInvalid && !explanationOk) || serverExplanationError;
  const explanationRejected = serverExplanationError && explanationFits;
  return (
    <div className="flex flex-col gap-3" data-testid="debt-rules">
      <p id={statusId} tabIndex={-1} className="font-semibold text-varsity-navy outline-offset-4" data-testid="debt-rules-status">
        {t('current', {
          term: current.termDays,
          full: current.fullCollectionDays,
          small: formatCents(current.smallCents, locale),
          inTerm: formatBps(current.inTermBps, locale),
          overdue: formatBps(current.overdueBps, locale)
        })}
      </p>
      <DebtRulesInputs state={fields} idPrefix={id} testIdPrefix="debt-rules" showInvalid={showInvalid} disabled={action.pending} />
      <div className="flex flex-col gap-1">
        <label htmlFor={`${id}-explanation`} className="text-sm font-semibold text-ink-soft">
          {t('explanationLabel')}
        </label>
        <textarea
          id={`${id}-explanation`}
          value={explanation}
          rows={3}
          disabled={action.pending}
          aria-invalid={explanationWrong}
          aria-describedby={`${id}-explanation-hint${explanationWrong ? ` ${id}-explanation-error` : ''}`}
          onChange={(event) => setExplanation(event.target.value)}
          className={`${FIELD} min-h-24 py-2`}
          data-testid="debt-rules-explanation"
        />
        <p id={`${id}-explanation-hint`} className="text-sm text-ink-soft">
          {t('explanationHint', { min: CHARGEBACK_EXPLANATION_MIN, max: CHARGEBACK_EXPLANATION_MAX })}
        </p>
        {explanationWrong ? (
          <p id={`${id}-explanation-error`} role="alert" className="text-sm font-semibold text-red-900" data-testid="debt-rules-explanation-error">
            {explanationRejected ? t('explanationRejected') : t('explanationError', { min: CHARGEBACK_EXPLANATION_MIN, max: CHARGEBACK_EXPLANATION_MAX })}
          </p>
        ) : null}
      </div>
      <p className="text-sm font-semibold text-varsity-navy" aria-live="polite" data-testid="debt-rules-notice">
        {fields.rules === null ? '' : stricter.length > 0 ? t('willNotify', { count: stricter.length }) : t('willNotNotify')}
      </p>
      <button id={`${id}-save`} type="button" onClick={save} disabled={action.pending} className={`${PRIMARY} self-start`} data-testid="debt-rules-save">
        {action.pending ? t('saving') : t('save')}
      </button>
      <RulesOutcome outcome={action.outcome} failed={action.failed} />
    </div>
  );
}
