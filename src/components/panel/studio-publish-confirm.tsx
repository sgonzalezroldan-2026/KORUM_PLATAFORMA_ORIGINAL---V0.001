'use client';

import { useTranslations } from 'next-intl';
import type { KeyboardEvent, RefObject } from 'react';
import { primaryButton, secondaryButton } from '@/components/auth/auth-ui';
import { EXEMPT_REVIEW_DAYS } from '@/core/studio/exempt-review-rules';

/**
 * Confirmación de «Guardar y publicar» del Estudio (Sprint 4.3), separada de `studio-workbench.tsx` para aligerarlo (Regla 04 §3). En una campaña al 0 % (Sprint
 * 5.18a3) dice que pasa por la revisión de KORUM y pide la casilla del compromiso de quien firma (condiciones para entidades §6.1) antes de dejar enviarla.
 */
export interface StudioPublishConfirmProps {
  confirmRef: RefObject<HTMLDivElement | null>;
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  goal: string;
  /** Fecha de cierre ya formateada en el idioma de la persona. */
  closesOn: string;
  isBudget: boolean;
  reviewNeeded: boolean;
  committed: boolean;
  onCommittedChange: (committed: boolean) => void;
  onConfirm: () => void;
  onCancel: () => void;
}

export function StudioPublishConfirm({ confirmRef, onKeyDown, goal, closesOn, isBudget, reviewNeeded, committed, onCommittedChange, onConfirm, onCancel }: StudioPublishConfirmProps) {
  const t = useTranslations('panel.studio');
  return (
    <div ref={confirmRef} tabIndex={-1} role="alertdialog" aria-labelledby="studio-confirm-title" onKeyDown={onKeyDown} className="flex flex-col gap-3 rounded-xl bg-amber-50 p-3 text-amber-950">
      <p id="studio-confirm-title" className="font-bold">
        {t(reviewNeeded ? 'confirm.reviewTitle' : 'confirm.title', { goal })}
      </p>
      <p className="text-sm">{reviewNeeded ? t('confirm.reviewBody', { days: EXEMPT_REVIEW_DAYS, date: closesOn }) : t('confirm.body', { date: closesOn })}</p>
      {isBudget ? <p className="text-sm">{t('confirm.refund')}</p> : null}
      {reviewNeeded ? (
        <label className="flex min-h-11 items-start gap-3 rounded-lg bg-white p-2 text-sm font-semibold" data-testid="exempt-commitment">
          <input type="checkbox" className="korum-check korum-check-start text-varsity-emerald" checked={committed} onChange={(event) => onCommittedChange(event.target.checked)} data-testid="exempt-commitment-check" />
          <span>{t('confirm.commitment')}</span>
        </label>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <button type="button" className={`${primaryButton} sm:w-auto`} onClick={onConfirm} disabled={reviewNeeded && !committed} data-testid="studio-confirm-publish">
          {t(reviewNeeded ? 'confirm.sendToReview' : 'confirm.yes')}
        </button>
        <button type="button" className={`${secondaryButton} sm:w-auto`} onClick={onCancel}>
          {t('confirm.no')}
        </button>
      </div>
    </div>
  );
}
