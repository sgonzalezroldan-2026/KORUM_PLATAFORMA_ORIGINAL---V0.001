'use client';

import { useFormatter, useTranslations } from 'next-intl';
import { forwardRef, useId, useImperativeHandle, useRef, type ReactNode } from 'react';
import type { SellerKind } from '@/core/legal/payment-terms';
import { Link } from '@/i18n/navigation';

/**
 * Ventana «Las condiciones, en resumen» de un pago (Sprint 5.15, decisión 48; `docs/legal/primeras-capas.md` §1, §2 y §7). Dos bloques: **lo que se acepta**
 * y **los datos** (quién los trata, para qué, quién más los recibe y los derechos), y los enlaces al texto completo y a la política de privacidad. Se abre desde
 * la casilla («las condiciones») o desde «Cómo usamos tus datos», que la abre por el bloque de los datos: la privacidad se informa, no se acepta.
 *
 * Desde el Sprint 5.16b también el pago de un comercio (`SPONSOR`, primeras capas §3, `L-088`): lo que acepta según el modo de la entidad (donación o
 * patrocinio con publicidad), a dónde va su dinero si la campaña no sale o su pago llega con ella cerrada (70 días hasta el Fondo de actividades, `L-081` y
 * `L-082`) y qué datos suyos recibe la entidad (`L-040`, decisión 52).
 *
 * Diálogo nativo (`showModal`), también encima del diálogo del pago: atrapa el foco, se cierra con Escape o con «Cerrar», no pierde lo escrito y devuelve el
 * foco a donde estaba. Los enlaces se abren en otra pestaña.
 */

export type ConditionsKind = 'DONATION' | 'TICKET' | 'VOUCHER' | 'NO_PRODUCT' | 'PLEDGE' | 'SPONSOR';

export interface ConditionsFacts {
  kind: ConditionsKind;
  /** `{entidad}` y `{titular}` de los textos. */
  entityName: string;
  holder: string;
  /** Solo entradas y vales: quién vende. */
  seller: SellerKind | null;
  /** Solo vales: hasta cuándo valen. */
  validUntilIso: string | null;
  /** Datos de KORUM (`platform.company`): sin ellos, la frase se dice sin el dato. */
  company: { legalName: string | null; privacyEmail: string | null };
  /**
   * Solo el pago de un comercio: el modo de la entidad y si emite certificado de donación (Ley 49/2002 acreditada). `fund`: su dinero va directo al Fondo de
   * actividades, sin campaña (el patrocinio de un colegio con ánimo de lucro y su renovación, decisión 244).
   */
  sponsor?: { mode: 'DONATION' | 'ADVERTISING'; certificate: boolean; fund?: boolean } | null;
  /** Ruta pública del texto completo y versión que se acepta. */
  documentPath: string;
  version: string | null;
}

export type ConditionsSection = 'accept' | 'data';

export interface ConditionsDialogHandle {
  open: (section: ConditionsSection) => void;
}

const LIST = 'flex list-disc flex-col gap-2 ps-5 text-sm leading-relaxed text-ink';
const HEADING = 'font-corp text-base font-extrabold text-varsity-navy focus:outline-none';
const LINK = 'inline-flex min-h-11 items-center font-semibold text-varsity-navy underline underline-offset-4';

export const ConditionsDialog = forwardRef<ConditionsDialogHandle, { facts: ConditionsFacts }>(function ConditionsDialog({ facts }, ref) {
  const t = useTranslations('portal.terms');
  const format = useFormatter();
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const dataHeading = useRef<HTMLHeadingElement>(null);
  const returnTo = useRef<HTMLElement | null>(null);
  const titleId = useId();

  useImperativeHandle(ref, () => ({
    open(section) {
      const node = dialog.current;
      if (!node) return;
      returnTo.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (!node.open) node.showModal();
      // «Cómo usamos tus datos» abre por el bloque de los datos; «las condiciones», por el principio.
      const target = section === 'data' ? dataHeading.current : title.current;
      target?.focus();
      target?.scrollIntoView({ block: 'start' });
    }
  }));

  const strong = (chunks: ReactNode) => <strong>{chunks}</strong>;
  const purchase = facts.kind === 'TICKET' || facts.kind === 'VOUCHER' || facts.kind === 'NO_PRODUCT';
  // En una compra quien vende y quien fija la validez o atiende el puesto es la misma: un solo nombre, el del titular, en toda la ventana.
  const values = { entity: purchase ? facts.holder : facts.entityName, holder: facts.holder, company: facts.company.legalName ?? 'none', email: facts.company.privacyEmail ?? 'none', strong };
  const validUntil = facts.validUntilIso ? format.dateTime(new Date(facts.validUntilIso), { dateStyle: 'long', timeZone: 'Europe/Madrid' }) : '';

  const sponsorMode = facts.sponsor?.mode ?? 'DONATION';
  const accept: ReactNode[] =
    facts.kind === 'SPONSOR'
      ? [
          t.rich('sponsor.whole', values),
          t.rich('sponsor.noRefund', values),
          t.rich(facts.sponsor?.fund === true ? 'sponsor.elsewhereFund' : sponsorMode === 'ADVERTISING' ? 'sponsor.elsewhereAdvertising' : 'sponsor.elsewhereDonation', values),
          ...(sponsorMode === 'ADVERTISING' ? [t.rich('sponsor.publicity', values)] : [])
        ]
      : facts.kind === 'DONATION'
      ? (['who', 'allOrNothing', 'smaller', 'notPurchase', 'voluntary', 'adult'] as const).map((key) => t.rich(`donation.${key}`, values))
      : facts.kind === 'PLEDGE'
        ? (['what', 'pause', 'withdrawal', 'noBalance'] as const).map((key) => t.rich(`pledge.${key}`, values))
        : [
            t.rich('purchase.seller', values),
            t.rich(facts.seller === 'COMPANY' ? 'purchase.company' : 'purchase.nonprofit', values),
            facts.kind === 'TICKET' ? t.rich('purchase.tickets', values) : facts.kind === 'VOUCHER' ? t.rich('purchase.vouchers', { ...values, validUntil }) : t.rich('purchase.noProduct', values),
            t.rich(facts.kind === 'NO_PRODUCT' ? 'purchase.adultNoProduct' : 'purchase.adult', values)
          ];
  const group = facts.kind === 'PLEDGE' ? 'pledge' : purchase ? 'purchase' : 'donation';
  // La aportación «sin producto» no recibe entradas ni vales: sus datos sirven para enviarle el recibo.
  const why = facts.kind === 'NO_PRODUCT' ? 'data.why.noProduct' : `data.why.${group}`;
  // Lo que recibe la entidad de un comercio: su contacto siempre; en publicidad, sus datos de facturación; donando con certificado, los del Modelo 182.
  const data: ReactNode[] =
    facts.kind === 'SPONSOR'
      ? [
          t.rich('sponsor.data.who', values),
          t.rich('sponsor.data.recipients', values),
          ...(sponsorMode === 'ADVERTISING' ? [t.rich('sponsor.data.billing', values)] : facts.sponsor?.certificate ? [t.rich('sponsor.data.certificate', values)] : []),
          t.rich('sponsor.data.rights', values)
        ]
      : [t.rich(`data.who.${group}`, values), t.rich(why, values), t.rich(`data.recipients.${group}`, values), t.rich('data.rights', values)];

  return (
    <dialog
      ref={dialog}
      aria-labelledby={titleId}
      onClose={(event) => {
        // Solo su propio cierre (React propaga el `close` de los diálogos): el foco vuelve a donde estaba.
        if (event.target === event.currentTarget) returnTo.current?.focus();
      }}
      className="m-auto max-h-[calc(100dvh-1rem)] w-[calc(100%-1rem)] max-w-lg overflow-y-auto rounded-3xl bg-white p-0 text-ink shadow-2xl backdrop:bg-varsity-navy-deep/70 sm:w-[calc(100%-2rem)]"
      data-testid="conditions-dialog"
    >
      <div className="flex flex-col gap-4 p-5 sm:p-6">
        <div className="flex items-start justify-between gap-3">
          <h2 id={titleId} ref={title} tabIndex={-1} className="font-corp text-xl font-extrabold text-varsity-navy focus:outline-none">
            {t('dialog.title')}
          </h2>
          <button type="button" onClick={() => dialog.current?.close()} aria-label={t('dialog.close')} className="inline-flex size-11 shrink-0 items-center justify-center rounded-lg text-xl font-bold text-ink-soft hover:bg-patio-rule">
            <span aria-hidden="true">{'✕'}</span>
          </button>
        </div>
        <section aria-labelledby={`${titleId}-accept`} className="flex flex-col gap-2">
          <h3 id={`${titleId}-accept`} className={HEADING}>
            {t('dialog.accept')}
          </h3>
          <ul className={LIST} data-testid="conditions-accept">
            {accept.map((item, index) => (
              <li key={index}>{item}</li>
            ))}
          </ul>
        </section>
        <section aria-labelledby={`${titleId}-data`} className="flex scroll-mt-4 flex-col gap-2">
          <h3 id={`${titleId}-data`} ref={dataHeading} tabIndex={-1} className={HEADING}>
            {t(facts.kind === 'SPONSOR' ? 'dialog.dataSponsor' : 'dialog.data')}
          </h3>
          <ul className={LIST} data-testid="conditions-data">
            {data.map((item, index) => (
              <li key={index}>{item}</li>
            ))}
          </ul>
        </section>
        <div className="flex flex-wrap items-center gap-x-4 border-t border-patio-rule pt-2">
          <Link href={facts.documentPath} target="_blank" rel="noopener" className={LINK}>
            {t('dialog.full')}
            <span className="sr-only">{` (${t('dialog.newTab')})`}</span>
          </Link>
          <Link href="/privacidad" target="_blank" rel="noopener" className={LINK}>
            {t('dialog.privacy')}
            <span className="sr-only">{` (${t('dialog.newTab')})`}</span>
          </Link>
        </div>
        {facts.version ? <p className="text-xs text-ink-soft">{t('dialog.version', { version: facts.version })}</p> : null}
        <button type="button" onClick={() => dialog.current?.close()} className="tactile-btn w-full rounded-2xl! py-3!">
          {t('dialog.close')}
        </button>
      </div>
    </dialog>
  );
});
