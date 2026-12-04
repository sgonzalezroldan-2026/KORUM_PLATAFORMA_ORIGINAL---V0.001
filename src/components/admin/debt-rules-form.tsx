'use client';

import { useLocale, useTranslations } from 'next-intl';
import { useId, useState } from 'react';
import { saveDebtRulesAction } from '@/app/[locale]/(superadmin)/admin/reglas/actions';
import { DEBT_RULE_LIMITS, type DebtRules } from '@/core/finance/entity-debt-rules';
import { formatBps, formatCents, MoneyParseError, parseEurosToCents } from '@/core/finance/money';
import { isLocale } from '@/i18n/routing';
import { useFocusPainted } from '@/lib/use-focus-painted';
import { FIELD, PRIMARY } from './entity-action';
import { toInputText } from './global-rules-model';
import { RulesOutcome, useRulesAction } from './rules-action';

/**
 * Deudas de las entidades con KORUM (Sprint 5.20c, decisión 191), en el motor de reglas: el plazo para pagar, desde cuándo se cobra entera, el importe pequeño que
 * se cobra entero de una vez y el porcentaje de lo que recibe la entidad que se descuenta de cada liquidación en plazo y vencida. Vale al momento para las
 * liquidaciones que se aprueben y para las deudas que nazcan; el plazo de las que ya existen no cambia, pero los días hasta el cobro entero también se les aplican
 * (`fullCollectionAt`). Guardar pide el segundo factor reciente y queda en la auditoría.
 */
type Key = keyof DebtRules;
type Kind = 'days' | 'euros' | 'pct';
const FIELDS: ReadonlyArray<{ key: Key; kind: Kind }> = [
  { key: 'termDays', kind: 'days' },
  { key: 'fullCollectionDays', kind: 'days' },
  { key: 'smallCents', kind: 'euros' },
  { key: 'inTermBps', kind: 'pct' },
  { key: 'overdueBps', kind: 'pct' }
];
const MAX: Readonly<Record<Key, number>> = {
  termDays: DEBT_RULE_LIMITS.termDaysMax,
  fullCollectionDays: DEBT_RULE_LIMITS.fullCollectionDaysMax,
  smallCents: DEBT_RULE_LIMITS.smallCentsMax,
  inTermBps: 10_000,
  overdueBps: 10_000
};
const MIN: Readonly<Record<Key, number>> = { termDays: 1, fullCollectionDays: 2, smallCents: 0, inTermBps: 0, overdueBps: 0 };

export function DebtRulesForm({ current }: { current: DebtRules }) {
  const t = useTranslations('admin.debtRules');
  const currentLocale = useLocale();
  const locale = isLocale(currentLocale) ? currentLocale : 'es';
  const decimal = locale === 'en' ? '.' : ',';
  const id = useId();
  const focusPainted = useFocusPainted();
  const statusId = 'debt-rules-status';
  const action = useRulesAction({ successFocusId: statusId, failureFocusId: `${id}-save` });
  const textsOf = (values: DebtRules) => Object.fromEntries(FIELDS.map(({ key, kind }) => [key, kind === 'days' ? String(values[key]) : toInputText(values[key], decimal)])) as Record<Key, string>;
  const [texts, setTexts] = useState(() => textsOf(current));
  // Al guardar, la página trae lo guardado: los campos se ponen al día sin volver a montar el módulo, para que el foco que vuelve al estado no se pierda.
  const [shown, setShown] = useState(current);
  if (FIELDS.some(({ key }) => shown[key] !== current[key])) {
    setShown(current);
    setTexts(textsOf(current));
  }
  const [showInvalid, setShowInvalid] = useState(false);

  const parse = (key: Key, kind: Kind): number | null => {
    const text = texts[key].trim();
    let value: number;
    if (kind === 'days') {
      if (!/^\d{1,4}$/.test(text)) return null;
      value = Number(text);
    } else {
      try {
        value = parseEurosToCents(text.replace('%', '').replace('€', '').trim(), locale);
      } catch (error) {
        if (error instanceof MoneyParseError) return null;
        throw error;
      }
    }
    return value >= MIN[key] && value <= MAX[key] ? value : null;
  };
  const parsed = Object.fromEntries(FIELDS.map(({ key, kind }) => [key, parse(key, kind)])) as Record<Key, number | null>;
  // Las dos reglas que cruzan campos (las mismas que la base): el cobro entero llega después del plazo y vencida no se descuenta menos que en plazo.
  const crossed: Partial<Record<Key, 'afterTerm' | 'belowInTerm'>> = {};
  if (parsed.termDays !== null && parsed.fullCollectionDays !== null && parsed.fullCollectionDays <= parsed.termDays) crossed.fullCollectionDays = 'afterTerm';
  if (parsed.inTermBps !== null && parsed.overdueBps !== null && parsed.overdueBps < parsed.inTermBps) crossed.overdueBps = 'belowInTerm';
  const invalid = FIELDS.filter(({ key }) => parsed[key] === null || crossed[key] !== undefined).map(({ key }) => key);

  const save = () => {
    if (invalid.length > 0) {
      setShowInvalid(true);
      focusPainted(() => document.getElementById(`${id}-${invalid[0]}`));
      return;
    }
    setShowInvalid(false);
    action.run(() => saveDebtRulesAction({ rules: parsed as DebtRules, expected: current }), () => t('saved'));
  };

  const errorOf = (key: Key, kind: Kind): string => {
    if (crossed[key] === 'afterTerm') return t('errorAfterTerm');
    if (crossed[key] === 'belowInTerm') return t('errorBelowInTerm');
    if (kind === 'days') return t('errorDays', { min: MIN[key], max: MAX[key] });
    if (kind === 'euros') return t('errorEuros', { max: formatCents(MAX[key], locale) });
    return t('errorPct');
  };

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
      <div className="grid gap-4 sm:grid-cols-2">
        {FIELDS.map(({ key, kind }) => {
          const wrong = showInvalid && invalid.includes(key);
          return (
            <div key={key} className="flex flex-col gap-1">
              <label htmlFor={`${id}-${key}`} className="text-sm font-semibold text-ink-soft">
                {t(`fields.${key}.label`)}
              </label>
              <input
                id={`${id}-${key}`}
                type="text"
                inputMode={kind === 'days' ? 'numeric' : 'decimal'}
                value={texts[key]}
                disabled={action.pending}
                aria-invalid={wrong}
                aria-describedby={`${id}-${key}-hint${wrong ? ` ${id}-${key}-error` : ''}`}
                onChange={(event) => setTexts((before) => ({ ...before, [key]: event.target.value }))}
                className={`${FIELD} max-w-xs tabular-nums`}
                autoComplete="off"
                data-testid={`debt-rules-${key}`}
              />
              <p id={`${id}-${key}-hint`} className="text-sm text-ink-soft">
                {t(`fields.${key}.hint`)}
              </p>
              {wrong ? (
                <p id={`${id}-${key}-error`} role="alert" className="text-sm font-semibold text-red-900">
                  {errorOf(key, kind)}
                </p>
              ) : null}
            </div>
          );
        })}
      </div>
      <button id={`${id}-save`} type="button" onClick={save} disabled={action.pending} className={`${PRIMARY} self-start`} data-testid="debt-rules-save">
        {action.pending ? t('saving') : t('save')}
      </button>
      <RulesOutcome outcome={action.outcome} failed={action.failed} />
    </div>
  );
}
