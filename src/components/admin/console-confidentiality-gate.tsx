'use client';

import { useTranslations } from 'next-intl';
import { useRouter } from '@/i18n/navigation';
import { useEffect, useId, useRef, useState, useTransition } from 'react';
import { acceptConsoleConfidentialityAction } from '@/app/[locale]/(superadmin)/admin/confidentiality-actions';
import { FormAlert } from '@/components/auth/auth-ui';
import { PRIMARY } from './entity-action';

const POINTS = ['purpose', 'minimum', 'noCopies', 'noSharing', 'incidents', 'after'] as const;

/**
 * Compromiso de confidencialidad de la consola (decisión 94, `L-059`): sustituye a la consola hasta que la persona lo acepta. Una casilla obligatoria y un botón; al
 * aceptar, la página se vuelve a pedir y la consola aparece. El título recibe el foco al llegar (WCAG 2.4.3).
 */
export function ConsoleConfidentialityGate({ version }: { version: string }) {
  const t = useTranslations('admin.confidentiality');
  const router = useRouter();
  const [checked, setChecked] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const heading = useRef<HTMLHeadingElement>(null);
  const checkboxId = useId();

  useEffect(() => {
    heading.current?.focus();
  }, []);

  const accept = () => {
    if (!checked) return setError(t('required'));
    setError(null);
    startTransition(async () => {
      const result = await acceptConsoleConfidentialityAction().catch(() => null);
      // Aceptado: a la portada de la consola (la página del compromiso ya no tiene nada que enseñar).
      if (result?.status === 'ACCEPTED') router.replace('/admin');
      else setError(t(result?.status === 'FORBIDDEN' ? 'forbidden' : 'failed'));
    });
  };

  return (
    <section aria-labelledby="confidentiality-title" className="mx-auto flex max-w-3xl flex-col gap-4 px-4 py-8" data-testid="console-confidentiality">
      <h1 id="confidentiality-title" ref={heading} tabIndex={-1} className="font-corp text-2xl font-extrabold text-varsity-navy">
        {t('title')}
      </h1>
      <p className="text-ink">{t('intro')}</p>
      <ol className="korum-trust-vault flex list-decimal flex-col gap-2 p-5 ps-10 text-ink">
        {POINTS.map((point) => (
          <li key={point}>{t(`points.${point}`)}</li>
        ))}
      </ol>
      <p className="text-sm text-ink-soft">{t('version', { version })}</p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          accept();
        }}
        className="flex flex-col gap-3"
        noValidate
      >
        <label htmlFor={checkboxId} className="flex min-h-11 cursor-pointer items-start gap-3 py-1">
          <input
            id={checkboxId}
            type="checkbox"
            checked={checked}
            onChange={(event) => setChecked(event.target.checked)}
            aria-invalid={error !== null && !checked ? true : undefined}
            aria-describedby={error ? `${checkboxId}-error` : undefined}
            className="korum-check korum-check-start text-varsity-emerald"
            data-testid="confidentiality-check"
          />
          <span className="font-semibold">{t('checkbox')}</span>
        </label>
        {error ? (
          <div id={`${checkboxId}-error`}>
            <FormAlert>{error}</FormAlert>
          </div>
        ) : null}
        <button type="submit" disabled={pending} aria-busy={pending} className={`${PRIMARY} self-start disabled:opacity-60`} data-testid="confidentiality-accept">
          {pending ? t('accepting') : t('accept')}
        </button>
      </form>
    </section>
  );
}
