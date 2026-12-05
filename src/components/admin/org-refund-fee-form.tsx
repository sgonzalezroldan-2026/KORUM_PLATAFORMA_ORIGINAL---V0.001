'use client';

import { useLocale, useTranslations } from 'next-intl';
import { useId, useState } from 'react';
import { saveOrgRefundFeeAction } from '@/app/[locale]/(superadmin)/admin/entidades/actions';
import { REFUND_FEE_MAX_CENTS } from '@/core/finance/refund-costs';
import { formatCents, MoneyParseError, parseEurosToCents } from '@/core/finance/money';
import { isLocale } from '@/i18n/routing';
import { useFocusPainted } from '@/lib/use-focus-painted';
import { ActionOutcome, FIELD, PRIMARY, useEntityAction } from './entity-action';
import { toInputText } from './global-rules-model';
import { focusLater } from './rules-action';

/**
 * Coste por devolución de PAYCOMET propio de una entidad, en su ficha 360º (Sprint 5.20c2b, N56, decisiones 187 y 208): vacío, sigue el del motor de reglas. Vale
 * desde que se guarda en todo lo de la entidad (lo que se asienta en cada devolución, el cargo por las devoluciones que provoca y el aviso de lo que costaría) y
 * avisa por email a quienes firman, como un cambio de tarifas. Guardar pide el segundo factor reciente.
 */
export function OrgRefundFeeForm({ organizationId, ownCents, globalCents }: { organizationId: string; ownCents: number | null; globalCents: number }) {
  const t = useTranslations('admin.refundFeeOwn');
  const current = useLocale();
  const locale = isLocale(current) ? current : 'es';
  const decimal = locale === 'en' ? '.' : ',';
  const id = useId();
  const focusPainted = useFocusPainted();
  const statusId = 'refund-fee-own-status';
  const action = useEntityAction();
  const textOf = (cents: number | null) => (cents === null ? '' : toInputText(cents, decimal));
  const [text, setText] = useState(() => textOf(ownCents));
  // Al guardar, la página trae lo guardado: el campo se pone al día sin volver a montar el módulo, para que el foco que vuelve al estado no se pierda.
  const [shown, setShown] = useState(ownCents);
  if (shown !== ownCents) {
    setShown(ownCents);
    setText(textOf(ownCents));
  }
  const [showInvalid, setShowInvalid] = useState(false);

  const parsed = ((): { ok: true; cents: number | null } | { ok: false } => {
    const trimmed = text.trim();
    if (trimmed === '') return { ok: true, cents: null };
    try {
      const cents = parseEurosToCents(trimmed.replace('€', '').trim(), locale);
      return cents >= 0 && cents <= REFUND_FEE_MAX_CENTS ? { ok: true, cents } : { ok: false };
    } catch (error) {
      if (error instanceof MoneyParseError) return { ok: false };
      throw error;
    }
  })();

  const status = ownCents === null ? t('inherits', { fee: formatCents(globalCents, locale) }) : t('own', { fee: formatCents(ownCents, locale) });

  const save = () => {
    if (!parsed.ok) {
      setShowInvalid(true);
      focusPainted(() => document.getElementById(`${id}-fee`));
      return;
    }
    setShowInvalid(false);
    const done = parsed.cents === null ? t('savedNone') : t('saved', { fee: formatCents(parsed.cents, locale) });
    action.run(() => saveOrgRefundFeeAction({ organizationId, refundFee: { feeCents: parsed.cents, expectedCents: ownCents } }), done, () => focusLater(statusId));
  };

  const wrong = showInvalid && !parsed.ok;
  return (
    <div className="flex flex-col gap-3" data-testid="refund-fee-own">
      <p id={statusId} tabIndex={-1} className="font-semibold text-varsity-navy outline-offset-4" data-testid="refund-fee-own-status">
        {status}
      </p>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${id}-fee`} className="text-sm font-semibold text-ink-soft">
          {t('label')}
        </label>
        <input
          id={`${id}-fee`}
          type="text"
          inputMode="decimal"
          value={text}
          disabled={action.pending}
          aria-invalid={wrong}
          aria-describedby={`${id}-hint${wrong ? ` ${id}-error` : ''}`}
          onChange={(event) => setText(event.target.value)}
          className={`${FIELD} max-w-40 tabular-nums`}
          autoComplete="off"
          data-testid="refund-fee-own-input"
        />
      </div>
      <p id={`${id}-hint`} className="text-sm text-ink-soft">
        {t('hint')}
      </p>
      {wrong ? (
        <p id={`${id}-error`} role="alert" className="text-sm font-semibold text-red-900">
          {t('error', { max: formatCents(REFUND_FEE_MAX_CENTS, locale) })}
        </p>
      ) : null}
      <button type="button" onClick={save} disabled={action.pending} className={`${PRIMARY} self-start`} data-testid="refund-fee-own-save">
        {action.pending ? t('saving') : t('save')}
      </button>
      <ActionOutcome outcome={action.outcome} failed={action.failed} />
    </div>
  );
}
