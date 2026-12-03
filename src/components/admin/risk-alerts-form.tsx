'use client';

import { useLocale, useTranslations } from 'next-intl';
import { useId, useState } from 'react';
import { saveRiskThresholdsAction } from '@/app/[locale]/(superadmin)/admin/reglas/actions';
import { formatBps, MoneyParseError, parseEurosToCents } from '@/core/finance/money';
import type { RiskThresholds } from '@/core/finance/refund-costs';
import { isLocale } from '@/i18n/routing';
import { FIELD, PRIMARY } from './entity-action';
import { toInputText } from './global-rules-model';
import { RulesOutcome, useRulesAction } from './rules-action';
import { useFocusPainted } from '@/lib/use-focus-painted';

/**
 * Avisos de riesgo de cada entidad (Sprint 5.20a3, decisiones 176 a 178), en el motor de reglas: el porcentaje de sus cobros de los últimos 90 días y el número
 * mínimo de contracargos, y de devoluciones que provoca la entidad o quien compra, a partir de los que la consola abre su aviso. Solo se ve en la consola, sin email
 * a la entidad, y se cierra solo al bajar del umbral. La tarea diaria lo aplica en su siguiente pasada. Guardar pide el segundo factor reciente y queda en la auditoría.
 */
type Key = keyof RiskThresholds;
const FIELDS: ReadonlyArray<{ key: Key; kind: 'pct' | 'count' }> = [
  { key: 'chargebackAlertBps', kind: 'pct' },
  { key: 'chargebackAlertMin', kind: 'count' },
  { key: 'refundAlertBps', kind: 'pct' },
  { key: 'refundAlertMin', kind: 'count' }
];
const LIMITS = { pct: { min: 1, max: 10_000 }, count: { min: 1, max: 1_000 } } as const;

export function RiskAlertsForm({ current }: { current: RiskThresholds }) {
  const t = useTranslations('admin.riskAlerts');
  const currentLocale = useLocale();
  const locale = isLocale(currentLocale) ? currentLocale : 'es';
  const decimal = locale === 'en' ? '.' : ',';
  const id = useId();
  const focusPainted = useFocusPainted();
  const statusId = 'risk-alerts-status';
  const action = useRulesAction({ successFocusId: statusId, failureFocusId: `${id}-save` });
  const textsOf = (values: RiskThresholds) =>
    Object.fromEntries(FIELDS.map(({ key, kind }) => [key, kind === 'pct' ? toInputText(values[key], decimal) : String(values[key])])) as Record<Key, string>;
  const [texts, setTexts] = useState(() => textsOf(current));
  // Al guardar, la página trae lo guardado: los campos se ponen al día sin volver a montar el módulo, para que el foco que vuelve al estado no se pierda.
  const [shown, setShown] = useState(current);
  if (FIELDS.some(({ key }) => shown[key] !== current[key])) {
    setShown(current);
    setTexts(textsOf(current));
  }
  const [showInvalid, setShowInvalid] = useState(false);

  const parse = (key: Key, kind: 'pct' | 'count'): number | null => {
    const text = texts[key].trim();
    let value: number;
    if (kind === 'count') {
      if (!/^\d{1,4}$/.test(text)) return null;
      value = Number(text);
    } else {
      try {
        value = parseEurosToCents(text.replace('%', ''), locale);
      } catch (error) {
        if (error instanceof MoneyParseError) return null;
        throw error;
      }
    }
    return value >= LIMITS[kind].min && value <= LIMITS[kind].max ? value : null;
  };
  const parsed = Object.fromEntries(FIELDS.map(({ key, kind }) => [key, parse(key, kind)])) as Record<Key, number | null>;
  const invalid = FIELDS.filter(({ key }) => parsed[key] === null).map(({ key }) => key);

  const save = () => {
    if (invalid.length > 0) {
      setShowInvalid(true);
      focusPainted(() => document.getElementById(`${id}-${invalid[0]}`));
      return;
    }
    setShowInvalid(false);
    const thresholds = parsed as RiskThresholds;
    action.run(() => saveRiskThresholdsAction({ thresholds, expected: current }), () => t('saved'));
  };

  const pct = (bps: number) => formatBps(bps, locale);
  return (
    <div className="flex flex-col gap-3" data-testid="risk-alerts">
      <div id={statusId} tabIndex={-1} className="flex flex-col gap-1 font-semibold text-varsity-navy outline-offset-4" data-testid="risk-alerts-status">
        <p>{t('current.chargebacks', { pct: pct(current.chargebackAlertBps), min: current.chargebackAlertMin })}</p>
        <p>{t('current.refunds', { pct: pct(current.refundAlertBps), min: current.refundAlertMin })}</p>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        {FIELDS.map(({ key, kind }) => {
          const wrong = showInvalid && parsed[key] === null;
          return (
            <div key={key} className="flex flex-col gap-1">
              <label htmlFor={`${id}-${key}`} className="text-sm font-semibold text-ink-soft">
                {t(`fields.${key}.label`)}
              </label>
              <input
                id={`${id}-${key}`}
                type="text"
                inputMode={kind === 'pct' ? 'decimal' : 'numeric'}
                value={texts[key]}
                disabled={action.pending}
                aria-invalid={wrong}
                aria-describedby={`${id}-${key}-hint${wrong ? ` ${id}-${key}-error` : ''}`}
                onChange={(event) => setTexts((before) => ({ ...before, [key]: event.target.value }))}
                className={`${FIELD} max-w-xs tabular-nums`}
                autoComplete="off"
                data-testid={`risk-alerts-${key}`}
              />
              <p id={`${id}-${key}-hint`} className="text-sm text-ink-soft">
                {t(`fields.${key}.hint`)}
              </p>
              {wrong ? (
                <p id={`${id}-${key}-error`} role="alert" className="text-sm font-semibold text-red-900">
                  {kind === 'pct' ? t('errorPct', { max: pct(LIMITS.pct.max) }) : t('errorCount', { max: LIMITS.count.max })}
                </p>
              ) : null}
            </div>
          );
        })}
      </div>
      <button id={`${id}-save`} type="button" onClick={save} disabled={action.pending} className={`${PRIMARY} self-start`} data-testid="risk-alerts-save">
        {action.pending ? t('saving') : t('save')}
      </button>
      <RulesOutcome outcome={action.outcome} failed={action.failed} />
    </div>
  );
}
