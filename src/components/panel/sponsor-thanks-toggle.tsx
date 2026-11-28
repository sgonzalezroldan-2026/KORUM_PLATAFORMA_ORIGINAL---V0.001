'use client';

import { useTranslations } from 'next-intl';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { setSponsorThanksHiddenAction } from '@/app/[locale]/(dashboard)/panel/[orgSlug]/(gestion)/ajustes/sponsor-actions';
import { FormAlert } from '@/components/auth/auth-ui';
import { useApprovalsNotice } from './approvals-notice';

/**
 * Quitar (o volver a poner) el nombre de un comercio que dona de «Gracias a…» (Sprint 5.16b, auditoría de seguridad H3): por ejemplo, porque lo pide el
 * comercio o porque el nombre no es adecuado. Lo hace una persona firmante, queda en el registro de actividad y vale para todas sus donaciones (por su NIF).
 * Quitarlo se puede también con la entidad suspendida (es retirar un texto); volver a ponerlo, no.
 */
export function SponsorThanksToggle({ orgSlug, sponsorId, hidden, canShow }: { orgSlug: string; sponsorId: number; hidden: boolean; canShow: boolean }) {
  const t = useTranslations('panel.sponsors.thanks');
  const tErrors = useTranslations('panel.settings.sponsors.errors');
  const router = useRouter();
  const announce = useApprovalsNotice();
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  if (hidden && !canShow) return <p className="text-sm text-ink-soft">{t('hidden')}</p>;

  const toggle = () => {
    setError(null);
    startTransition(async () => {
      try {
        const result = await setSponsorThanksHiddenAction(orgSlug, { sponsorId, hidden: !hidden });
        if (result.status === 'ERROR') setError(tErrors(result.reason));
        else {
          announce(t(hidden ? 'shown' : 'hiddenDone'));
          router.refresh();
        }
      } catch {
        setError(tErrors('failed'));
      }
    });
  };

  return (
    <div className="flex flex-col gap-1" data-testid="sponsor-thanks-toggle">
      {hidden ? <p className="text-sm text-ink-soft">{t('hidden')}</p> : null}
      <button type="button" onClick={toggle} disabled={pending} className="inline-flex min-h-11 items-center self-start rounded-xl border-2 border-varsity-navy px-4 text-sm font-bold text-varsity-navy disabled:opacity-60">
        {t(hidden ? 'show' : 'hide')}
      </button>
      {error ? <FormAlert>{error}</FormAlert> : null}
    </div>
  );
}
