'use client';

import clsx from 'clsx';
import { useFormatter, useTranslations } from 'next-intl';
import { useRef, useState, type ReactNode } from 'react';
import { requestPayoutSignatureAction, retryPayoutAction } from '@/app/[locale]/(dashboard)/panel/[orgSlug]/(gestion)/liquidaciones/actions';
import { FormAlert } from '@/components/auth/auth-ui';
import { CurrencyText } from '@/components/ui/currency-text';
import type { PayoutSettlement } from '@/services/payments/campaign-payout-settlement';
import type { DeclaredPurpose } from '@/core/studio/exempt-review-rules';
import type { PendingPayoutView } from '@/services/panel/campaign-payouts-data';
import type { NoticeTone } from './approvals-notice';
import { useApprovalsNotice } from './approvals-notice';
import { usePayoutAction } from './campaign-payout-form';
import { MADRID_DATE_TIME } from '@/lib/madrid-date-time';
import { useFocusPainted } from '@/lib/use-focus-painted';

/** Qué decir tras reintentar: hecha, por qué no se aprueba (con su motivo) o que sigue pendiente y se reintenta sola. */
function settlementNotice(t: ReturnType<typeof useTranslations<'panel.payouts.pending'>>, settlement: PayoutSettlement | undefined): [string, NoticeTone] {
  if (settlement?.status === 'EXECUTED') return [t('retryDone'), 'success'];
  if (settlement?.status === 'NOT_APPROVED') return [t(`notApproved.${settlement.reason}`), 'warning'];
  return [t('retryPending'), 'warning'];
}

/**
 * Liquidación de una campaña que espera las firmas (Sprint 4.4a): a quién va (la cuenta de la entidad), el justificante si lo hay, que quien la pidió confirmó
 * el destino del dinero (Sprint 5.19), las casillas de quienes firman y pedir (otra vez) el enlace propio. Si las cifras ya no cuadran, el justificante dejó
 * de valer o es una liquidación antigua hacia un proveedor, se dice y se ofrece cambiarla (el formulario llega como `editor`). Con las firmas y sin aprobar
 * (los documentos aún no estaban verificados), «Reintentar». El estado se dice con texto, no solo con color.
 */
export function CampaignPayoutPending({
  orgSlug,
  initiativeId,
  payout,
  format: initiativeFormat,
  declared,
  canAct,
  blocked,
  editor
}: {
  orgSlug: string;
  initiativeId: number;
  payout: PendingPayoutView;
  /** Campaña con presupuesto, o evento o venta de vales: de qué habla la confirmación del destino. */
  format: 'BUDGET' | 'TICKETING';
  /** Campaña al 0 %: su destino declarado, a la vista de quien firma. */
  declared: DeclaredPurpose | null;
  canAct: boolean;
  /** Falta algo antes de liquidar (lo dice la tarjeta): quien firma no puede pedir su enlace ni cambiarla hasta resolverlo. */
  blocked: boolean;
  editor: ReactNode;
}) {
  const focusPainted = useFocusPainted();
  const t = useTranslations('panel.payouts.pending');
  const tSlots = useTranslations('panel.approvals.doubleCheck');
  const tPurposes = useTranslations('panel.studio.exempt.purposes');
  const format = useFormatter();
  const announce = useApprovalsNotice();
  // Con un justificante adjunto que ya no vale no se puede firmar; tampoco una liquidación antigua hacia un proveedor (el dinero va solo a la entidad) ni una
  // pedida antes de que existiera la casilla del destino del dinero: en esos casos se abre directamente el cambio, que es pedirla de nuevo.
  const toProvider = payout.requestAgain === 'PROVIDER_UNAVAILABLE';
  const purposeMissing = payout.requestAgain === 'PURPOSE_NOT_CONFIRMED';
  const reopened = payout.requestAgain === 'CAMPAIGN_REOPENED';
  const invoiceInvalid = payout.invoice !== null && !payout.invoiceValid;
  const mustChange = payout.stale || invoiceInvalid || payout.requestAgain !== null;
  const [editing, setEditing] = useState(mustChange);
  const editButton = useRef<HTMLButtonElement>(null);
  const editIntro = useRef<HTMLParagraphElement>(null);
  const { error, pending, run } = usePayoutAction();
  const date = (iso: string) => format.dateTime(new Date(iso), MADRID_DATE_TIME);
  const invoiceHref = payout.invoice ? `/api/panel/liquidaciones/factura/${payout.invoice.fileId}?orgSlug=${encodeURIComponent(orgSlug)}` : null;

  return (
    <section aria-labelledby={`payout-pending-${payout.id}`} className="flex flex-col gap-3 rounded-xl border-2 border-varsity-navy/20 bg-varsity-ivory p-4" data-testid={`payout-pending-${initiativeId}`}>
      <h3 id={`payout-pending-${payout.id}`} className="font-corp text-lg font-extrabold text-varsity-navy">
        {t(payout.slots.length > 0 && payout.signed === payout.slots.length ? 'titleSigned' : 'title', { reference: payout.reference })}
      </h3>
      <p className="font-corp text-2xl font-extrabold tabular-nums text-varsity-navy">
        <CurrencyText cents={payout.netPaidCents} />
      </p>
      <p className="wrap-break-word text-sm">
        {toProvider ? t('toProvider', { name: payout.beneficiaryName, bank: payout.ibanBank ?? '····', last4: payout.ibanLast4 ?? '' }) : t('toOrganization', { name: payout.beneficiaryName })}
      </p>
      {toProvider ? <p className="rounded-xl border-2 border-amber-300 bg-amber-50 p-3 text-sm font-semibold text-amber-950" data-testid="payout-provider-retired">{t('providerRetired')}</p> : null}
      {purposeMissing ? <p className="rounded-xl border-2 border-amber-300 bg-amber-50 p-3 text-sm font-semibold text-amber-950" data-testid="payout-purpose-missing">{t('purposeMissing')}</p> : null}
      {reopened ? <p className="rounded-xl border-2 border-amber-300 bg-amber-50 p-3 text-sm font-semibold text-amber-950" data-testid="payout-reopened">{t('reopened')}</p> : null}
      {payout.purposeConfirmed ? (
        <p className="wrap-break-word text-sm text-ink" data-testid="payout-purpose-confirmed">
          {`✅ ${declared ? t('purposeConfirmedDeclared', { purpose: tPurposes(declared.purposeType), payee: declared.payeeName }) : t(`purposeConfirmed.${initiativeFormat}`)}`}
        </p>
      ) : null}
      {payout.requestedBy ? <p className="text-sm text-ink-soft" data-testid="payout-requested-by">{t('requestedBy', { name: payout.requestedBy, date: date(payout.updatedAt) })}</p> : null}
      {invoiceHref ? (
        <a href={invoiceHref} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 w-fit items-center font-bold text-varsity-navy underline underline-offset-4">
          {t('openInvoice')}
        </a>
      ) : null}
      {payout.stale ? <p className="rounded-xl border-2 border-amber-300 bg-amber-50 p-3 text-sm font-semibold text-amber-950" data-testid="payout-stale">{t('stale')}</p> : null}
      {invoiceInvalid ? (
        <p className="rounded-xl border-2 border-amber-300 bg-amber-50 p-3 text-sm font-semibold text-amber-950" data-testid="payout-invoice-invalid">
          {t('invoiceInvalid')}
        </p>
      ) : null}
      {!payout.invoice ? <p className="text-sm text-ink-soft">{t('noInvoice')}</p> : null}

      <p className="font-corp text-lg font-extrabold tabular-nums text-varsity-navy">{tSlots('progress', { signed: payout.signed, total: payout.slots.length })}</p>
      <ul className="mobile-stack grid gap-2 sm:grid-cols-2">
        {payout.slots.map((slot) => (
          <li key={slot.role} className={clsx('flex flex-col gap-0.5 rounded-lg border-2 p-3', slot.signedBy ? 'border-varsity-emerald bg-emerald-50' : 'border-dashed border-stone-300 bg-white')}>
            <span className="text-sm font-extrabold text-varsity-navy">{slot.holderLabel ?? tSlots(`roles.${slot.role}`)}</span>
            {slot.signedBy ? (
              <span className="text-sm text-emerald-950">{`✅ ${tSlots('signedBy', { name: slot.signedBy.name || (slot.signedBy.roleLabel ?? ''), date: date(slot.signedBy.signedAt) })}`}</span>
            ) : (
              <span className="text-sm text-ink-soft">{`⏳ ${tSlots('pending')}`}</span>
            )}
          </li>
        ))}
      </ul>

      {canAct && !blocked && payout.signed === payout.slots.length ? (
        <div className="flex flex-col gap-2">
          <p className="text-sm text-ink-soft">{t('allSigned')}</p>
          <button
            type="button"
            disabled={pending}
            onClick={() => run(() => retryPayoutAction(orgSlug, { initiativeId }), (result) => announce(...settlementNotice(t, result.settlement)))}
            className="tactile-btn self-start disabled:opacity-60"
          >
            {pending ? t('sending') : t('send')}
          </button>
        </div>
      ) : canAct && !blocked && payout.mySlotOpen && !mustChange ? (
        <div className="flex flex-col gap-2">
          {/* Texto fijo, no un aviso vivo: al pedir el enlace ya lo anuncia el aviso de la página (N73). */}
          {payout.myChallengeExpiresAt ? (
            <p className="rounded-xl border-2 border-varsity-emerald bg-emerald-50 p-3 text-sm font-semibold text-emerald-950" data-testid="payout-link-sent">
              {tSlots('sent', { date: date(payout.myChallengeExpiresAt) })}
            </p>
          ) : null}
          <button
            type="button"
            disabled={pending}
            onClick={() => run(() => requestPayoutSignatureAction(orgSlug, { initiativeId }), (result) => announce(tSlots('sent', { date: result.expiresAt ? date(result.expiresAt) : '' })))}
            className={payout.myChallengeExpiresAt ? 'min-h-11 self-start font-semibold text-varsity-navy underline underline-offset-4 disabled:opacity-60' : 'tactile-btn self-start disabled:opacity-60'}
          >
            {payout.myChallengeExpiresAt ? tSlots('resend') : `🛡️ ${t('requestLink')}`}
          </button>
        </div>
      ) : canAct && !blocked && mustChange ? null : (
        // Con algo que cambiar no hay nada que la otra persona pueda firmar: lo dice el aviso de arriba (Sprint 5.24b).
        <p className="text-sm text-ink-soft">{blocked && canAct ? t('blockedNote') : canAct ? t('waitingOther') : tSlots('readOnly')}</p>
      )}
      {error ? <FormAlert>{error}</FormAlert> : null}

      {canAct && !blocked ? (
        editing ? (
          <div className="flex flex-col gap-3 border-t-2 border-varsity-navy/10 pt-3">
            <p ref={editIntro} tabIndex={-1} className="text-sm font-semibold text-varsity-navy">
              {t('editIntro')}
            </p>
            {editor}
            {!mustChange ? (
              <button
                type="button"
                onClick={() => {
                  setEditing(false);
                  focusPainted(() => editButton.current);
                }}
                className="min-h-11 self-start font-semibold text-varsity-navy underline underline-offset-4"
              >
                {t('editCancel')}
              </button>
            ) : null}
          </div>
        ) : (
          <button
            ref={editButton}
            type="button"
            onClick={() => {
              setEditing(true);
              // El botón desaparece: el foco va a la explicación del cambio, no al documento.
              focusPainted(() => editIntro.current);
            }}
            className="min-h-11 self-start font-semibold text-varsity-navy underline underline-offset-4"
          >
            {t('edit')}
          </button>
        )
      ) : null}
    </section>
  );
}

/** Reintentar ya el envío de una liquidación aprobada que Paycomet no terminó (la tarea diaria también lo hace). */
export function PayoutRetryButton({ orgSlug, initiativeId }: { orgSlug: string; initiativeId: number }) {
  const t = useTranslations('panel.payouts.pending');
  const announce = useApprovalsNotice();
  const { error, pending, run } = usePayoutAction();
  return (
    <div className="flex flex-col gap-2">
      <button
        type="button"
        disabled={pending}
        onClick={() => run(() => retryPayoutAction(orgSlug, { initiativeId }), (result) => announce(...settlementNotice(t, result.settlement)))}
        className="min-h-11 self-start font-semibold text-varsity-navy underline underline-offset-4 disabled:opacity-60"
      >
        {pending ? t('retrying') : t('retry')}
      </button>
      {error ? <FormAlert>{error}</FormAlert> : null}
    </div>
  );
}
