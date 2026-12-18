'use client';

import { useTranslations } from 'next-intl';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { setChallengesEnabledAction } from '@/app/[locale]/(dashboard)/panel/[orgSlug]/(gestion)/ajustes/challenges-actions';
import { FormAlert } from '@/components/auth/auth-ui';
import { useApprovalsNotice } from './approvals-notice';

/**
 * Los retos por grupos de toda la entidad, encendidos o apagados (Sprint 5.27a, decisión 266). Los cambia una sola persona firmante. Dice en palabras qué ocurre en cada estado
 * (no solo con el color) y anuncia el resultado.
 */
export function ChallengesSwitch({ orgSlug, enabled, canEdit }: { orgSlug: string; enabled: boolean; canEdit: boolean }) {
  const t = useTranslations('panel.settings.challenges');
  const router = useRouter();
  const notify = useApprovalsNotice();
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const change = () => {
    setError(null);
    startTransition(async () => {
      try {
        const result = await setChallengesEnabledAction(orgSlug, { enabled: !enabled });
        if (result.status === 'ERROR') setError(t(`errors.${result.reason}`));
        else {
          notify(t(result.enabled ? 'savedOn' : 'savedOff'));
          router.refresh();
        }
      } catch {
        setError(t('errors.failed'));
      }
    });
  };

  return (
    <div className="flex flex-col gap-2 rounded-2xl border-2 border-varsity-navy/15 bg-white p-4" data-testid="challenges-switch">
      <p className="font-corp text-base font-extrabold text-varsity-navy" data-testid="challenges-state">
        <span aria-hidden="true">{enabled ? '🏆 ' : '⏸️ '}</span>
        {t(enabled ? 'stateOn' : 'stateOff')}
      </p>
      <p className="max-w-3xl text-sm text-ink-soft">{t(enabled ? 'descriptionOn' : 'descriptionOff')}</p>
      {canEdit ? (
        <button type="button" onClick={change} disabled={pending} className="inline-flex min-h-11 items-center self-start rounded-xl border-2 border-varsity-navy px-4 text-sm font-bold text-varsity-navy disabled:opacity-60" data-testid="challenges-toggle">
          {t(enabled ? 'turnOff' : 'turnOn')}
        </button>
      ) : null}
      {error ? <FormAlert>{error}</FormAlert> : null}
    </div>
  );
}
