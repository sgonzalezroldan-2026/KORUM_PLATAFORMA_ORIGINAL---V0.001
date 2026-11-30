'use client';

import { useTranslations } from 'next-intl';
import type { KeyboardEvent, RefObject } from 'react';
import { primaryButton, secondaryButton } from '@/components/auth/auth-ui';
import { EXEMPT_REVIEW_DAYS } from '@/core/studio/exempt-review-rules';
import type { TariffTerms } from '@/core/studio/tariff-terms';
import { StudioTariffTerms } from './studio-tariff-terms';

/**
 * Confirmación de «Guardar y publicar» del Estudio (Sprint 4.3), separada de `studio-workbench.tsx` para aligerarlo (Regla 04 §3). En una campaña al 0 % (Sprint
 * 5.18a3) dice que pasa por la revisión de KORUM y pide la casilla del compromiso de quien firma (condiciones para entidades §6.1) antes de dejar enviarla.
 * Siempre enseña las condiciones económicas en euros y pide aceptarlas con su casilla (Sprint 5.18, decisión 87): sin ella no se publica ni se envía, y el botón
 * dice por qué. Con la confirmación abierta, el tabulador no sale de ella (revisión de experiencia del 5.18). Desde el Sprint 5.19 (decisión 150) toda
 * publicación pide además la casilla del compromiso: destinar lo recaudado solo a lo que describe la campaña, el evento o la venta; en una campaña al 0 % es
 * la de siempre, con su destino declarado.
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
  terms: TariffTerms;
  tariffAccepted: boolean;
  onTariffAcceptedChange: (accepted: boolean) => void;
  onConfirm: () => void;
  onCancel: () => void;
}

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

/** El tabulador da la vuelta dentro de la confirmación: del último elemento al primero y al revés. */
function trapTab(event: KeyboardEvent<HTMLDivElement>) {
  if (event.key !== 'Tab') return;
  const focusable = [...event.currentTarget.querySelectorAll<HTMLElement>(FOCUSABLE)];
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (!first || !last) return;
  const active = document.activeElement;
  if (event.shiftKey && (active === first || active === event.currentTarget)) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
  }
}

export function StudioPublishConfirm({ confirmRef, onKeyDown, goal, closesOn, isBudget, reviewNeeded, committed, onCommittedChange, terms, tariffAccepted, onTariffAcceptedChange, onConfirm, onCancel }: StudioPublishConfirmProps) {
  const t = useTranslations('panel.studio');
  const blocked = !tariffAccepted || !committed;
  return (
    <div
      ref={confirmRef}
      tabIndex={-1}
      role="alertdialog"
      aria-labelledby="studio-confirm-title"
      onKeyDown={(event) => {
        trapTab(event);
        onKeyDown(event);
      }}
      className="flex flex-col gap-3 rounded-xl bg-amber-50 p-3 text-amber-950"
    >
      <p id="studio-confirm-title" className="font-bold">
        {t(reviewNeeded ? 'confirm.reviewTitle' : `confirm.title.${terms.kind}`, { goal })}
      </p>
      <p className="text-sm">{reviewNeeded ? t('confirm.reviewBody', { days: EXEMPT_REVIEW_DAYS, date: closesOn }) : t('confirm.body', { date: closesOn })}</p>
      {isBudget ? <p className="text-sm">{t('confirm.refund')}</p> : null}
      <StudioTariffTerms terms={terms} accepted={tariffAccepted} onAcceptedChange={onTariffAcceptedChange} />
      <label className="flex min-h-11 items-start gap-3 rounded-lg bg-white p-2 text-sm font-semibold" data-testid={reviewNeeded ? 'exempt-commitment' : 'purpose-commitment'}>
        <input
          type="checkbox"
          className="korum-check korum-check-start text-varsity-emerald"
          checked={committed}
          onChange={(event) => onCommittedChange(event.target.checked)}
          data-testid={reviewNeeded ? 'exempt-commitment-check' : 'purpose-commitment-check'}
        />
        <span>{reviewNeeded ? t('confirm.commitment') : t(`confirm.purposeCommitment.${terms.kind}`)}</span>
      </label>
      {blocked ? (
        <p id="studio-confirm-hint" className="text-sm font-semibold" data-testid="studio-confirm-hint">
          {t(reviewNeeded ? 'confirm.acceptHintReview' : 'confirm.acceptHint')}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <button type="button" className={`${primaryButton} sm:w-auto`} onClick={onConfirm} disabled={blocked} aria-describedby={blocked ? 'studio-confirm-hint' : undefined} data-testid="studio-confirm-publish">
          {t(reviewNeeded ? 'confirm.sendToReview' : 'confirm.yes')}
        </button>
        <button type="button" className={`${secondaryButton} sm:w-auto`} onClick={onCancel}>
          {t('confirm.no')}
        </button>
      </div>
    </div>
  );
}
