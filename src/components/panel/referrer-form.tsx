'use client';

import { useTranslations } from 'next-intl';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, useTransition, type FormEvent } from 'react';
import { setReferrerAction } from '@/app/[locale]/(dashboard)/panel/[orgSlug]/(gestion)/ajustes/actions';
import { Field, FormAlert, useFocusFirstInvalid } from '@/components/auth/auth-ui';
import { REFERRAL_INPUT_MAX } from '@/core/entity/referral-rules';

/** Los errores que son del código escrito: van en el campo, no en un aviso aparte (Regla 03 §8). */
const CODE_ERRORS: ReadonlySet<string> = new Set(['INVALID_CODE', 'UNKNOWN_CODE', 'OWN_CODE']);

/**
 * Quién os recomendó, en Ajustes (Sprint 5.25c): el campo, solo mientras no se haya publicado nada, y después el nombre. Una vez guardado no se cambia, y se dice
 * antes de guardar. Es la misma pieza antes y después: así lo anotado no desaparece al refrescar la página y el foco se queda en ello.
 */
export function ReferrerForm({ orgSlug, referredBy }: { orgSlug: string; referredBy: string | null }) {
  const t = useTranslations('panel.recommend');
  const router = useRouter();
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [codeError, setCodeError] = useState<string | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const focusFirstInvalid = useFocusFirstInvalid();
  const [done, setDone] = useState<string | null>(null);
  const doneRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (done) doneRef.current?.focus();
  }, [done]);
  const [pending, startTransition] = useTransition();

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    setCodeError(null);
    startTransition(async () => {
      try {
        const result = await setReferrerAction(orgSlug, code);
        if (result.status === 'ERROR') {
          if (!CODE_ERRORS.has(result.reason)) return setError(t(`referrer.errors.${result.reason}`));
          setCodeError(t(`referrer.errors.${result.reason}`));
          return focusFirstInvalid(formRef.current);
        }
        setDone(t('referrer.saved', { name: result.name }));
        router.refresh();
      } catch {
        setError(t('referrer.errors.FAILED'));
      }
    });
  };

  const recorded = done ?? (referredBy ? t('referredBy', { name: referredBy }) : null);
  if (recorded) {
    return (
      <p ref={doneRef} tabIndex={-1} className="text-sm font-semibold text-varsity-navy" data-testid="referred-by">
        {recorded}
      </p>
    );
  }

  return (
    <form ref={formRef} onSubmit={submit} className="flex flex-col gap-3" data-testid="referrer-form" noValidate>
      <Field label={t('referrer.label')} hint={t('referrer.hint')} error={codeError} value={code} onChange={(event) => setCode(event.target.value)} maxLength={REFERRAL_INPUT_MAX} autoCapitalize="characters" autoComplete="off" spellCheck={false} required />
      {error ? <FormAlert>{error}</FormAlert> : null}
      <button type="submit" disabled={pending || code.trim() === ''} className="inline-flex min-h-11 items-center justify-center self-start rounded-xl border-2 border-varsity-navy px-4 font-extrabold text-varsity-navy disabled:opacity-60">
        {t('referrer.submit')}
      </button>
    </form>
  );
}
