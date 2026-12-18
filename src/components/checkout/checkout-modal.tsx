'use client';

import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { KorumMark } from '@/components/brand/korum-mark';
import { useHydrated } from '@/components/ui/use-hydrated';
import type { CheckoutMethod } from '@/core/checkout/checkout-limits';
import { useRouter } from '@/i18n/navigation';
import { CLOSING_FORMAT, CLOSING_TIME_FORMAT } from '@/lib/closing-format';
import { trackFunnel, trackStep } from '@/lib/measure/track';
import { initiativePath } from '@/lib/seo/portal-routes';
import type { CheckoutStart } from '@/services/checkout/checkout.service';
import type { SponsorshipStart } from '@/services/checkout/sponsorship.service';
import { isLocale } from '@/i18n/routing';
import { draftFromHint, initialDraft, loadDraft, type CheckoutOffer, type RetryHint } from './checkout-draft';
import { CheckoutForm } from './checkout-form';
import { initialSponsorDraft, loadSponsorDraft, type SponsorDraft, type SponsorOffer } from './sponsor-draft';
import { SponsorForm } from './sponsor-form';

/**
 * Checkout en 10 segundos (`id="checkout-modal"`, `function openCheckoutModal` del prototipo; QA-F04 · QA-F07 · QA-F10). Diálogo nativo encima
 * de la ficha: atrapa el foco, se cierra con Escape y al cerrarse vuelve a la ficha. Tras un pago rechazado (`?reintento=1`) recupera lo elegido
 * de `sessionStorage`; eso solo existe en el navegador, así que el formulario se vuelve a montar con lo recuperado una vez hidratado.
 */

export interface CheckoutModalProps {
  offer: CheckoutOffer;
  restore: boolean;
  /** Forma de pago propuesta al volver (`?metodo=`): «Pagar con tarjeta» tras un Bizum rechazado y al revés. */
  restoreMethod: CheckoutMethod | null;
  /** Lo elegido según la aportación rechazada (por si `sessionStorage` está vacío en esta pestaña). */
  retryHint: RetryHint | null;
  startAction: (payload: unknown) => Promise<CheckoutStart>;
  /** Condiciones del patrocinio de esta iniciativa, o `null` si no admite comercios (taquilla o campaña cerrada). */
  sponsor: SponsorOffer | null;
  /** Pestaña con la que se abre el diálogo (`?modo=comercio`). */
  initialTab: 'family' | 'sponsor';
  startSponsorAction: (payload: unknown) => Promise<SponsorshipStart>;
}

export function CheckoutModal({ offer, restore, restoreMethod, retryHint, startAction, sponsor, initialTab, startSponsorAction }: CheckoutModalProps) {
  const t = useTranslations('portal.checkout');
  const format = useFormatter();
  const router = useRouter();
  const current = useLocale();
  const locale = isLocale(current) ? current : 'es';
  const dialog = useRef<HTMLDialogElement>(null);
  // Cuándo se abrió el pago (reloj del navegador, sin guardar nada): de ahí sale el tiempo hasta pulsar «Pagar» (Sprint 5.26).
  const openedAt = useRef<number | null>(null);
  const headingId = useId();
  const tabsId = useId();
  const showTabs = sponsor !== null && offer.kind === 'DONATION' && offer.closedReason === null;
  const [tab, setTab] = useState<'family' | 'sponsor'>(showTabs ? initialTab : 'family');
  // Si KORUM deja de cubrir la pasarela mientras se elige (decisión 174), el pago lo detecta y el aviso de la meta superada deja de prometerlo.
  const [gatewayCovered, setGatewayCovered] = useState(offer.gatewayCovered);
  // Lo escrito en la pestaña de comercio se conserva en memoria al pasar a la de familia y volver (el formulario se desmonta al cambiar).
  const [typed, setTyped] = useState<{ draft: SponsorDraft; taxId: string } | null>(null);
  // `false` en el servidor y al hidratar, `true` después: lo que dependa del navegador no descuadra el HTML.
  const hydrated = useHydrated();
  const restored = useMemo(() => {
    if (!hydrated || !restore) return null;
    return loadDraft(offer, restoreMethod) ?? (retryHint ? draftFromHint(offer, retryHint, restoreMethod, locale) : null);
  }, [hydrated, restore, offer, restoreMethod, retryHint, locale]);
  const restoredSponsor = useMemo(() => (hydrated && restore && sponsor ? loadSponsorDraft(offer.initiativeId, sponsor) : null), [hydrated, restore, sponsor, offer.initiativeId]);

  // Flechas, Inicio y Fin cambian de pestaña, como en cualquier lista de pestañas (WAI-ARIA).
  const moveTab = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' || event.key === 'ArrowLeft' ? 'family' : 'sponsor';
    setTab(next);
    document.getElementById(`${tabsId}-${next}`)?.focus();
  };

  // Un pago abierto es un paso del recorrido (con Plausible conectado, también su evento). Con la iniciativa ya cerrada no hay pago que abrir: no cuenta.
  useEffect(() => {
    if (offer.closedReason !== null || openedAt.current !== null) return;
    openedAt.current = performance.now();
    trackStep('open', offer.initiativeId, { name: 'checkout_open', path: initiativePath(offer.orgSlug, offer.initiativeId) });
  }, [offer.closedReason, offer.initiativeId, offer.orgSlug]);

  useEffect(() => {
    const node = dialog.current;
    if (node && !node.open) {
      node.showModal();
      // El foco va al título (qué se paga), no al botón de cerrar: un lector de pantalla empieza por lo importante.
      document.getElementById(headingId)?.focus();
    }
  }, [headingId]);

  return (
    <dialog
      ref={dialog}
      id="checkout-modal"
      aria-labelledby={headingId}
      // Solo su propio cierre: React propaga el `close` de un diálogo de dentro (la ventana de las condiciones, Sprint 5.15) y cerraría también el pago.
      onClose={(event) => {
        if (event.target === event.currentTarget) router.replace(initiativePath(offer.orgSlug, offer.initiativeId), { scroll: false });
      }}
      // `scroll-pb-80`: en pantallas altas el pie fijo del pago (total y botones, de 240 a ~310 px según el ancho y el idioma) tapaba el email y las
      // casillas al llegar con el tabulador (WCAG 2.4.11, SESIÓN Q1); con ese margen, el navegador deja el campo con foco por encima del pie. Solo donde
      // el pie es fijo (760 px de alto o más): más bajo no hay pie que esquivar y el margen dejaría sin sitio al campo.
      className="m-auto max-h-[calc(100dvh-1rem)] w-[calc(100%-1rem)] max-w-lg [@media(min-height:760px)]:scroll-pb-80 overflow-y-auto rounded-3xl bg-white p-0 text-ink shadow-2xl backdrop:bg-varsity-navy-deep/70 sm:w-[calc(100%-2rem)]"
    >
      <div className="korum-trust-vault space-y-4 rounded-3xl! border-0! p-5 sm:p-6">
        <div className="space-y-2 border-b border-patio-rule pb-3">
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <KorumMark size={40} decorative className="shrink-0" />
              {/* En taquilla y en vales no hay meta que esperar: solo se habla de pago seguro (Regla 03 §4, revisión de experiencia del 3.4). */}
              <p className="inline-flex rounded-full border border-emerald-700 bg-emerald-50 px-2 py-0.5 text-xs font-extrabold text-emerald-900">
                <span aria-hidden="true">{'🔒 '}</span>
                {offer.kind === 'DONATION' ? t('custody') : t('custodyTickets')}
              </p>
            </div>
            <button type="button" onClick={() => dialog.current?.close()} aria-label={t('close')} className="inline-flex size-11 shrink-0 items-center justify-center rounded-lg text-xl font-bold text-ink-soft hover:bg-patio-rule">
              <span aria-hidden="true">{'✕'}</span>
            </button>
          </div>
          <h2 id={headingId} lang={offer.contentLang} tabIndex={-1} className="font-joy text-lg font-bold text-varsity-navy wrap-anywhere focus:outline-none">
            {offer.title}
          </h2>
          <p className="text-sm text-ink-soft">{t('recipient', { legalName: offer.legalName })}</p>
          {offer.closedReason === null ? (
            <p className="text-sm text-ink-soft tabular-nums" data-testid="checkout-closes-at">
              <span aria-hidden="true">{'⏰ '}</span>
              {t('closesAt', { when: format.dateTime(new Date(offer.closesAtIso), CLOSING_FORMAT), time: format.dateTime(new Date(offer.paymentsCloseAtIso), CLOSING_TIME_FORMAT) })}
            </p>
          ) : null}
        </div>

        {offer.closedReason === null && offer.goalSurpassed ? (
          <p className="rounded-2xl border-2 border-varsity-emerald bg-emerald-50 p-3 text-sm text-emerald-950" data-testid="checkout-goal-surpassed">
            <strong className="font-joy">{`🎉 ${t('surpassed.title')}`}</strong>{' '}
            {t(gatewayCovered ? 'surpassed.bodyCovered' : 'surpassed.body')}
          </p>
        ) : null}

        {offer.closedReason ? (
          <div role="status" className="space-y-3 rounded-2xl bg-emerald-50 p-4 text-center">
            <p className="font-joy text-lg font-bold text-emerald-950">{t(offer.closedReason === 'held' ? 'closed.heldTitle' : 'closed.title')}</p>
            <p className="text-ink">{t(offer.closedReason === 'held' ? 'closed.held' : offer.kind === 'VOUCHER' ? `closed.${offer.closedReason}Vouchers` : `closed.${offer.closedReason}`)}</p>
            <button type="button" onClick={() => dialog.current?.close()} className="tactile-btn w-full rounded-2xl! py-3!">
              {t('close')}
            </button>
          </div>
        ) : (
          <>
            {showTabs ? (
              <div role="tablist" aria-label={t('tabs.label')} className="grid grid-cols-2 gap-1 rounded-2xl bg-patio-cream p-1">
                {(['family', 'sponsor'] as const).map((value) => (
                  <button
                    key={value}
                    type="button"
                    role="tab"
                    id={`${tabsId}-${value}`}
                    aria-selected={tab === value}
                    aria-controls={`${tabsId}-panel`}
                    tabIndex={tab === value ? 0 : -1}
                    onClick={() => setTab(value)}
                    onKeyDown={moveTab}
                    className={`min-h-11 rounded-xl px-2 text-sm font-extrabold ${tab === value ? 'bg-varsity-navy text-white shadow' : 'text-ink-soft hover:bg-white'}`}
                  >
                    <span aria-hidden="true">{value === 'family' ? '💛 ' : '🏪 '}</span>
                    {t(`tabs.${value}`)}
                  </button>
                ))}
              </div>
            ) : null}
            <div role={showTabs ? 'tabpanel' : undefined} id={showTabs ? `${tabsId}-panel` : undefined} aria-labelledby={showTabs ? `${tabsId}-${tab}` : undefined} tabIndex={showTabs ? 0 : undefined}>
              {tab === 'sponsor' && sponsor ? (
                <SponsorForm key={restoredSponsor ? 'restored' : 'fresh'} orgSlug={offer.orgSlug} initiativeId={offer.initiativeId} offer={sponsor} entity={{ name: offer.entityName, holder: offer.legalName, company: offer.company }} provinces={offer.provinces} initial={typed?.draft ?? restoredSponsor ?? initialSponsorDraft(sponsor)} initialTaxId={typed?.taxId ?? ''} onChange={(draft, taxId) => setTyped({ draft, taxId })} startAction={startSponsorAction} />
              ) : (
                <CheckoutForm key={restored ? 'restored' : 'fresh'} offer={offer} initial={restored ?? initialDraft(offer)} askTaxIdAgain={restored?.wantsCertificate ?? false} startAction={startAction} onGatewayCoverLost={() => setGatewayCovered(false)} onPayClick={() => openedAt.current !== null && trackFunnel('pay', offer.initiativeId, performance.now() - openedAt.current)} />
              )}
            </div>
          </>
        )}
      </div>
    </dialog>
  );
}
