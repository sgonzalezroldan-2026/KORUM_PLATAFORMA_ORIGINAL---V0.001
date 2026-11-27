'use client';

import { useTranslations } from 'next-intl';
import { useId, useState } from 'react';
import { CONTACT_PHONE_MAX_LENGTH, isValidContactPhone } from '@/core/tax/contact-phone';
import { FIELD, OUTLINE } from './entity-action';

/**
 * Entregar el Modelo 182 de una entidad ya cerrada (Sprint 5.10d, contrato de encargo §14.5): con su copia bloqueada abierta, el Super-Admin descarga el fichero para
 * la reclamación, la autoridad o la propia entidad que lo pide. Usa la misma ruta que el panel; el servidor vuelve a comprobar que la copia está abierta.
 */
export function OrgBlockedModel182({ orgSlug, years }: { orgSlug: string; years: number[] }) {
  const t = useTranslations('admin.org360.standing.blocked.model182');
  const id = useId();
  const [year, setYear] = useState(years[0] ?? new Date().getUTCFullYear() - 1);
  const [phone, setPhone] = useState('');
  const [contact, setContact] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const [fieldErrors, setFieldErrors] = useState<{ contact?: boolean; phone?: boolean }>({});

  async function download() {
    setDone(false);
    const name = contact.trim();
    // La misma regla del teléfono que el servidor y el formulario del panel (auditoría de seguridad del 5.10d, H1).
    const invalid = { contact: name.length < 3 || name.length > 40, phone: !isValidContactPhone(phone) };
    setFieldErrors(invalid);
    if (invalid.contact || invalid.phone) {
      setError(null);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const response = await fetch('/api/panel/modelo-182', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ orgSlug, fiscalYear: year, contactPhone: phone, contactName: name }) });
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as { error?: string };
        setError(['PHONE_INVALID', 'CONTACT_NAME_REQUIRED', 'LEY49_NOT_VERIFIED', 'DECLARANT_INCOMPLETE', 'FORBIDDEN', 'INVALID_INPUT', 'FORMAT'].includes(body.error ?? '') ? body.error! : 'GENERIC');
        return;
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = /filename="([^"]+)"/.exec(response.headers.get('content-disposition') ?? '')?.[1] ?? `modelo182-${year}.txt`;
      document.body.append(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      setDone(true);
    } catch {
      setError('GENERIC');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="flex flex-col gap-2"
      data-testid="standing-blocked-model182"
      onSubmit={(event) => {
        event.preventDefault();
        void download();
      }}
    >
      <label className="flex flex-col gap-1 text-sm font-semibold" htmlFor={`${id}-year`}>
        {t('year')}
        <select id={`${id}-year`} className={FIELD} value={year} onChange={(event) => setYear(Number(event.target.value))}>
          {years.map((value) => (
            <option key={value} value={value}>
              {value}
            </option>
          ))}
        </select>
      </label>
      <label className="flex flex-col gap-1 text-sm font-semibold" htmlFor={`${id}-contact`}>
        {t('contact')}
        <input id={`${id}-contact`} className={FIELD} maxLength={40} value={contact} onChange={(event) => setContact(event.target.value)} aria-invalid={fieldErrors.contact === true} aria-describedby={fieldErrors.contact ? `${id}-contact-error` : undefined} />
      </label>
      {fieldErrors.contact ? (
        <p id={`${id}-contact-error`} role="alert" className="text-sm font-semibold text-red-900">
          {t('errors.CONTACT_NAME_REQUIRED')}
        </p>
      ) : null}
      <label className="flex flex-col gap-1 text-sm font-semibold" htmlFor={`${id}-phone`}>
        {t('phone')}
        <input id={`${id}-phone`} className={FIELD} type="tel" inputMode="numeric" maxLength={CONTACT_PHONE_MAX_LENGTH} value={phone} onChange={(event) => setPhone(event.target.value)} aria-invalid={fieldErrors.phone === true} aria-describedby={fieldErrors.phone ? `${id}-phone-hint ${id}-phone-error` : `${id}-phone-hint`} />
      </label>
      {fieldErrors.phone ? (
        <p id={`${id}-phone-error`} role="alert" className="text-sm font-semibold text-red-900">
          {t('errors.PHONE_INVALID')}
        </p>
      ) : null}
      <p id={`${id}-phone-hint`} className="text-sm text-ink-soft">
        {t('phoneHint')}
      </p>
      {error ? (
        <p role="alert" className="text-sm font-semibold text-red-900">
          {t(`errors.${error}`)}
        </p>
      ) : null}
      {done ? (
        <p role="status" className="text-sm font-semibold text-emerald-900">
          {t('done')}
        </p>
      ) : null}
      <button type="submit" className={`${OUTLINE} w-fit`} disabled={busy} aria-busy={busy}>
        {t('submit')}
      </button>
    </form>
  );
}
