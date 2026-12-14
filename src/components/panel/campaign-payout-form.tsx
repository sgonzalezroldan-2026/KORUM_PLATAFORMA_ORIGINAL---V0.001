'use client';

import { useFormatter, useTranslations } from 'next-intl';
import { useRouter } from 'next/navigation';
import { useId, useRef, useState, useTransition } from 'react';
import { requestPayoutAction, type PayoutActionResult } from '@/app/[locale]/(dashboard)/panel/[orgSlug]/(gestion)/liquidaciones/actions';
import { FormAlert } from '@/components/auth/auth-ui';
import { uploadDirect } from '@/lib/direct-upload-client';
import { MADRID_DATE_TIME } from '@/lib/madrid-date-time';
import type { ReadyInitiativeView } from '@/services/panel/campaign-payouts-data';
import { useApprovalsNotice } from './approvals-notice';

/**
 * Pedir (o cambiar) la liquidación de una campaña conseguida (Sprint 4.4a, prototipo `closeAndPublishAchievedInitiative`). Desde el Sprint 5.19 el dinero va
 * solo a la cuenta verificada de la entidad (decisión 36), el justificante (factura, proforma, albarán…) es opcional y por transparencia, y quien la pide marca
 * que el dinero se destina a lo que describe la campaña (decisión 149); en una campaña al 0 %, con su destino declarado a la vista. Nunca se firma aquí: el
 * enlace de un solo uso y el código llegan por email (`/firmar`). Los errores van junto a su campo y se anuncian.
 */

/** Motivos que cambian lo que se ve (la tarjeta cambia al recargar): se dicen en el aviso de la página, que sobrevive al refresco. */
const PAGE_LEVEL = new Set(['LINK_NOT_SENT', 'WRONG_STATUS', 'NOT_READY', 'SPONSORS_PENDING', 'WINDOW_EXPIRED', 'NOTHING_TO_PAY', 'CHARGE_TAKES_ALL', 'DEBT_TAKES_ALL', 'REFUND_WINDOW_OPEN', 'REFUND_UNDER_REVIEW']);

export function usePayoutAction() {
  const tErrors = useTranslations('panel.payouts.errors');
  const announce = useApprovalsNotice();
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const run = (action: () => Promise<PayoutActionResult>, onOk: (result: Extract<PayoutActionResult, { status: 'OK' }>) => void) => {
    setError(null);
    startTransition(async () => {
      try {
        const result = await action();
        if (result.status === 'ERROR') {
          if (PAGE_LEVEL.has(result.reason)) {
            announce(tErrors(result.reason), 'warning');
            router.refresh();
          } else setError(tErrors(result.reason));
        } else {
          onOk(result);
          router.refresh();
        }
      } catch {
        setError(tErrors('failed'));
      }
    });
  };
  return { error, pending, run };
}

export function CampaignPayoutForm({ orgSlug, initiative, beneficiaryName, organizationAccount, maxInvoiceBytes }: { orgSlug: string; initiative: ReadyInitiativeView; beneficiaryName: string; organizationAccount: boolean; maxInvoiceBytes: number }) {
  const t = useTranslations('panel.payouts.form');
  const tErrors = useTranslations('panel.payouts.errors');
  const tPurposes = useTranslations('panel.studio.exempt.purposes');
  const announce = useApprovalsNotice();
  const format = useFormatter();
  const base = useId();
  const id = (key: string) => `${base}-${key}`;
  const current = initiative.pending;
  const [invoice, setInvoice] = useState<{ fileId: string; name: string } | null>(current?.invoice && current.invoiceValid ? { fileId: current.invoice.fileId, name: t('invoiceKept') } : null);
  const [uploading, setUploading] = useState(false);
  // La casilla se marca cada vez: cambiar una liquidación es volver a pedirla, con su confirmación.
  const [confirmed, setConfirmed] = useState(false);
  const [errors, setErrors] = useState<{ invoice?: string; purpose?: string }>({});
  const fileInput = useRef<HTMLInputElement>(null);
  const { error, pending, run } = usePayoutAction();

  /** Quita el justificante: vacía también el selector (si no, seguiría enseñando el nombre y no dejaría volver a elegir el mismo fichero) y le da el foco. */
  function removeInvoice() {
    setInvoice(null);
    if (fileInput.current) {
      fileInput.current.value = '';
      fileInput.current.focus();
    }
  }

  async function upload(file: File) {
    setErrors((previous) => ({ ...previous, invoice: undefined }));
    if (file.size > maxInvoiceBytes) {
      setErrors((previous) => ({ ...previous, invoice: tErrors('FILE_TOO_LARGE') }));
      return;
    }
    setUploading(true);
    try {
      // El fichero va directo al almacén (Sprint 5.11b): aquí solo viaja el identificador de la subida, así que uno de hasta 10 MB cabe.
      const uploaded = await uploadDirect({ orgSlug, purpose: 'PROVIDER_INVOICE', initiativeId: initiative.id, file });
      if (!uploaded.ok) {
        setErrors((previous) => ({ ...previous, invoice: tErrors.has(uploaded.error) ? tErrors(uploaded.error) : tErrors('failed') }));
        return;
      }
      const body = new FormData();
      body.set('orgSlug', orgSlug);
      body.set('initiativeId', String(initiative.id));
      body.set('uploadId', uploaded.uploadId);
      const response = await fetch('/api/panel/liquidaciones/factura', { method: 'POST', body });
      const result = (await response.json()) as { ok: boolean; fileId?: string; error?: string };
      if (result.ok && result.fileId) setInvoice({ fileId: result.fileId, name: file.name });
      else setErrors((previous) => ({ ...previous, invoice: tErrors.has(result.error ?? '') ? tErrors(result.error ?? 'failed') : tErrors('failed') }));
    } catch {
      setErrors((previous) => ({ ...previous, invoice: tErrors('failed') }));
    } finally {
      setUploading(false);
    }
  }

  function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!confirmed) {
      setErrors((previous) => ({ ...previous, purpose: tErrors('PURPOSE_NOT_CONFIRMED') }));
      document.getElementById(id('purpose'))?.focus();
      return;
    }
    setErrors({});
    run(
      () => requestPayoutAction(orgSlug, { initiativeId: initiative.id, invoiceFileId: invoice?.fileId ?? null, purposeConfirmed: true }),
      (result) => {
        // Pedida: si se vuelve a cambiar, la casilla se marca otra vez.
        setConfirmed(false);
        announce(t(result.updated ? 'updated' : 'requested', { date: result.expiresAt ? format.dateTime(new Date(result.expiresAt), MADRID_DATE_TIME) : '' }));
      }
    );
  }

  return (
    <form onSubmit={submit} noValidate aria-busy={pending || uploading} className="flex flex-col gap-4" data-testid={`payout-form-${initiative.id}`}>
      <div className="flex flex-col gap-1 rounded-xl border-2 border-varsity-navy/20 bg-white p-3" data-testid={`payout-destination-${initiative.id}`}>
        <p className="font-bold text-varsity-navy">{t('destinationLegend')}</p>
        <p className="wrap-break-word font-semibold">{`🏫 ${t(organizationAccount ? 'toOrganization' : 'toOrganizationMissing', { name: beneficiaryName })}`}</p>
        <p className="text-sm text-ink-soft">{t('toOrganizationHelp')}</p>
      </div>

      <div className="flex flex-col gap-1">
        <label htmlFor={id('invoice')} className="font-bold text-varsity-navy">
          {t('invoiceOptional')}
        </label>
        <p id={id('invoice-help')} className="text-sm text-ink-soft">
          {t('invoiceHelp', { size: Math.floor(maxInvoiceBytes / (1024 * 1024)) })}
        </p>
        <p role="status" className="text-sm font-semibold text-emerald-900" data-testid={invoice ? 'payout-invoice-ready' : undefined}>
          {invoice ? `📎 ${t('invoiceReady', { name: invoice.name })}` : null}
        </p>
        <input
          id={id('invoice')}
          ref={fileInput}
          type="file"
          accept="application/pdf,image/png,image/jpeg,image/webp"
          aria-busy={uploading}
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file) void upload(file);
          }}
          aria-invalid={errors.invoice ? true : undefined}
          aria-describedby={[id('invoice-help'), errors.invoice ? id('invoice-error') : ''].filter(Boolean).join(' ')}
          className="min-h-11 text-sm file:me-3 file:min-h-11 file:rounded-xl file:border-2 file:border-varsity-navy file:bg-white file:px-3 file:font-semibold"
        />
        {invoice ? (
          <button type="button" onClick={removeInvoice} className="min-h-11 self-start text-sm font-semibold text-varsity-navy underline underline-offset-4" data-testid="payout-invoice-remove">
            {t('invoiceRemove')}
          </button>
        ) : null}
        {uploading ? (
          <p role="status" className="text-sm text-ink-soft">
            {t('uploading')}
          </p>
        ) : null}
        {errors.invoice ? (
          <p id={id('invoice-error')} role="alert" className="text-sm font-semibold text-red-800">
            {errors.invoice}
          </p>
        ) : null}
      </div>

      <div className="flex flex-col gap-2 rounded-xl border-2 border-varsity-navy/20 bg-white p-3">
        {initiative.declared ? (
          <p id={id('declared')} className="wrap-break-word text-sm" data-testid={`payout-declared-${initiative.id}`}>
            {t('declared', { purpose: tPurposes(initiative.declared.purposeType), payee: initiative.declared.payeeName })}
          </p>
        ) : null}
        <label className="flex min-h-11 items-start gap-3 text-sm font-semibold">
          <input
            id={id('purpose')}
            type="checkbox"
            checked={confirmed}
            onChange={(event) => {
              setConfirmed(event.target.checked);
              if (event.target.checked) setErrors((previous) => ({ ...previous, purpose: undefined }));
            }}
            aria-required="true"
            aria-invalid={errors.purpose ? true : undefined}
            aria-describedby={[initiative.declared ? id('declared') : '', errors.purpose ? id('purpose-error') : ''].filter(Boolean).join(' ') || undefined}
            className="korum-check korum-check-start text-varsity-emerald"
            data-testid="payout-purpose-check"
          />
          <span>{t(initiative.declared ? 'purpose.DECLARED' : `purpose.${initiative.format}`)}</span>
        </label>
        {errors.purpose ? (
          <p id={id('purpose-error')} role="alert" className="text-sm font-semibold text-red-800">
            {errors.purpose}
          </p>
        ) : null}
      </div>

      <p className="text-sm text-ink-soft">{current ? t('effectUpdate') : t('effect')}</p>
      {!organizationAccount ? <FormAlert tone="info">{t('orgAccountMissing')}</FormAlert> : null}
      {error ? <FormAlert>{error}</FormAlert> : null}
      <button type="submit" disabled={pending || uploading || !organizationAccount} className="tactile-btn self-start disabled:opacity-60">
        {pending ? t('sending') : `🛡️ ${t(current ? 'submitUpdate' : 'submit')}`}
      </button>
    </form>
  );
}
