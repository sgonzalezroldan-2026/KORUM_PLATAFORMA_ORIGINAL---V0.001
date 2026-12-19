'use client';

import { useLocale, useTranslations } from 'next-intl';
import { useEffect, useId, useRef, useState, useTransition, type FormEvent } from 'react';
import type { ConditionsFacts } from '@/components/legal/conditions-dialog';
import { PaymentTermsField } from '@/components/legal/payment-terms-field';
import { CurrencyText } from '@/components/ui/currency-text';
import { Icon } from '@/components/ui/icon';
import { useHydrated } from '@/components/ui/use-hydrated';
import { useMoney } from '@/components/portal/use-money';
import type { CheckoutMethod } from '@/core/checkout/checkout-limits';
import { donationSummary, ticketSummary, voucherSummary } from '@/core/checkout/checkout-summary';
import { legalPathOf } from '@/core/legal/legal-catalog';
import { PAYMENT_TERMS_DOCUMENT } from '@/core/legal/payment-terms-document';
import { isLocale } from '@/i18n/routing';
import type { CheckoutStart } from '@/services/checkout/checkout.service';
import { buildCheckoutPayload, clampQuantity, donationCents, guaranteeCents, maxQuantity, saveDraft, type CheckoutDraft, type CheckoutOffer } from './checkout-draft';
import { DonationAmountField, EmailField, GroupField, TicketQuantityField } from './checkout-fields';
import { FiscalFields, type FiscalError } from './fiscal-fields';
import { GuaranteeField } from './guarantee-field';
import { VoucherQuantityField } from './voucher-quantity-field';
import { DebouncedStatus } from '@/components/ui/debounced-status';

/**
 * Formulario del checkout: donación o taquilla, sin registro (solo el email), con la aportación voluntaria **desmarcada** (QA-F04 · QA-F07). Al
 * pagar se guarda lo elegido (sin el NIF) y se va a la página segura de Paycomet; cualquier problema se explica dentro del diálogo, junto al
 * botón, para que un lector de pantalla lo anuncie. Desde el Sprint 5.15, la casilla de las condiciones (desmarcada) es obligatoria; su error va junto a ella.
 *
 * Pago en una pantalla (Sprint 5.25a, R-02): importe, email y pagar. La aportación voluntaria (texto oficial, desmarcada) va justo después del email; el curso
 * del reto queda plegado («¿De qué curso eres?») y el certificado fiscal, tras un enlace. Los dos se abren solos si ya traen algo (un reintento, un enlace con
 * su curso) o si hay un error en ellos.
 */

type FormError =
  | { kind: 'email' | 'amount' | 'form' | 'closed' | 'rateLimited' | 'unavailable' | 'network' | 'quantity' | 'changed' | 'gatewayChanged' | 'terms' | 'termsChanged' }
  | { kind: 'soldOut'; available: number }
  | { kind: 'fiscal'; detail: Exclude<FiscalError, null> };

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface CheckoutFormProps {
  offer: CheckoutOffer;
  initial: CheckoutDraft;
  /** Se vuelve de un pago rechazado con el certificado pedido: el NIF se vuelve a pedir. */
  askTaxIdAgain: boolean;
  startAction: (payload: unknown) => Promise<CheckoutStart>;
  /** La pasarela que el pago decía que pagaba KORUM ya no está cubierta (decisión 174): el aviso de la meta superada, que pinta el modal, pasa a decirlo. */
  onGatewayCoverLost?: () => void;
  /** Se pulsó «Pagar» con todo bien rellenado (Sprint 5.26): el pago abierto cuenta el tiempo que costó llegar hasta aquí. */
  onPayClick?: () => void;
}

export function CheckoutForm({ offer: initialOffer, initial, askTaxIdAgain, startAction, onGatewayCoverLost, onPayClick }: CheckoutFormProps) {
  const t = useTranslations('portal.checkout');
  const tTerms = useTranslations('portal.terms');
  const money = useMoney();
  const current = useLocale();
  const locale = isLocale(current) ? current : 'es';
  const summaryId = useId();
  const [offer, setOffer] = useState(initialOffer);
  const [draft, setDraft] = useState<CheckoutDraft>(initial);
  const [taxId, setTaxId] = useState('');
  const [termsAccepted, setTermsAccepted] = useState(false);
  const termsRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<FormError | null>(null);
  const [pending, startTransition] = useTransition();
  const ready = useHydrated();
  const form = useRef<HTMLFormElement>(null);
  const messageRef = useRef<HTMLDivElement>(null);

  const update = (patch: Partial<CheckoutDraft>) => {
    setDraft((previous) => ({ ...previous, ...patch }));
    setError(null);
  };

  const ticketing = offer.kind === 'TICKET' && offer.ticket !== null;
  const vouchers = offer.kind === 'VOUCHER' && offer.voucher !== null;
  // Entradas y vales no llevan la aportación voluntaria a KORUM ni el certificado: es una compra (o, sin producto, una aportación sin certificado, decisión 64).
  const purchase = ticketing || vouchers;
  const maxTickets = maxQuantity(offer);
  const summary =
    vouchers && offer.voucher
      ? voucherSummary(draft.quantity, offer.voucher.pricing, maxTickets)
      : ticketing && offer.ticket
        ? ticketSummary(draft.quantity, offer.ticket.pricing, offer.ticket.available)
        : donationSummary(donationCents(offer, draft, locale), guaranteeCents(draft));

  function validate(): FormError | null {
    if (summary.kind === 'DONATION' && !summary.valid) return { kind: 'amount' };
    if ((summary.kind === 'TICKET' || summary.kind === 'VOUCHER') && !summary.valid) return { kind: 'quantity' };
    if (!offer.sessionEmail && !EMAIL_SHAPE.test(draft.email.trim())) return { kind: 'email' };
    if (offer.kind === 'DONATION' && offer.certificate && draft.wantsCertificate) {
      if (taxId.trim().length < 5) return { kind: 'fiscal', detail: 'taxId' };
      if (draft.fullName.trim().length < 3 || draft.provinceCode === '') return { kind: 'fiscal', detail: 'fields' };
    }
    if (!offer.terms) return { kind: 'unavailable' };
    if (!termsAccepted) return { kind: 'terms' };
    return null;
  }

  function handleResult(result: CheckoutStart) {
    switch (result.status) {
      case 'REDIRECT':
        window.location.assign(result.url);
        return;
      case 'INVALID':
        if (result.field === 'taxId') setError({ kind: 'fiscal', detail: 'taxId' });
        else if (result.field === 'fiscal') setError({ kind: 'fiscal', detail: 'fields' });
        else setError({ kind: result.field });
        return;
      case 'TERMS_CHANGED':
        // Otra versión publicada mientras se pagaba: se enseña la nueva y se vuelve a marcar la casilla.
        setOffer((previous) => ({ ...previous, terms: result.terms }));
        setTermsAccepted(false);
        setError({ kind: 'termsChanged' });
        return;
      case 'SOLD_OUT':
        setError({ kind: 'soldOut', available: result.available });
        setOffer((previous) =>
          previous.ticket
            ? { ...previous, ticket: { ...previous.ticket, available: result.available } }
            : previous.voucher && previous.voucher.capped
              ? { ...previous, voucher: { ...previous.voucher, available: result.available } }
              : previous
        );
        return;
      case 'CHANGED':
        setError({ kind: 'changed' });
        return;
      case 'GATEWAY_CHANGED':
        // El texto de la meta superada pasa a decir lo de ahora: la pasarela de este pago ya no la paga KORUM. El siguiente envío ya no lo promete.
        setError({ kind: 'gatewayChanged' });
        setOffer((previous) => ({ ...previous, gatewayCovered: false }));
        onGatewayCoverLost?.();
        return;
      case 'CLOSED':
        setError({ kind: 'closed' });
        return;
      case 'RATE_LIMITED':
        setError({ kind: 'rateLimited' });
        return;
      case 'UNAVAILABLE':
        setError({ kind: 'unavailable' });
        return;
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const submitter = (event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
    const method: CheckoutMethod = submitter?.value === 'CARD' ? 'CARD' : 'BIZUM';
    const problem = validate();
    if (problem) {
      setError(problem);
      return;
    }
    onPayClick?.();
    const next = { ...draft, method };
    setDraft(next);
    saveDraft(offer.initiativeId, next);
    startTransition(async () => {
      try {
        handleResult(await startAction(buildCheckoutPayload(offer, next, taxId, locale, method, termsAccepted)));
      } catch {
        setError({ kind: 'network' });
      }
    });
  }

  // Un error de un campo lleva el foco a ese campo (en el móvil puede quedar varias pantallas más arriba del botón): WCAG 3.3.1.
  useEffect(() => {
    if (!error) return;
    if (error.kind === 'terms' || error.kind === 'termsChanged') {
      termsRef.current?.focus();
      termsRef.current?.scrollIntoView({ block: 'center' });
      return;
    }
    if (!['email', 'amount', 'fiscal', 'quantity'].includes(error.kind)) {
      messageRef.current?.focus();
      return;
    }
    const invalid = form.current?.querySelector<HTMLElement>('[aria-invalid="true"]');
    invalid?.focus();
    invalid?.scrollIntoView({ block: 'center' });
  }, [error]);
  const fieldError = error !== null && ['email', 'amount', 'fiscal'].includes(error.kind);

  function formMessage(): string | null {
    // El error de la casilla va junto a ella, no repetido junto al botón.
    if (error === null || error.kind === 'terms' || error.kind === 'termsChanged') return null;
    if (error.kind === 'email' || error.kind === 'amount' || error.kind === 'fiscal' || error.kind === 'form') return t('errors.form');
    if (error.kind === 'soldOut') return t(vouchers ? 'voucher.soldOutError' : 'ticket.soldOut', { count: error.available });
    if (error.kind === 'quantity') return t('errors.quantity', { max: maxTickets });
    return t(`errors.${error.kind}`);
  }
  const message = formMessage();
  const termsFacts: ConditionsFacts = {
    kind: offer.kind === 'VOUCHER' ? (offer.voucher?.noProduct ? 'NO_PRODUCT' : 'VOUCHER') : offer.kind,
    entityName: offer.entityName,
    holder: offer.legalName,
    seller: offer.seller,
    validUntilIso: offer.voucher?.validUntilIso ?? null,
    company: offer.company,
    documentPath: legalPathOf(offer.terms?.document ?? PAYMENT_TERMS_DOCUMENT[offer.kind]),
    version: offer.terms?.version ?? null
  };

  return (
    <form ref={form} onSubmit={submit} noValidate className="space-y-4">
      {vouchers ? (
        <VoucherQuantityField offer={offer} draft={draft} update={update} max={maxTickets} error={error?.kind === 'quantity' ? t('errors.quantity', { max: maxTickets }) : null} />
      ) : ticketing ? (
        <TicketQuantityField offer={offer} draft={draft} update={update} error={error?.kind === 'quantity' ? t('errors.quantity', { max: maxTickets }) : null} />
      ) : (
        <DonationAmountField offer={offer} draft={draft} update={update} error={error?.kind === 'amount'} />
      )}
      <EmailField offer={offer} draft={draft} update={update} error={error?.kind === 'email'} />
      {purchase ? null : <GuaranteeField offer={offer} draft={draft} update={update} />}
      <GroupField offer={offer} draft={draft} update={update} />
      {offer.plaque && !purchase ? (
        <p className="flex items-start gap-2.5 text-sm leading-relaxed text-ink-soft">
          <Icon name="award" className="mt-0.5" />
          <span>{t('plaque')}</span>
        </p>
      ) : null}
      {purchase ? null : (
        <FiscalFields
          offer={offer}
          draft={draft}
          update={update}
          taxId={taxId}
          onTaxIdChange={(value) => {
            setTaxId(value);
            setError(null);
          }}
          error={error?.kind === 'fiscal' ? error.detail : null}
          askAgain={askTaxIdAgain}
          collapsed
        />
      )}

      {/* Las devoluciones de entradas y vales las cuenta la ventana de las condiciones (decisiones 83 y 105); la aportación «sin producto» conserva su aviso (decisión 64). */}
      {purchase && !offer.voucher?.noProduct ? null : (
        <p className="flex items-start gap-2.5 text-sm leading-relaxed font-bold text-varsity-emerald">
          <Icon name="shieldCheck" className="mt-0.5" />
          <span>{vouchers ? t('refundNoteNoProduct') : offer.goalSurpassed ? t('refundNoteSurpassed') : t('refundNote')}</span>
        </p>
      )}

      <PaymentTermsField
        ref={termsRef}
        facts={termsFacts}
        checked={termsAccepted}
        onChange={(checked) => {
          setTermsAccepted(checked);
          setError(null);
        }}
        error={error?.kind === 'terms' ? tTerms('required') : error?.kind === 'termsChanged' ? tTerms('changed') : null}
      />

      {/* Barra fija al pie del diálogo: el total y los botones de pago siempre a la vista en pantallas altas (pago en 10 segundos). En una de menos de
          760 px de alto (~308 px de pie a 320 px de ancho) tapaba casi la mitad del formulario y el campo con foco (WCAG 2.4.11, SESIÓN Q1): ahí va en
          su sitio, al final, como en el formulario de comercios. */}
      <div className="z-10 -mx-5 -mb-5 space-y-2 border-t-[3px] border-varsity-navy bg-white px-5 pb-4 pt-3 shadow-[0_-10px_16px_-14px_rgb(16_31_56/0.45)] sm:-mx-6 sm:-mb-6 sm:px-6 [@media(min-height:760px)]:sticky [@media(min-height:760px)]:bottom-0">
      <DebouncedStatus>
      <div id={summaryId} className="flex flex-wrap items-baseline justify-between gap-x-3" data-testid="checkout-summary">
        <p className="text-sm text-ink-soft">
          <span className="sr-only">{`${t('summary.label')}: `}</span>
          {summary.kind === 'VOUCHER'
            ? offer.voucher?.noProduct
              ? t('summary.noProduct', { count: summary.quantity, total: money(summary.totalCents) })
              : offer.voucher?.pricing.mode === 'ADD'
                ? t('summary.vouchersAdd', { count: summary.quantity, amount: money(summary.vouchersCents), fee: money(summary.feeCents) })
                : t('summary.vouchersInc', { count: summary.quantity, amount: money(summary.vouchersCents) })
            : summary.kind === 'TICKET'
            ? offer.ticket?.pricing.mode === 'ADD'
              ? t('summary.ticketsAdd', { count: summary.quantity, price: money(offer.ticket.pricing.priceCents), fee: money(summary.feeCents) })
              : t('summary.ticketsInc', { count: summary.quantity, price: money(offer.ticket?.pricing.priceCents ?? 0) })
            : summary.guaranteeCents > 0
              ? t(offer.goalSurpassed ? (offer.gatewayCovered ? 'summary.surplusWithGuaranteeCovered' : 'summary.surplusWithGuarantee') : 'summary.donation', { donation: money(summary.donationCents), guarantee: money(summary.guaranteeCents) })
              : t(offer.goalSurpassed ? (offer.gatewayCovered ? 'summary.surplusCovered' : 'summary.surplus') : 'summary.donationOnly', { donation: money(summary.donationCents) })}
        </p>
        <p className="font-corp text-xl font-extrabold whitespace-nowrap text-varsity-navy">
          {`${t('summary.total')}: `}
          <CurrencyText cents={summary.totalCents} />
        </p>
      </div>
      </DebouncedStatus>

      {message ? (
        <div ref={messageRef} tabIndex={-1} role={fieldError ? 'status' : 'alert'} className="space-y-2 rounded-[var(--radius-control)] border border-red-300 bg-red-50 p-3 text-sm font-bold text-red-900" data-testid="checkout-form-message">
          <p>{message}</p>
          {error?.kind === 'soldOut' && error.available > 0 ? (
            <button type="button" onClick={() => update({ quantity: clampQuantity(error.available, error.available, vouchers ? maxTickets : undefined) })} className="min-h-11 rounded-lg bg-white px-3 font-extrabold text-varsity-navy underline">
              {t(vouchers ? 'voucher.useAvailable' : 'ticket.useAvailable', { count: error.available })}
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="space-y-2">
        <button type="submit" name="method" value="BIZUM" disabled={pending || !ready} aria-describedby={summaryId} className="tactile-btn min-h-14 w-full text-base">
          <Icon name="smartphone" size={20} />
          {t('pay.bizum', { total: money(summary.totalCents) })}
        </button>
        <button
          type="submit"
          name="method"
          value="CARD"
          disabled={pending || !ready}
          aria-describedby={summaryId}
          className="korum-btn-navy min-h-14 w-full text-base"
        >
          <Icon name="creditCard" size={20} />
          {t('pay.card')}
        </button>
        <p role="status" className="text-center text-sm text-ink-soft">
          {pending ? t('pay.pending') : t('pay.secure')}
        </p>
      </div>
      </div>
    </form>
  );
}
