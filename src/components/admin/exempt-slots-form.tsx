'use client';

import { useTranslations } from 'next-intl';
import { useId, useState } from 'react';
import { saveOrgExemptSlotsAction } from '@/app/[locale]/(superadmin)/admin/entidades/actions';
import { saveGlobalExemptSlotsAction } from '@/app/[locale]/(superadmin)/admin/reglas/actions';
import { EXEMPT_CAMPAIGNS_PER_YEAR_MAX } from '@/core/studio/exempt-slots';
import { ActionOutcome, FIELD, PRIMARY, useEntityAction } from './entity-action';
import { focusLater, RulesOutcome, useRulesAction } from './rules-action';
import { useFocusPainted } from '@/lib/use-focus-painted';

export type ExemptSlotsFormProps =
  | { scope: 'GLOBAL'; current: number }
  | { scope: 'ORGANIZATION'; organizationId: string; current: number | null; globalCap: number; usedCount: number };

/**
 * Campañas al 0 % por curso (Sprint 5.20a2, decisiones 166 y 169 a 171), en el motor de reglas (global, 3 por defecto) y en la ficha 360º (de una entidad; vacío,
 * sigue el global). La campaña siguiente se publica con la comisión de su tramo. Solo afecta a lo que se envíe a revisión desde que se guarda: lo ya enviado
 * conserva su plaza. Guardar pide el segundo factor reciente y queda en la auditoría.
 */
export function ExemptSlotsForm(props: ExemptSlotsFormProps) {
  const t = useTranslations('admin.exemptSlots');
  const id = useId();
  const focusPainted = useFocusPainted();
  const statusId = `exempt-slots-status-${props.scope === 'GLOBAL' ? 'global' : 'organization'}`;
  const rulesAction = useRulesAction({ successFocusId: statusId, failureFocusId: `${id}-save` });
  const entityAction = useEntityAction();
  const pending = props.scope === 'GLOBAL' ? rulesAction.pending : entityAction.pending;
  const textOf = (value: number | null) => (value === null ? '' : String(value));
  const [text, setText] = useState(() => textOf(props.current));
  // Al guardar, la página trae lo guardado: el campo se pone al día sin volver a montar el módulo, para que el foco que vuelve al estado no se pierda.
  const [shown, setShown] = useState(props.current);
  if (shown !== props.current) {
    setShown(props.current);
    setText(textOf(props.current));
  }
  const [showInvalid, setShowInvalid] = useState(false);

  const parsed = ((): { ok: true; value: number | null } | { ok: false } => {
    const trimmed = text.trim();
    if (trimmed === '') return props.scope === 'GLOBAL' ? { ok: false } : { ok: true, value: null };
    if (!/^\d{1,3}$/.test(trimmed)) return { ok: false };
    const value = Number(trimmed);
    return value <= EXEMPT_CAMPAIGNS_PER_YEAR_MAX ? { ok: true, value } : { ok: false };
  })();

  const status =
    props.scope === 'GLOBAL'
      ? t('global.current', { count: props.current })
      : props.current !== null
        ? t('organization.own', { count: props.current, used: props.usedCount })
        : t('organization.inherits', { count: props.globalCap, used: props.usedCount });

  const save = () => {
    if (!parsed.ok) {
      setShowInvalid(true);
      focusPainted(() => document.getElementById(`${id}-input`));
      return;
    }
    setShowInvalid(false);
    const done = parsed.value === null ? t('organization.savedNone') : t('saved', { count: parsed.value });
    if (props.scope === 'GLOBAL') {
      const cap = parsed.value ?? props.current;
      rulesAction.run(() => saveGlobalExemptSlotsAction({ cap, expected: props.current }), () => done);
    } else {
      entityAction.run(() => saveOrgExemptSlotsAction({ organizationId: props.organizationId, slots: { cap: parsed.value, expected: props.current } }), done, () => focusLater(statusId));
    }
  };

  const wrong = showInvalid && !parsed.ok;
  return (
    <div className="flex flex-col gap-3" data-testid={`exempt-slots-${props.scope === 'GLOBAL' ? 'global' : 'organization'}`}>
      <p id={statusId} tabIndex={-1} className="font-semibold text-varsity-navy outline-offset-4" data-testid="exempt-slots-status">
        {status}
      </p>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${id}-input`} className="text-sm font-semibold text-ink-soft">
          {t('label')}
        </label>
        <input
          id={`${id}-input`}
          type="text"
          inputMode="numeric"
          value={text}
          disabled={pending}
          aria-invalid={wrong}
          aria-describedby={`${id}-hint${wrong ? ` ${id}-error` : ''}`}
          onChange={(event) => setText(event.target.value)}
          className={`${FIELD} max-w-xs tabular-nums`}
          autoComplete="off"
          data-testid="exempt-slots-input"
        />
        <p id={`${id}-hint`} className="text-sm text-ink-soft">
          {t(props.scope === 'GLOBAL' ? 'global.hint' : 'organization.hint')}
        </p>
        {wrong ? (
          <p id={`${id}-error`} role="alert" className="text-sm font-semibold text-red-900">
            {t(props.scope === 'GLOBAL' ? 'global.error' : 'organization.error', { max: EXEMPT_CAMPAIGNS_PER_YEAR_MAX })}
          </p>
        ) : null}
      </div>
      <button id={`${id}-save`} type="button" onClick={save} disabled={pending} className={`${PRIMARY} self-start`} data-testid="exempt-slots-save">
        {pending ? t('saving') : t('save')}
      </button>
      {props.scope === 'GLOBAL' ? <RulesOutcome outcome={rulesAction.outcome} failed={rulesAction.failed} /> : <ActionOutcome outcome={entityAction.outcome} failed={entityAction.failed} />}
    </div>
  );
}
