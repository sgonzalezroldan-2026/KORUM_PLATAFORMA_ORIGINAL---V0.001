'use client';

import { useTranslations } from 'next-intl';
import { useActionState, useEffect, useRef } from 'react';
import { optOutOfRenewalEmailsAction, type SponsorLinkResult } from '@/app/[locale]/(public)/[orgSlug]/comercios/baja/actions';
import { refundDuplicateRenewalAction } from '@/app/[locale]/(public)/[orgSlug]/comercios/renovar/devolver/actions';

/**
 * Botón de los dos enlaces del comercio (Sprint 5.16c): darse de baja de los emails de renovación y recuperar una renovación pagada dos veces. Hace falta pulsarlo:
 * abrir el enlace no cambia nada (un lector de correo que abre los enlaces por su cuenta no da de baja ni devuelve). Es un formulario con su acción del servidor, así
 * que funciona también sin JavaScript (LSSI art. 21.2: un procedimiento sencillo). Hecho, lo dice aquí mismo y el foco va al aviso; los errores se anuncian y reciben
 * el foco.
 */
export function SponsorLinkForm({ kind, orgSlug, token }: { kind: 'optOut' | 'duplicate'; orgSlug: string; token: string }) {
  const t = useTranslations(kind === 'optOut' ? 'portal.sponsorOptOut' : 'portal.sponsorDuplicate');
  const [state, formAction, pending] = useActionState<SponsorLinkResult | null, FormData>(kind === 'optOut' ? optOutOfRenewalEmailsAction : refundDuplicateRenewalAction, null);
  const doneRef = useRef<HTMLDivElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    if (state?.status === 'OK') doneRef.current?.focus();
    else if (state?.status === 'ERROR') errorRef.current?.focus();
  }, [state]);

  if (state?.status === 'OK') {
    return (
      <div ref={doneRef} tabIndex={-1} role="status" className="flex flex-col gap-2 rounded-2xl border-2 border-varsity-emerald bg-emerald-50 p-4 text-emerald-950" data-testid={`sponsor-${kind}-done`}>
        <p className="font-corp text-xl font-extrabold">{t('done.title')}</p>
        <p>{t('done.text')}</p>
      </div>
    );
  }

  return (
    <form action={formAction} className="flex flex-col gap-3">
      <input type="hidden" name="orgSlug" value={orgSlug} />
      <input type="hidden" name="token" value={token} />
      {state?.status === 'ERROR' ? (
        <p ref={errorRef} tabIndex={-1} role="alert" className="rounded-xl border-2 border-red-700 bg-red-50 p-3 font-semibold text-red-900">
          {t(`errors.${state.reason}`)}
        </p>
      ) : null}
      <button type="submit" disabled={pending} className="tactile-btn w-full rounded-2xl! py-4! font-joy text-base disabled:opacity-60" data-testid={`sponsor-${kind}-submit`}>
        {pending ? t('sending') : t('submit')}
      </button>
    </form>
  );
}
