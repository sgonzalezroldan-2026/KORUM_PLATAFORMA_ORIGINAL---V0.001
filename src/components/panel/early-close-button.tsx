'use client';

import { useTranslations } from 'next-intl';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, useTransition } from 'react';
import { closeCampaignEarlyAction } from '@/app/[locale]/(dashboard)/panel/[orgSlug]/(gestion)/cierre/actions';
import { FormAlert } from '@/components/auth/auth-ui';
import { useToast } from '@/components/ui/toast-provider';
import { useFocusPainted } from '@/lib/use-focus-painted';

/**
 * Cerrar ya una campaña que superó su meta, para liquidarla sin esperar a su fecha (Sprint 5.17b, decisión 68). Basta una persona firmante: no mueve dinero (la
 * liquidación pide después sus firmas). Pide una confirmación que dice lo que pasa, porque no se deshace: desde ese momento no se admite ningún pago. El resultado
 * se anuncia con el aviso global (la tarjeta cambia al recargar); los errores van junto al botón y se anuncian.
 */
export function EarlyCloseButton({ orgSlug, initiativeId, title, onClosed }: { orgSlug: string; initiativeId: number; title: string; onClosed?: () => void }) {
  const t = useTranslations('panel.dashboard.earlyClose');
  const focusPainted = useFocusPainted();
  const router = useRouter();
  const { toast } = useToast();
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [pending, startTransition] = useTransition();
  const confirmRef = useRef<HTMLDivElement>(null);
  const openButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (confirming) confirmRef.current?.focus();
  }, [confirming]);

  const cancel = () => {
    setConfirming(false);
    focusPainted(() => openButton.current);
  };

  const send = () => {
    setError(null);
    startTransition(async () => {
      try {
        const result = await closeCampaignEarlyAction(orgSlug, { initiativeId });
        if (result.status === 'ERROR') {
          setConfirming(false);
          setError(t(`errors.${result.reason}`));
          return;
        }
        // La tarjeta cambia al recargarse (ya no tiene este botón): el aviso es global, así que sigue a la vista.
        setDone(true);
        toast({ tone: 'success', title: t('done') });
        onClosed?.();
        router.refresh();
      } catch {
        setConfirming(false);
        setError(t('errors.UNKNOWN'));
      }
    });
  };

  // Cerrada: el aviso global lo anuncia (una sola vez) y la tarjeta, al recargarse, ya enseña «Liquidar».
  if (done) return null;

  return (
    <div className="flex flex-col gap-2">
      {confirming ? (
        <div ref={confirmRef} tabIndex={-1} role="group" onKeyDown={(event) => { if (event.key === 'Escape' && !pending) cancel(); }} aria-label={t('confirmLabel', { title })} className="flex flex-col gap-3 rounded-xl border-2 border-amber-400 bg-amber-50 p-3 focus:outline-none" data-testid={`early-close-confirm-${initiativeId}`}>
          <p className="text-sm text-amber-950">{t('confirmBody')}</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={send} disabled={pending} className="tactile-btn min-h-11" data-testid={`early-close-yes-${initiativeId}`}>
              {pending ? t('sending') : t('confirm')}
            </button>
            <button type="button" onClick={cancel} disabled={pending} className="inline-flex min-h-11 items-center rounded-xl border-2 border-varsity-navy bg-white px-4 font-bold text-varsity-navy">
              {t('cancel')}
            </button>
          </div>
        </div>
      ) : (
        <button
          ref={openButton}
          type="button"
          onClick={() => setConfirming(true)}
          className="inline-flex min-h-11 w-fit items-center rounded-xl border-2 border-varsity-navy bg-white px-4 font-bold text-varsity-navy hover:bg-patio-cream"
          data-testid={`early-close-${initiativeId}`}
        >
          <span aria-hidden="true">{'🔒 '}</span>
          {t('open', { title })}
        </button>
      )}
      {error ? <FormAlert>{error}</FormAlert> : null}
    </div>
  );
}
