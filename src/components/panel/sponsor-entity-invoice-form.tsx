'use client';

import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { useRouter } from 'next/navigation';
import { useId, useState } from 'react';
import { FormAlert } from '@/components/auth/auth-ui';
import { formatCents } from '@/core/finance/money';
import { useApprovalsNotice } from './approvals-notice';
import type { ModerationSponsorView } from '@/services/panel/sponsor-moderation-data';

/** Errores de la ruta que tienen su propio texto; cualquier otro se dice de forma genérica. */
const KNOWN_ERRORS = ['TOO_LARGE', 'NOT_INVOICEABLE', 'RATE_LIMITED', 'FORBIDDEN', 'NOT_FOUND', 'FILE_TYPE_NOT_ALLOWED', 'FILE_UNRECOGNIZED_TYPE', 'FILE_MIME_MISMATCH', 'FILE_EXTENSION_MISMATCH', 'FILE_TOO_LARGE'];

/**
 * Factura de la entidad a un comercio en publicidad (Sprint 5.16c, decisión 120). La entidad emite su factura del patrocinio (con su IVA, que el comercio ya pagó) y la
 * sube aquí en PDF; el comercio recibe un email para descargarla. Pendiente, lo dice en ámbar con el IVA que lleva; subida, la fecha y el enlace para abrirla. Una nueva
 * sustituye a la que se ve (la entidad corrige con otra factura). No retiene ningún dinero.
 */
export function SponsorEntityInvoiceForm({ orgSlug, sponsor, maxBytes }: { orgSlug: string; sponsor: ModerationSponsorView & { entityInvoice: NonNullable<ModerationSponsorView['entityInvoice']> }; maxBytes: number }) {
  const t = useTranslations('panel.sponsors.entityInvoice');
  const format = useFormatter();
  const locale = useLocale();
  const router = useRouter();
  const announce = useApprovalsNotice();
  const ids = { file: useId(), help: useId() };
  const [feedback, setFeedback] = useState<{ tone: 'success' | 'error'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const max = Math.floor(maxBytes / (1024 * 1024));
  const uploadedAt = sponsor.entityInvoice.uploadedAt;
  const openUrl = `/api/panel/comercios/factura?${new URLSearchParams({ orgSlug, sponsorId: String(sponsor.id) }).toString()}`;

  async function submit(form: HTMLFormElement) {
    const data = new FormData(form);
    const file = data.get('file');
    if (!(file instanceof File) || file.size === 0) return setFeedback({ tone: 'error', text: t('errors.noFile') });
    if (file.size > maxBytes) return setFeedback({ tone: 'error', text: t('errors.TOO_LARGE', { max }) });
    data.set('orgSlug', orgSlug);
    data.set('sponsorId', String(sponsor.id));
    setBusy(true);
    setFeedback(null);
    try {
      const response = await fetch('/api/panel/comercios/factura', { method: 'POST', body: data });
      const body = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (response.ok && body.ok) {
        // La primera factura saca la tarjeta de «Te toca a ti»: la confirmación va arriba, donde sigue a la vista (Sprint 5.25b).
        if (uploadedAt === null && !sponsor.needsDecision) announce(t('saved', { name: sponsor.name }));
        else setFeedback({ tone: 'success', text: t('saved', { name: sponsor.name }) });
        form.reset();
        router.refresh();
      } else setFeedback({ tone: 'error', text: t(`errors.${KNOWN_ERRORS.includes(body.error ?? '') ? body.error : 'generic'}`, { max }) });
    } catch {
      setFeedback({ tone: 'error', text: t('errors.generic', { max }) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className={`flex flex-col gap-2 rounded-xl border-2 p-3 ${uploadedAt ? 'border-emerald-200 bg-emerald-50/50' : 'border-amber-300 bg-amber-50'}`} data-testid="sponsor-entity-invoice" data-state={uploadedAt ? 'uploaded' : 'pending'}>
      <h4 className="font-bold text-varsity-navy">{t('title')}</h4>
      {uploadedAt ? (
        <p className="text-sm text-ink">
          {t('uploaded', { date: format.dateTime(new Date(uploadedAt), { dateStyle: 'medium', timeZone: 'Europe/Madrid' }) })}{' '}
          <a href={openUrl} target="_blank" rel="noreferrer" className="inline-flex min-h-11 items-center font-bold text-sky-800 underline">
            {t('open')}
          </a>
        </p>
      ) : (
        <p className="text-sm font-semibold text-amber-950">{t('pending', { name: sponsor.name, vat: formatCents(sponsor.entityInvoice.vatCents, locale as 'es' | 'ca' | 'en') })}</p>
      )}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void submit(event.currentTarget);
        }}
        className="flex flex-col gap-2"
        noValidate
      >
        <label htmlFor={ids.file} className="text-sm font-bold text-varsity-navy">
          {t(uploadedAt ? 'replaceLabel' : 'label', { name: sponsor.name })}
        </label>
        <input id={ids.file} name="file" type="file" accept="application/pdf" aria-describedby={ids.help} className="min-h-11 w-full rounded-xl border-2 border-patio-rule-strong bg-white px-3 py-2 font-semibold" />
        <p id={ids.help} className="text-sm text-ink-soft">
          {t('help', { max })}
        </p>
        {feedback ? <FormAlert tone={feedback.tone}>{feedback.text}</FormAlert> : null}
        <button type="submit" disabled={busy} aria-busy={busy} className="inline-flex min-h-11 items-center self-start rounded-xl border-2 border-varsity-navy px-4 font-bold text-varsity-navy disabled:opacity-60">
          <span aria-hidden="true">{'🧾 '}</span>
          {busy ? t('uploading') : t('upload')}
        </button>
      </form>
    </section>
  );
}
