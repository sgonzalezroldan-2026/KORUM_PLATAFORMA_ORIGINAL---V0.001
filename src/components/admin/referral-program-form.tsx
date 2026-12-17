'use client';

import { useLocale, useTranslations } from 'next-intl';
import { useId, useState } from 'react';
import { saveReferralProgramAction } from '@/app/[locale]/(superadmin)/admin/reglas/actions';
import { REFERRAL_EXEMPT_MAX_CENTS, REFERRAL_EXEMPT_MIN_CENTS, REFERRAL_REWARDS_PER_YEAR_MAX, REFERRAL_REWARDS_PER_YEAR_MIN } from '@/core/entity/referral-reward-rules';
import { formatCents, parseCentsInRange } from '@/core/finance/money';
import { isLocale, type Locale } from '@/i18n/routing';
import { useFocusPainted } from '@/lib/use-focus-painted';
import type { ReferralProgram } from '@/services/admin/referral-program.service';
import { FIELD, PRIMARY } from './entity-action';
import { toInputText } from './global-rules-model';
import { RulesOutcome, useRulesAction } from './rules-action';

/**
 * Programa de recomendación (Sprint 5.25e, decisión 84) en el motor de reglas: encenderlo o apagarlo, el importe exento que recibe la entidad que recomienda y cuántas
 * recomendaciones se le premian por curso. Vale para lo que se decida desde que se guarda; lo ya concedido no cambia. Guardar pide el segundo factor reciente.
 */
export function ReferralProgramForm({ current }: { current: ReferralProgram }) {
  const t = useTranslations('admin.referralProgram');
  const id = useId();
  const focusPainted = useFocusPainted();
  const localeValue = useLocale();
  const locale: Locale = isLocale(localeValue) ? localeValue : 'es';
  const statusId = 'referral-program-status';
  const action = useRulesAction({ successFocusId: statusId, failureFocusId: `${id}-save` });
  const amountOf = (cents: number) => toInputText(cents, locale === 'en' ? '.' : ',');
  const [active, setActive] = useState(current.active);
  const [amountText, setAmountText] = useState(() => amountOf(current.cents));
  const [perYearText, setPerYearText] = useState(String(current.perYear));
  // Al guardar, la página trae lo guardado: los campos se ponen al día sin volver a montar el módulo, para que el foco que vuelve al estado no se pierda.
  const [shown, setShown] = useState(current);
  if (shown !== current) {
    setShown(current);
    setActive(current.active);
    setAmountText(amountOf(current.cents));
    setPerYearText(String(current.perYear));
  }
  const [showInvalid, setShowInvalid] = useState(false);

  const cents = parseCentsInRange(amountText.trim(), locale, REFERRAL_EXEMPT_MIN_CENTS, REFERRAL_EXEMPT_MAX_CENTS);
  const perYear = /^\d{1,3}$/.test(perYearText.trim()) ? Number(perYearText.trim()) : null;
  const perYearOk = perYear !== null && perYear >= REFERRAL_REWARDS_PER_YEAR_MIN && perYear <= REFERRAL_REWARDS_PER_YEAR_MAX;
  const errors = { amount: cents === null, perYear: !perYearOk };
  const limits = { min: formatCents(REFERRAL_EXEMPT_MIN_CENTS, locale), max: formatCents(REFERRAL_EXEMPT_MAX_CENTS, locale), minCount: REFERRAL_REWARDS_PER_YEAR_MIN, maxCount: REFERRAL_REWARDS_PER_YEAR_MAX };

  const status = current.active ? t('statusOn', { amount: formatCents(current.cents, locale), count: current.perYear }) : t('statusOff');

  const save = () => {
    const first = (['amount', 'perYear'] as const).find((field) => errors[field]);
    if (first || cents === null || perYear === null) {
      setShowInvalid(true);
      focusPainted(() => document.getElementById(`${id}-${first ?? 'amount'}`));
      return;
    }
    setShowInvalid(false);
    const program = { active, cents, perYear };
    action.run(() => saveReferralProgramAction({ program, expected: current }), () => t('saved'));
  };

  const wrongAmount = showInvalid && errors.amount;
  const wrongPerYear = showInvalid && errors.perYear;
  return (
    <div className="flex flex-col gap-3" data-testid="referral-program">
      <p id={statusId} tabIndex={-1} className="font-semibold text-varsity-navy outline-offset-4" data-testid="referral-program-status">
        {status}
      </p>
      <label className="flex min-h-11 items-center gap-2 font-semibold text-varsity-navy">
        <input type="checkbox" checked={active} disabled={action.pending} onChange={(event) => setActive(event.target.checked)} className="korum-check korum-check-start" data-testid="referral-program-active" />
        {t('active')}
      </label>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${id}-amount`} className="text-sm font-semibold text-ink-soft">
          {t('amount')}
        </label>
        <input
          id={`${id}-amount`}
          type="text"
          inputMode="decimal"
          value={amountText}
          disabled={action.pending}
          aria-invalid={wrongAmount}
          aria-describedby={`${id}-amount-hint${wrongAmount ? ` ${id}-amount-error` : ''}`}
          onChange={(event) => setAmountText(event.target.value)}
          className={`${FIELD} max-w-xs tabular-nums`}
          autoComplete="off"
          data-testid="referral-program-amount"
        />
        <p id={`${id}-amount-hint`} className="text-sm text-ink-soft">
          {t('amountHint', limits)}
        </p>
        {wrongAmount ? (
          <p id={`${id}-amount-error`} role="alert" className="text-sm font-semibold text-red-900">
            {t('amountError', limits)}
          </p>
        ) : null}
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${id}-perYear`} className="text-sm font-semibold text-ink-soft">
          {t('perYear')}
        </label>
        <input
          id={`${id}-perYear`}
          type="text"
          inputMode="numeric"
          value={perYearText}
          disabled={action.pending}
          aria-invalid={wrongPerYear}
          aria-describedby={`${id}-perYear-hint${wrongPerYear ? ` ${id}-perYear-error` : ''}`}
          onChange={(event) => setPerYearText(event.target.value)}
          className={`${FIELD} max-w-xs tabular-nums`}
          autoComplete="off"
          data-testid="referral-program-per-year"
        />
        <p id={`${id}-perYear-hint`} className="text-sm text-ink-soft">
          {t('perYearHint')}
        </p>
        {wrongPerYear ? (
          <p id={`${id}-perYear-error`} role="alert" className="text-sm font-semibold text-red-900">
            {t('perYearError', limits)}
          </p>
        ) : null}
      </div>
      <button id={`${id}-save`} type="button" onClick={save} disabled={action.pending} className={`${PRIMARY} self-start`} data-testid="referral-program-save">
        {action.pending ? t('saving') : t('save')}
      </button>
      <RulesOutcome outcome={action.outcome} failed={action.failed} />
    </div>
  );
}
