'use client';

import { useTranslations } from 'next-intl';
import { useActionState, useEffect, useRef } from 'react';
import { optOutOfRemindersAction, type ReminderOptOutResult } from '@/app/[locale]/(marketing)/recordatorios/baja/actions';

/** El botón de baja. Es un formulario con su acción del servidor, así que funciona también sin JavaScript; hecho, lo dice aquí y el foco va al aviso. */
export function ReminderOptOutForm({ token }: { token: string }) {
  const t = useTranslations('portal.reminderOptOut');
  const [state, formAction, pending] = useActionState<ReminderOptOutResult | null, FormData>(optOutOfRemindersAction, null);
  const resultRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (state) resultRef.current?.focus();
  }, [state]);

  if (state?.status === 'OK') {
    return (
      <div ref={resultRef} tabIndex={-1} role="status" className="flex flex-col gap-2 rounded-2xl border-2 border-varsity-emerald bg-emerald-50 p-4 text-emerald-950" data-testid="reminder-optout-done">
        <p className="font-corp text-xl font-extrabold">{t('done.title')}</p>
        <p>{t('done.text')}</p>
      </div>
    );
  }

  return (
    <form action={formAction} className="flex flex-col gap-3">
      <input type="hidden" name="token" value={token} />
      {state?.status === 'ERROR' ? (
        <div ref={resultRef} tabIndex={-1} role="alert" className="rounded-xl border-2 border-red-700 bg-red-50 p-3 font-semibold text-red-900">
          {t('invalid.description')}
        </div>
      ) : null}
      <button type="submit" disabled={pending} className="tactile-btn w-full rounded-2xl! py-4! font-joy text-base disabled:opacity-60" data-testid="reminder-optout-submit">
        {pending ? t('sending') : t('submit')}
      </button>
    </form>
  );
}
