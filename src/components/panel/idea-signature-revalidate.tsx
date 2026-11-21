'use client';

import { useTranslations } from 'next-intl';
import { useId, useRef, useState } from 'react';
import { REVALIDATION_REASONS, type RevalidationReason } from '@/core/ideas/idea-moderation-rules';
import { useFocusPainted } from '@/lib/use-focus-painted';

/**
 * «Dar por buena» una firma en revisión con su motivo (decisión 93, `L-007`): el botón abre un grupo con los cuatro motivos de la lista cerrada y «Confirmar»; sin elegir uno no
 * se puede confirmar. Escape o «Cancelar» lo cierran y el foco vuelve al botón (WCAG 2.4.3).
 */
export function SignatureRevalidate({ signatureId, pending, onConfirm }: { signatureId: number; pending: boolean; onConfirm: (reason: RevalidationReason) => void }) {
  const t = useTranslations('panel.approvals.audit');
  const focusPainted = useFocusPainted();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState<RevalidationReason | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const legendId = useId();
  const name = `revalidate-${signatureId}`;

  const close = () => {
    setOpen(false);
    setReason(null);
    focusPainted(() => opener.current);
  };

  if (!open) {
    return (
      <button
        ref={opener}
        type="button"
        disabled={pending}
        onClick={() => {
          setOpen(true);
          focusPainted(() => document.getElementById(`${name}-${REVALIDATION_REASONS[0]}`));
        }}
        className="min-h-11 rounded-lg border-2 border-varsity-navy bg-white px-3 font-bold text-varsity-navy disabled:opacity-60"
      >
        {t('revalidate')}
      </button>
    );
  }

  return (
    <fieldset
      aria-labelledby={legendId}
      className="flex w-full flex-col gap-1 rounded-lg border-2 border-varsity-navy/20 bg-white p-2 text-ink"
      onKeyDown={(event) => {
        if (event.key === 'Escape') close();
      }}
      data-testid="revalidate-reasons"
    >
      <legend id={legendId} className="px-1 font-bold text-varsity-navy">
        {t('reasonLegend')}
      </legend>
      {REVALIDATION_REASONS.map((value) => (
        <label key={value} className="flex min-h-11 cursor-pointer items-center gap-3">
          <input id={`${name}-${value}`} type="radio" name={name} value={value} checked={reason === value} onChange={() => setReason(value)} className="size-5 shrink-0 accent-varsity-emerald" />
          <span>{t(`reasons.${value}`)}</span>
        </label>
      ))}
      <div className="flex flex-wrap gap-2 pt-1">
        <button type="button" onClick={close} className="min-h-11 rounded-lg border-2 border-varsity-navy bg-white px-3 font-bold text-varsity-navy">
          {t('cancelRevalidate')}
        </button>
        <button
          type="button"
          disabled={pending || reason === null}
          onClick={() => {
            if (reason) onConfirm(reason);
          }}
          className="min-h-11 rounded-lg bg-varsity-navy px-3 font-bold text-varsity-ivory disabled:opacity-60"
          data-testid="revalidate-confirm"
        >
          {t('confirmRevalidate')}
        </button>
      </div>
    </fieldset>
  );
}
