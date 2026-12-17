'use client';

import { useTranslations } from 'next-intl';
import { useState, useTransition } from 'react';
import { setEntityRemindersAction } from '@/app/[locale]/(dashboard)/panel/[orgSlug]/(gestion)/ajustes/reminder-actions';

/**
 * Recibir o no los recordatorios de KORUM (Sprint 5.25d, `#recordatorios`). Es de la persona que lo mira: solo cambia lo que llega a su email. El estado se dice
 * con texto, no solo con la casilla, y el resultado se anuncia.
 */
export function ReminderPreference({ orgSlug, enabled }: { orgSlug: string; enabled: boolean }) {
  const t = useTranslations('panel.settings.reminders');
  const [on, setOn] = useState(enabled);
  const [message, setMessage] = useState<'saved' | 'failed' | null>(null);
  const [pending, startTransition] = useTransition();

  // La casilla cambia al pulsarla (si esperase al servidor parecería que no responde) y vuelve atrás si no se pudo guardar.
  const change = (next: boolean) => {
    setMessage(null);
    setOn(next);
    startTransition(async () => {
      const result = await setEntityRemindersAction(orgSlug, next).catch(() => null);
      if (result?.status === 'OK') setMessage('saved');
      else {
        setOn(!next);
        setMessage('failed');
      }
    });
  };

  return (
    <div className="flex max-w-3xl flex-col gap-3 rounded-2xl border-2 border-varsity-navy/15 bg-white p-4" data-testid="reminder-preference">
      <label className="flex min-h-11 cursor-pointer items-start gap-3 has-focus-visible:outline-3 has-focus-visible:outline-varsity-gold">
        <input type="checkbox" checked={on} aria-disabled={pending} onChange={(event) => { if (!pending) change(event.target.checked); }} className="korum-check korum-check-start" data-testid="reminder-preference-toggle" />
        <span className="flex flex-col gap-1">
          <span className="font-bold text-varsity-navy">{t('label')}</span>
          <span className="text-sm text-ink-soft">{t('help')}</span>
        </span>
      </label>
      <p role="status" className={message === 'failed' ? 'text-sm font-semibold text-red-800' : 'text-sm font-semibold text-varsity-emerald'}>
        {message === 'saved' ? t(on ? 'savedOn' : 'savedOff') : message === 'failed' ? t('failed') : ''}
      </p>
    </div>
  );
}
