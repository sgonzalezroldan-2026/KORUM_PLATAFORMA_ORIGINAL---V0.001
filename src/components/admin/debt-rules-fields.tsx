'use client';

import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { DEBT_RULE_LIMITS, type DebtRules } from '@/core/finance/entity-debt-rules';
import { formatCents, MoneyParseError, parseEurosToCents } from '@/core/finance/money';
import type { Locale } from '@/i18n/routing';
import { FIELD } from './entity-action';
import { toInputText } from './global-rules-model';

/**
 * Los cinco umbrales de las deudas, con su lectura y sus comprobaciones (las mismas que el esquema y la base): los usan el módulo del motor de reglas (Sprint
 * 5.20c) y el de la ficha 360º de cada entidad (Sprint 5.20c2b, decisión 209), que además deja los cinco vacíos para seguir los generales.
 */
export type DebtRuleKey = keyof DebtRules;
type Kind = 'days' | 'euros' | 'pct';

export const DEBT_RULE_FIELDS: ReadonlyArray<{ key: DebtRuleKey; kind: Kind }> = [
  { key: 'termDays', kind: 'days' },
  { key: 'fullCollectionDays', kind: 'days' },
  { key: 'smallCents', kind: 'euros' },
  { key: 'inTermBps', kind: 'pct' },
  { key: 'overdueBps', kind: 'pct' }
];
const MAX: Readonly<Record<DebtRuleKey, number>> = {
  termDays: DEBT_RULE_LIMITS.termDaysMax,
  fullCollectionDays: DEBT_RULE_LIMITS.fullCollectionDaysMax,
  smallCents: DEBT_RULE_LIMITS.smallCentsMax,
  inTermBps: 10_000,
  overdueBps: 10_000
};
const MIN: Readonly<Record<DebtRuleKey, number>> = { termDays: DEBT_RULE_LIMITS.termDaysMin, fullCollectionDays: DEBT_RULE_LIMITS.fullCollectionDaysMin, smallCents: 0, inTermBps: 0, overdueBps: 0 };

type Texts = Record<DebtRuleKey, string>;

export interface DebtRulesFieldsState {
  texts: Texts;
  setText: (key: DebtRuleKey, value: string) => void;
  /** Los cinco campos vacíos (solo tiene sentido donde se puede seguir lo general). */
  empty: boolean;
  /** Los umbrales escritos, o `null` si falta alguno o alguno está mal. */
  rules: DebtRules | null;
  invalid: DebtRuleKey[];
  errorOf: (key: DebtRuleKey) => string;
}

/** Estado de los cinco campos. Si `current` cambia (la página trae lo guardado), los campos se ponen al día sin volver a montar el módulo. */
export function useDebtRulesFields(current: DebtRules | null, locale: Locale): DebtRulesFieldsState {
  const t = useTranslations('admin.debtRules');
  const decimal = locale === 'en' ? '.' : ',';
  const textsOf = (values: DebtRules | null) =>
    Object.fromEntries(DEBT_RULE_FIELDS.map(({ key, kind }) => [key, values === null ? '' : kind === 'days' ? String(values[key]) : toInputText(values[key], decimal)])) as Texts;
  const [texts, setTexts] = useState(() => textsOf(current));
  const [shown, setShown] = useState(current);
  const same = shown === null || current === null ? shown === current : DEBT_RULE_FIELDS.every(({ key }) => shown[key] === current[key]);
  if (!same) {
    setShown(current);
    setTexts(textsOf(current));
  }

  const parse = (key: DebtRuleKey, kind: Kind): number | null => {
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
  const parsed = Object.fromEntries(DEBT_RULE_FIELDS.map(({ key, kind }) => [key, parse(key, kind)])) as Record<DebtRuleKey, number | null>;
  // Las dos reglas que cruzan campos (las mismas que la base): el cobro entero llega después del plazo y vencida no se descuenta menos que en plazo.
  const crossed: Partial<Record<DebtRuleKey, 'afterTerm' | 'belowInTerm'>> = {};
  if (parsed.termDays !== null && parsed.fullCollectionDays !== null && parsed.fullCollectionDays <= parsed.termDays) crossed.fullCollectionDays = 'afterTerm';
  if (parsed.inTermBps !== null && parsed.overdueBps !== null && parsed.overdueBps < parsed.inTermBps) crossed.overdueBps = 'belowInTerm';
  const invalid = DEBT_RULE_FIELDS.filter(({ key }) => parsed[key] === null || crossed[key] !== undefined).map(({ key }) => key);
  const empty = DEBT_RULE_FIELDS.every(({ key }) => texts[key].trim() === '');

  const errorOf = (key: DebtRuleKey): string => {
    if (crossed[key] === 'afterTerm') return t('errorAfterTerm');
    if (crossed[key] === 'belowInTerm') return t('errorBelowInTerm');
    const kind = DEBT_RULE_FIELDS.find((field) => field.key === key)?.kind;
    if (kind === 'days') return t('errorDays', { min: MIN[key], max: MAX[key] });
    if (kind === 'euros') return t('errorEuros', { max: formatCents(MAX[key], locale) });
    return t('errorPct');
  };

  return {
    texts,
    setText: (key, value) => setTexts((before) => ({ ...before, [key]: value })),
    empty,
    rules: invalid.length === 0 ? (parsed as DebtRules) : null,
    invalid,
    errorOf
  };
}

/** Los cinco campos, con su etiqueta, su ayuda y su error. `idPrefix` hace únicos los identificadores; `testIdPrefix`, los de las pruebas. */
export function DebtRulesInputs({ state, idPrefix, testIdPrefix, showInvalid, disabled }: { state: DebtRulesFieldsState; idPrefix: string; testIdPrefix: string; showInvalid: boolean; disabled: boolean }) {
  const t = useTranslations('admin.debtRules');
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      {DEBT_RULE_FIELDS.map(({ key, kind }) => {
        const wrong = showInvalid && state.invalid.includes(key);
        return (
          <div key={key} className="flex flex-col gap-1">
            <label htmlFor={`${idPrefix}-${key}`} className="text-sm font-semibold text-ink-soft">
              {t(`fields.${key}.label`)}
            </label>
            <input
              id={`${idPrefix}-${key}`}
              type="text"
              inputMode={kind === 'days' ? 'numeric' : 'decimal'}
              value={state.texts[key]}
              disabled={disabled}
              aria-invalid={wrong}
              aria-describedby={`${idPrefix}-${key}-hint${wrong ? ` ${idPrefix}-${key}-error` : ''}`}
              onChange={(event) => state.setText(key, event.target.value)}
              className={`${FIELD} max-w-xs tabular-nums`}
              autoComplete="off"
              data-testid={`${testIdPrefix}-${key}`}
            />
            <p id={`${idPrefix}-${key}-hint`} className="text-sm text-ink-soft">
              {t(`fields.${key}.hint`)}
            </p>
            {wrong ? (
              <p id={`${idPrefix}-${key}-error`} role="alert" className="text-sm font-semibold text-red-900">
                {state.errorOf(key)}
              </p>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
