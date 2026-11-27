'use client';

import { useTranslations } from 'next-intl';
import { useRouter } from 'next/navigation';
import { useEffect, useId, useRef, useState } from 'react';
import { cancelEntityExitAction, requestEntityExitAction, type ExitActionResult } from '@/app/[locale]/(dashboard)/panel/[orgSlug]/(gestion)/ajustes/exit-actions';
import { FormAlert } from '@/components/auth/auth-ui';
import { useApprovalsNotice } from './approvals-notice';
import { useFreshCode } from './use-fresh-code';

/**
 * Dejar KORUM (Sprint 5.10d, decisiones 55 y 98; condiciones para entidades §15.1 y §15.3). Cualquiera de las personas firmantes la pide, con su código de la app de
 * verificación y marcando que entiende lo que pasa; la otra persona firmante y el email general reciben un aviso. Quien la pidió o la otra persona la anulan
 * mientras no hayan empezado los 30 días de descarga. Un cierre anunciado por KORUM se ve aquí, pero no se anula desde el panel.
 */

export interface ExitSectionState {
  status: 'NONE' | 'NOTICE' | 'WINDING_DOWN' | 'DOWNLOAD_WINDOW';
  origin: 'ENTITY' | 'KORUM_CLOSURE' | null;
  cancellable: boolean;
  /** La entidad está suspendida entera: pedir la baja no la levanta y lo que está en marcha sigue parado (condiciones §15.2, decisión 104). */
  suspended?: boolean;
  /** Fecha ya escrita en el idioma de la página (hasta cuándo se descargan los datos). */
  downloadEndsLabel: string | null;
}

const ERROR_KEYS = ['REAUTH_REQUIRED', 'FORBIDDEN', 'ALREADY_REQUESTED', 'TOO_LATE', 'NOT_CANCELLABLE', 'NOT_FOUND'] as const;

export function EntityExitSection({ orgSlug, state, canAct, email }: { orgSlug: string; state: ExitSectionState; canAct: boolean; email: string }) {
  const t = useTranslations('panel.settings.exit');
  const router = useRouter();
  const notify = useApprovalsNotice();
  const { run, dialog } = useFreshCode<ExitActionResult>(email);
  const id = useId();
  const [open, setOpen] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const introRef = useRef<HTMLParagraphElement>(null);
  const openRef = useRef<HTMLButtonElement>(null);
  const refocusOpen = useRef(false);
  const mode = state.status === 'NONE' ? 'request' : 'cancel';
  useEffect(() => {
    if (open) introRef.current?.focus();
    else if (refocusOpen.current) {
      refocusOpen.current = false;
      openRef.current?.focus();
    }
  }, [open]);

  function close(returnFocus: boolean) {
    refocusOpen.current = returnFocus;
    setOpen(false);
    setConfirmed(false);
    setError(null);
  }

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      const action = mode === 'request' ? requestEntityExitAction : cancelEntityExitAction;
      const result = await run(() => action(orgSlug, { confirm: true }));
      if (result.status === 'OK') {
        notify(t(`done.${mode}`));
        close(false);
        router.refresh();
      } else setError(t(`errors.${(ERROR_KEYS as readonly string[]).includes(result.reason) ? result.reason : 'generic'}`));
    } catch {
      setError(t('errors.generic'));
    } finally {
      setBusy(false);
    }
  }

  const canChange = canAct && (mode === 'request' || state.cancellable);

  return (
    <section aria-labelledby={`${id}-title`} className="flex flex-col gap-3 rounded-2xl border-2 border-varsity-navy/20 bg-white p-4" data-testid="entity-exit" data-status={state.status}>
      <h3 id={`${id}-title`} className="font-corp text-lg font-extrabold text-varsity-navy">
        {t('title')}
      </h3>
      <p className="font-semibold text-ink" data-testid="entity-exit-current">
        {state.status === 'NONE' ? t('current.NONE') : t(`current.${state.origin === 'KORUM_CLOSURE' ? 'CLOSURE' : 'ENTITY'}.${state.status}`, { date: state.downloadEndsLabel ?? '' })}
      </p>
      {state.status === 'NONE' ? <p className="text-sm text-ink-soft">{t('help')}</p> : null}
      {canChange ? (
        open ? (
          <div className="flex flex-col gap-3 border-t-2 border-varsity-navy/10 pt-3">
            <p ref={introRef} tabIndex={-1} className="text-sm font-semibold text-varsity-navy outline-none focus-visible:ring-2 focus-visible:ring-varsity-gold">
              {t(`${mode}.intro`)}
            </p>
            {mode === 'request' ? (
              <ul className="list-disc space-y-1 pl-5 text-sm text-ink" data-testid="entity-exit-effects">
                {state.suspended ? (
                  <li className="font-semibold" data-testid="entity-exit-suspended">
                    {t('request.effects.suspended')}
                  </li>
                ) : null}
                {(['noNew', 'running', 'download', 'closed', 'kept', 'cancel'] as const).map((effect) => (
                  <li key={effect}>{t(`request.effects.${effect}`)}</li>
                ))}
              </ul>
            ) : null}
            <label className="flex min-h-11 items-start gap-2 text-sm">
              <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} className="korum-check korum-check-start" data-testid="entity-exit-confirm" />
              <span>{t(`${mode}.confirm`)}</span>
            </label>
            {error ? <FormAlert>{error}</FormAlert> : null}
            <div className="flex flex-wrap gap-3">
              <button type="button" disabled={!confirmed || busy} aria-busy={busy} onClick={() => void submit()} className="tactile-btn disabled:opacity-60" data-testid="entity-exit-submit">
                {busy ? t('saving') : t(`${mode}.submit`)}
              </button>
              <button type="button" disabled={busy} onClick={() => close(true)} className="inline-flex min-h-11 items-center rounded-xl border-2 border-varsity-navy bg-white px-4 font-bold text-varsity-navy disabled:opacity-60">
                {t('back')}
              </button>
            </div>
          </div>
        ) : (
          <button ref={openRef} type="button" onClick={() => setOpen(true)} className="inline-flex min-h-11 w-fit items-center rounded-xl border-2 border-varsity-navy bg-white px-4 font-bold text-varsity-navy" data-testid="entity-exit-open">
            {t(`${mode}.open`)}
          </button>
        )
      ) : state.status !== 'NONE' && !state.cancellable ? (
        <p className="text-sm text-ink-soft">{t(state.origin === 'KORUM_CLOSURE' ? 'closureNotCancellable' : 'tooLate')}</p>
      ) : !canAct ? (
        <p className="text-sm text-ink-soft">{t('onlySigners')}</p>
      ) : null}
      {dialog}
    </section>
  );
}
