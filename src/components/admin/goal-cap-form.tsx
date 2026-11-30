'use client';

import { useLocale, useTranslations } from 'next-intl';
import { useId, useState } from 'react';
import { saveOrgGoalCapAction } from '@/app/[locale]/(superadmin)/admin/entidades/actions';
import { saveGlobalGoalCapAction } from '@/app/[locale]/(superadmin)/admin/reglas/actions';
import { MAX_GOAL_CENTS, MIN_GOAL_CAP_CENTS } from '@/core/studio/goal-cap';
import { formatCents, MoneyParseError, parseEurosToCents } from '@/core/finance/money';
import { isLocale } from '@/i18n/routing';
import { ActionOutcome, FIELD, PRIMARY, useEntityAction } from './entity-action';
import { toInputText } from './global-rules-model';
import { focusLater, RulesOutcome, useRulesAction } from './rules-action';
import { useFocusPainted } from '@/lib/use-focus-painted';

export type GoalCapFormProps =
  | { scope: 'GLOBAL'; currentCents: number | null }
  | { scope: 'ORGANIZATION'; organizationId: string; currentCents: number | null; globalCents: number | null };

/**
 * Meta máxima (Sprint 5.18b, decisiones 77 y 146), en el motor de reglas (global) y en la ficha 360º (de una entidad). Vacío es «sin límite» en el global y «sigue
 * el global» en una entidad; el de la entidad manda sobre el global, más alto o más bajo. Solo afecta a lo que se publique desde que se guarda. Guardar pide el
 * segundo factor reciente y queda en la auditoría.
 */
export function GoalCapForm(props: GoalCapFormProps) {
  const t = useTranslations('admin.goalCap');
  const current = useLocale();
  const locale = isLocale(current) ? current : 'es';
  const decimal = locale === 'en' ? '.' : ',';
  const id = useId();
  const focusPainted = useFocusPainted();
  const statusId = `goal-cap-status-${props.scope === 'GLOBAL' ? 'global' : 'organization'}`;
  const rulesAction = useRulesAction({ successFocusId: statusId, failureFocusId: `${id}-save` });
  const entityAction = useEntityAction();
  const pending = props.scope === 'GLOBAL' ? rulesAction.pending : entityAction.pending;
  const textOf = (cents: number | null) => (cents === null ? '' : toInputText(cents, decimal));
  const [text, setText] = useState(() => textOf(props.currentCents));
  // Al guardar, la página trae lo guardado: el campo se pone al día sin volver a montar el módulo, para que el foco que vuelve al estado no se pierda.
  const [shownCents, setShownCents] = useState(props.currentCents);
  if (shownCents !== props.currentCents) {
    setShownCents(props.currentCents);
    setText(textOf(props.currentCents));
  }
  const [showInvalid, setShowInvalid] = useState(false);

  const parsed = ((): { ok: true; cents: number | null } | { ok: false } => {
    if (text.trim() === '') return { ok: true, cents: null };
    try {
      const cents = parseEurosToCents(text, locale);
      return cents >= MIN_GOAL_CAP_CENTS && cents <= MAX_GOAL_CENTS ? { ok: true, cents } : { ok: false };
    } catch (error) {
      if (error instanceof MoneyParseError) return { ok: false };
      throw error;
    }
  })();

  const money = (cents: number) => formatCents(cents, locale);
  const status =
    props.scope === 'GLOBAL'
      ? props.currentCents === null
        ? t('global.none')
        : t('global.current', { amount: money(props.currentCents) })
      : props.currentCents !== null
        ? t('organization.own', { amount: money(props.currentCents) })
        : props.globalCents !== null
          ? t('organization.inherits', { amount: money(props.globalCents) })
          : t('organization.none');

  const save = () => {
    if (!parsed.ok) {
      setShowInvalid(true);
      focusPainted(() => document.getElementById(`${id}-input`));
      return;
    }
    setShowInvalid(false);
    const payload = { maxGoalCents: parsed.cents, expectedCents: props.currentCents };
    const done = parsed.cents === null ? t(props.scope === 'GLOBAL' ? 'global.savedNone' : 'organization.savedNone') : t('saved', { amount: money(parsed.cents) });
    if (props.scope === 'GLOBAL') rulesAction.run(() => saveGlobalGoalCapAction(payload), () => done);
    else entityAction.run(() => saveOrgGoalCapAction({ organizationId: props.organizationId, goalCap: payload }), done, () => focusLater(statusId));
  };

  const wrong = showInvalid && !parsed.ok;
  return (
    <div className="flex flex-col gap-3" data-testid={`goal-cap-${props.scope === 'GLOBAL' ? 'global' : 'organization'}`}>
      <p id={statusId} tabIndex={-1} className="font-semibold text-varsity-navy outline-offset-4" data-testid="goal-cap-status">
        {status}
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
          disabled={pending}
          aria-invalid={wrong}
          aria-describedby={`${id}-hint${wrong ? ` ${id}-error` : ''}`}
          onChange={(event) => setText(event.target.value)}
          className={`${FIELD} max-w-xs tabular-nums`}
          autoComplete="off"
          data-testid="goal-cap-input"
        />
        <p id={`${id}-hint`} className="text-sm text-ink-soft">
          {t(props.scope === 'GLOBAL' ? 'global.hint' : 'organization.hint')}
        </p>
        {wrong ? (
          <p id={`${id}-error`} role="alert" className="text-sm font-semibold text-red-900">
            {t('error', { min: money(MIN_GOAL_CAP_CENTS) })}
          </p>
        ) : null}
      </div>
      <button id={`${id}-save`} type="button" onClick={save} disabled={pending} className={`${PRIMARY} self-start`} data-testid="goal-cap-save">
        {pending ? t('saving') : t('save')}
      </button>
      {props.scope === 'GLOBAL' ? <RulesOutcome outcome={rulesAction.outcome} failed={rulesAction.failed} /> : <ActionOutcome outcome={entityAction.outcome} failed={entityAction.failed} />}
    </div>
  );
}
