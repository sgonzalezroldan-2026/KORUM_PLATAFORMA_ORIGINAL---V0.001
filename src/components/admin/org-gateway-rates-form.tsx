'use client';

import { useLocale, useTranslations } from 'next-intl';
import { useId, useState } from 'react';
import { saveOrgGatewayRatesAction } from '@/app/[locale]/(superadmin)/admin/entidades/actions';
import { formatBps, formatCents } from '@/core/finance/money';
import { isLocale } from '@/i18n/routing';
import { ActionOutcome, FIELD, PRIMARY, useEntityAction } from './entity-action';
import { fieldDef, parseField, toInputText } from './global-rules-model';
import { focusLater } from './rules-action';
import { useFocusPainted } from '@/lib/use-focus-painted';

type Rates = { pctBps: number; fixedCents: number };

/**
 * Coste de PAYCOMET propio de una entidad, en su ficha 360º (Sprint 5.20a2, decisiones 167 y 172): porcentaje y fijo por cobro, los dos o ninguno (vacíos, sigue el
 * global). Vale en todo lo de la entidad desde que se guarda y avisa por email a quienes firman, como un cambio de tarifas. Guardar pide el segundo factor reciente.
 */
export function OrgGatewayRatesForm({ organizationId, own, global }: { organizationId: string; own: Rates | null; global: Rates }) {
  const t = useTranslations('admin.gatewayRates');
  const current = useLocale();
  const locale = isLocale(current) ? current : 'es';
  const decimal = locale === 'en' ? '.' : ',';
  const id = useId();
  const focusPainted = useFocusPainted();
  const statusId = 'gateway-rates-status';
  const action = useEntityAction();
  const textsOf = (rates: Rates | null) => ({ pct: rates ? toInputText(rates.pctBps, decimal) : '', fixed: rates ? toInputText(rates.fixedCents, decimal) : '' });
  const [texts, setTexts] = useState(() => textsOf(own));
  // Al guardar, la página trae lo guardado: los campos se ponen al día sin volver a montar el módulo, para que el foco que vuelve al estado no se pierda.
  const [shown, setShown] = useState(own);
  if (shown?.pctBps !== own?.pctBps || shown?.fixedCents !== own?.fixedCents) {
    setShown(own);
    setTexts(textsOf(own));
  }
  const [showInvalid, setShowInvalid] = useState(false);

  const parsed = ((): { ok: true; rates: Rates | null } | { ok: false } => {
    const pctText = texts.pct.trim();
    const fixedText = texts.fixed.trim();
    if (pctText === '' && fixedText === '') return { ok: true, rates: null };
    const pctBps = parseField(pctText, fieldDef('gatewayPctBps'), locale);
    const fixedCents = parseField(fixedText, fieldDef('gatewayFixedCents'), locale);
    return pctBps === null || fixedCents === null ? { ok: false } : { ok: true, rates: { pctBps, fixedCents } };
  })();

  const describe = (rates: Rates) => t('rates', { pct: formatBps(rates.pctBps, locale), fixed: formatCents(rates.fixedCents, locale) });
  const status = own ? t('own', { rates: describe(own) }) : t('inherits', { rates: describe(global) });

  const save = () => {
    if (!parsed.ok) {
      setShowInvalid(true);
      focusPainted(() => document.getElementById(`${id}-pct`));
      return;
    }
    setShowInvalid(false);
    const done = parsed.rates === null ? t('savedNone') : t('saved', { rates: describe(parsed.rates) });
    action.run(() => saveOrgGatewayRatesAction({ organizationId, gateway: { rates: parsed.rates, expected: own } }), done, () => focusLater(statusId));
  };

  const wrong = showInvalid && !parsed.ok;
  const describedBy = `${id}-hint${wrong ? ` ${id}-error` : ''}`;
  return (
    <div className="flex flex-col gap-3" data-testid="gateway-rates">
      <p id={statusId} tabIndex={-1} className="font-semibold text-varsity-navy outline-offset-4" data-testid="gateway-rates-status">
        {status}
      </p>
      <div className="flex flex-wrap gap-4">
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-pct`} className="text-sm font-semibold text-ink-soft">
            {t('pctLabel')}
          </label>
          <input
            id={`${id}-pct`}
            type="text"
            inputMode="decimal"
            value={texts.pct}
            disabled={action.pending}
            aria-invalid={wrong}
            aria-describedby={describedBy}
            onChange={(event) => setTexts((before) => ({ ...before, pct: event.target.value }))}
            className={`${FIELD} max-w-40 tabular-nums`}
            autoComplete="off"
            data-testid="gateway-rates-pct"
          />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-fixed`} className="text-sm font-semibold text-ink-soft">
            {t('fixedLabel')}
          </label>
          <input
            id={`${id}-fixed`}
            type="text"
            inputMode="decimal"
            value={texts.fixed}
            disabled={action.pending}
            aria-invalid={wrong}
            aria-describedby={describedBy}
            onChange={(event) => setTexts((before) => ({ ...before, fixed: event.target.value }))}
            className={`${FIELD} max-w-40 tabular-nums`}
            autoComplete="off"
            data-testid="gateway-rates-fixed"
          />
        </div>
      </div>
      <p id={`${id}-hint`} className="text-sm text-ink-soft">
        {t('hint')}
      </p>
      {wrong ? (
        <p id={`${id}-error`} role="alert" className="text-sm font-semibold text-red-900">
          {t('error')}
        </p>
      ) : null}
      <button type="button" onClick={save} disabled={action.pending} className={`${PRIMARY} self-start`} data-testid="gateway-rates-save">
        {action.pending ? t('saving') : t('save')}
      </button>
      <ActionOutcome outcome={action.outcome} failed={action.failed} />
    </div>
  );
}
