'use client';

import { useTranslations } from 'next-intl';
import { useId, useState, useTransition } from 'react';
import { withdrawFingerprintConsentAction } from '@/app/[locale]/(public)/[orgSlug]/ideas/actions';
import { FirstLayerLink } from '@/components/legal/first-layer';
import { legalPathOf } from '@/core/legal/legal-catalog';
import { useFocusPainted } from '@/lib/use-focus-painted';

export interface DeviceProtectionNoticeProps {
  /** La persona ya dio el consentimiento antes. */
  granted: boolean;
  /** Casilla de «ayudar a proteger la votación» de esta firma (solo si aún no hay consentimiento). */
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  onWithdrawn: () => void;
}

/**
 * Aviso de la cookie de dispositivo y consentimiento de la huella (skill de antifraude §2; LSSI art. 22.2 y RGPD art. 7). La cookie propia es
 * necesaria para firmar y se explica; la huella del navegador es **opcional**, empieza desmarcada y se puede retirar aquí mismo con un clic.
 * Sin consentimiento, la votación funciona igual con las otras dos señales. Los textos son los de la primera capa (primeras capas §5): la cookie dice que dura
 * 13 meses y enlaza con la política de cookies (`L-004`); la casilla dice que el código se guarda 12 meses y enlaza con la política de privacidad (`L-005`), y va
 * precedida de una frase llana (`R-41`).
 */
export function DeviceProtectionNotice({ granted, checked, onCheckedChange, onWithdrawn }: DeviceProtectionNoticeProps) {
  const focusPainted = useFocusPainted();
  const t = useTranslations('portal.ideas.protection');
  const checkboxId = useId();
  const [withdrawn, setWithdrawn] = useState(false);
  const [pending, startTransition] = useTransition();

  function withdraw() {
    startTransition(async () => {
      const result = await withdrawFingerprintConsentAction();
      if (result === 'WITHDRAWN') {
        setWithdrawn(true);
        onWithdrawn();
        // El botón de retirar desaparece: el foco pasa a la casilla, que vuelve desmarcada (WCAG 2.4.3).
        focusPainted(() => document.getElementById(checkboxId));
      }
    });
  }

  return (
    <section aria-labelledby={`${checkboxId}-title`} className="rounded-2xl border border-sky-200 bg-sky-50 p-4 text-sm text-ink">
      <h2 id={`${checkboxId}-title`} className="font-bold text-varsity-navy">
        <span aria-hidden="true">{'🛡️ '}</span>
        {t('title')}
      </h2>
      <p className="mt-1">{t.rich('cookie', { link: (chunks) => <FirstLayerLink href={legalPathOf('cookies')} newTab={t('newTab')}>{chunks}</FirstLayerLink> })}</p>
      {/* Región viva permanente (fuera de las dos ramas): «retirado» solo vale mientras no vuelva a marcar la casilla. */}
      <p role="status" aria-live="polite" className={withdrawn && !checked && !granted ? 'mt-2 font-bold text-emerald-900' : 'sr-only'}>
        {withdrawn && !checked && !granted ? t('withdrawn') : ''}
      </p>
      {granted ? (
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <p className="font-bold text-emerald-900">
            <span aria-hidden="true">{'✅ '}</span>
            {t('granted')}
          </p>
          <button type="button" onClick={withdraw} disabled={pending} aria-busy={pending} className="inline-flex min-h-11 items-center rounded-xl border-2 border-varsity-navy px-4 font-bold text-varsity-navy disabled:opacity-60">
            {t('withdraw')}
          </button>
        </div>
      ) : (
        /* Plegado para no tapar las ideas; se abre al retirar el permiso, para que el foco llegue a la casilla (Sprint 5.24b). */
        <details className="mt-1" open={withdrawn || undefined}>
          <summary className="inline-flex min-h-11 cursor-pointer items-center font-bold text-varsity-navy underline underline-offset-4">{t('moreProtection')}</summary>
          <div className="space-y-1">
            <p>{t('lead')}</p>
            {/* El enlace va fuera de la etiqueta: pulsarlo no marca la casilla. La ayuda queda unida a la casilla con `aria-describedby`. */}
            <label htmlFor={checkboxId} className="flex min-h-11 cursor-pointer items-start gap-3 py-1">
              <input id={checkboxId} type="checkbox" checked={checked} onChange={(event) => onCheckedChange(event.target.checked)} aria-describedby={`${checkboxId}-help`} className="korum-check korum-check-start text-varsity-emerald" />
              <span className="font-bold">{t('checkboxLabel')}</span>
            </label>
            <p id={`${checkboxId}-help`} className="ps-8 text-ink-soft">
              {t.rich('checkboxHelp', { link: (chunks) => <FirstLayerLink href={legalPathOf('privacidad')} newTab={t('newTab')}>{chunks}</FirstLayerLink> })}
            </p>
          </div>
        </details>
      )}
    </section>
  );
}
