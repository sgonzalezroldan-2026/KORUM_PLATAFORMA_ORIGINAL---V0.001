'use client';

import { useLocale, useTranslations } from 'next-intl';
import { useId, useState } from 'react';
import { saveOrgDebtRulesAction } from '@/app/[locale]/(superadmin)/admin/entidades/actions';
import { CHARGEBACK_EXPLANATION_MAX, CHARGEBACK_EXPLANATION_MIN, explanationLength } from '@/core/finance/chargeback-review-rules';
import { debtRulesStricter, type DebtRules } from '@/core/finance/entity-debt-rules';
import { formatBps, formatCents } from '@/core/finance/money';
import { isLocale } from '@/i18n/routing';
import { useFocusPainted } from '@/lib/use-focus-painted';
import { DebtRulesInputs, useDebtRulesFields } from './debt-rules-fields';
import { ActionOutcome, FIELD, PRIMARY, useEntityAction } from './entity-action';
import { focusLater } from './rules-action';

/**
 * Umbrales de las deudas propios de una entidad, en su ficha 360º (Sprint 5.20c2b, decisiones 205 y 209): los cinco o ninguno (vacíos, sigue los generales). Pueden
 * ser más o menos exigentes que los generales, según el riesgo de la entidad y de sus deudas (condiciones para entidades §7.6); el Super-Admin escribe siempre el
 * motivo, que queda en la auditoría. Antes de guardar se dice si alguno queda más exigente que el que se le aplica: entonces la entidad recibe un email con los
 * valores y el motivo. Guardar pide el segundo factor reciente.
 */
export function OrgDebtRulesForm({ organizationId, own, global }: { organizationId: string; own: DebtRules | null; global: DebtRules }) {
  const t = useTranslations('admin.debtRulesOwn');
  const tRules = useTranslations('admin.debtRules');
  const current = useLocale();
  const locale = isLocale(current) ? current : 'es';
  const id = useId();
  const focusPainted = useFocusPainted();
  const statusId = 'debt-rules-own-status';
  const action = useEntityAction();
  const fields = useDebtRulesFields(own, locale);
  const [explanation, setExplanation] = useState('');
  const [showInvalid, setShowInvalid] = useState(false);

  const describe = (rules: DebtRules) =>
    tRules('current', { term: rules.termDays, full: rules.fullCollectionDays, small: formatCents(rules.smallCents, locale), inTerm: formatBps(rules.inTermBps, locale), overdue: formatBps(rules.overdueBps, locale) });
  const applied = own ?? global;
  const next: DebtRules | null = fields.empty ? global : fields.rules;
  const stricter = next === null ? [] : debtRulesStricter(applied, next);
  const explanationLengthNow = explanationLength(explanation.trim());
  const explanationOk = explanationLengthNow >= CHARGEBACK_EXPLANATION_MIN && explanationLengthNow <= CHARGEBACK_EXPLANATION_MAX;
  const fieldsOk = fields.empty || fields.rules !== null;
  // El servidor rechaza un motivo con datos personales o enlaces (`fields: ['explanation']`): se dice junto al campo, no solo arriba.
  const serverExplanationError = action.outcome?.status === 'REJECTED' && action.outcome.fields.includes('explanation');

  const save = () => {
    if (!fieldsOk || !explanationOk) {
      setShowInvalid(true);
      focusPainted(() => document.getElementById(fieldsOk ? `${id}-explanation` : `${id}-${fields.invalid[0] ?? 'termDays'}`));
      return;
    }
    setShowInvalid(false);
    const rules = fields.empty ? null : fields.rules;
    const done = rules === null ? t('savedNone') : t('saved');
    action.run(() => saveOrgDebtRulesAction({ organizationId, debtRules: { rules, expected: own, explanation } }), done, () => {
      setExplanation('');
      focusLater(statusId);
    });
  };

  const explanationWrong = (showInvalid && !explanationOk) || serverExplanationError;
  return (
    <div className="flex flex-col gap-3" data-testid="debt-rules-own">
      <p id={statusId} tabIndex={-1} className="font-semibold text-varsity-navy outline-offset-4" data-testid="debt-rules-own-status">
        {own === null ? t('inherits', { rules: describe(global) }) : t('own', { rules: describe(own) })}
      </p>
      <p className="text-sm text-ink-soft">{t('criteria')}</p>
      <DebtRulesInputs state={fields} idPrefix={id} testIdPrefix="debt-rules-own" showInvalid={showInvalid && !fields.empty} disabled={action.pending} />
      <p className="text-sm text-ink-soft">{t('emptyHint')}</p>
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
          data-testid="debt-rules-own-explanation"
        />
        <p id={`${id}-explanation-hint`} className="text-sm text-ink-soft">
          {t('explanationHint', { min: CHARGEBACK_EXPLANATION_MIN, max: CHARGEBACK_EXPLANATION_MAX })}
        </p>
        {explanationWrong ? (
          <p id={`${id}-explanation-error`} role="alert" className="text-sm font-semibold text-red-900">
            {serverExplanationError ? t('explanationRejected') : t('explanationError', { min: CHARGEBACK_EXPLANATION_MIN, max: CHARGEBACK_EXPLANATION_MAX })}
          </p>
        ) : null}
      </div>
      <p className="text-sm font-semibold text-varsity-navy" aria-live="polite" data-testid="debt-rules-own-notice">
        {next === null ? '' : stricter.length > 0 ? t('willNotify', { count: stricter.length }) : t('willNotNotify')}
      </p>
      <button type="button" onClick={save} disabled={action.pending} className={`${PRIMARY} self-start`} data-testid="debt-rules-own-save">
        {action.pending ? t('saving') : t('save')}
      </button>
      <ActionOutcome outcome={action.outcome} failed={action.failed} />
    </div>
  );
}
