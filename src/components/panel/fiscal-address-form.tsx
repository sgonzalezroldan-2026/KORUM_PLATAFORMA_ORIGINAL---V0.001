'use client';

import { useTranslations } from 'next-intl';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { saveFiscalAddressAction } from '@/app/[locale]/(dashboard)/panel/[orgSlug]/(gestion)/ajustes/actions';
import { Field, FormAlert } from '@/components/auth/auth-ui';
import { checkFiscalAddress, FISCAL_ADDRESS_MAX } from '@/core/onboarding/fiscal-address';

/**
 * Domicilio fiscal de la entidad (decisión 183): calle y número, que con el código postal, el municipio y la provincia del alta forman la dirección de la factura de
 * KORUM. Un formulario propio, siempre disponible a las personas firmantes (también con los documentos ya enviados o verificados), con su propio guardado: ningún otro
 * formulario de Ajustes lo escribe, así que no se pisan. Antes de enviar los documentos a revisión es obligatorio y el campo lo dice; después, solo se avisa.
 */
export function FiscalAddressForm({ orgSlug, fiscalAddress, place, canEdit, requiredToSubmit, onSaved }: { orgSlug: string; fiscalAddress: string | null; place: string; canEdit: boolean; requiredToSubmit: boolean; onSaved: (message: string) => void }) {
  const t = useTranslations('panel.settings.kyb.fiscalAddress');
  const router = useRouter();
  const [value, setValue] = useState(fiscalAddress ?? '');
  const [problem, setProblem] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);

  // Con un error de campo el foco va al campo: su mensaje está asociado y se lee al llegar.
  useEffect(() => {
    if (problem) formRef.current?.querySelector<HTMLInputElement>('[aria-invalid="true"]')?.focus();
  }, [problem]);

  if (!canEdit) {
    return (
      <div>
        <p className="text-sm font-bold text-varsity-navy">{t('label')}</p>
        <p className="font-semibold">{fiscalAddress ? [fiscalAddress, place].filter(Boolean).join(', ') : t('missing')}</p>
      </div>
    );
  }

  async function submit() {
    const checked = checkFiscalAddress(value);
    if (!checked.ok) {
      setProblem(checked.problem);
      setFormError(null);
      return;
    }
    setBusy(true);
    setProblem(null);
    setFormError(null);
    try {
      const result = await saveFiscalAddressAction(orgSlug, { fiscalAddress: value });
      if (result.status === 'OK') {
        onSaved(t('saved'));
        router.refresh();
      } else if (result.reason === 'INVALID') setProblem('INVALID');
      else setFormError(t(`errors.${result.reason === 'FORBIDDEN' ? 'FORBIDDEN' : 'generic'}`));
    } catch {
      setFormError(t('errors.generic'));
    } finally {
      setBusy(false);
    }
  }

  const missing = !fiscalAddress;
  const hint = [missing && requiredToSubmit ? t('requiredToSubmit') : null, place ? t('hint', { place }) : t('hintNoPlace')].filter(Boolean).join(' ');
  return (
    <form
      ref={formRef}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      className="flex flex-col gap-3"
      data-testid="fiscal-address-form"
      noValidate
    >
      <Field
        label={t('label')}
        hint={hint}
        error={problem ? t(`errors.${problem}`) : null}
        name="fiscalAddress"
        autoComplete="street-address"
        maxLength={FISCAL_ADDRESS_MAX}
        required={requiredToSubmit}
        value={value}
        onChange={(event) => setValue(event.target.value)}
      />
      {formError ? <FormAlert>{formError}</FormAlert> : null}
      <button type="submit" disabled={busy} aria-busy={busy} className="inline-flex min-h-11 items-center self-start rounded-xl border-2 border-varsity-navy px-4 font-bold text-varsity-navy disabled:opacity-60">
        {busy ? t('saving') : t('save')}
      </button>
    </form>
  );
}
