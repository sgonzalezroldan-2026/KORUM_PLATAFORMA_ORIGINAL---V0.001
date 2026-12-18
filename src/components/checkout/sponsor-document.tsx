import { getFormatter, getTranslations } from 'next-intl/server';
import QRCode from 'qrcode';
import { KorumLogo } from '@/components/brand/korum-logo';
import { CurrencyText } from '@/components/ui/currency-text';
import { formatCents } from '@/core/finance/money';
import { isLey49Verified } from '@/core/tax/donation-document';
import { isTestQrUrl } from '@/core/tax/verifactu/huella';
import type { Locale } from '@/i18n/routing';
import { Link } from '@/i18n/navigation';
import { SPONSOR_DOCUMENTS, SPONSOR_ENTITY_INVOICE_DOWNLOAD, sponsorDocumentPath, type SponsorDocumentKind } from '@/lib/seo/portal-routes';
import type { SponsorshipDocuments } from '@/repositories/sponsorship.repository';
import { PrintButton } from './print-button';
import { SponsorPoster } from './sponsor-poster';

/**
 * Documentos de un patrocinio (Sprints 3.5 y 4.2b, QA-F05), en una hoja limpia para imprimir o guardar. El **justificante** acredita que el 100 % del
 * nivel llega íntegro a la entidad; la **factura** es la de KORUM por su gestión publicitaria (fee + IVA), registrada en Veri*factu, y la
 * **rectificativa** la anula si el centro no admitió al comercio: nunca se mezclan los importes. El **cartel** es para el escaparate. Todos se abren
 * con el mismo enlace firmado del pedido; el CIF o NIF ya viene descifrado, solo para quien lo tiene.
 *
 * Un comercio que **dona** (Sprint 5.16a, decisión 23) no tiene categoría ni cartel: su justificante es un **certificado de donación** si la entidad tiene la
 * Ley 49/2002 acreditada (art. 24: donante y entidad, que la entidad está entre las del art. 16, fecha, importe, destino e irrevocabilidad) y, si no, un
 * justificante de donación sin efectos fiscales.
 */

interface Props {
  kind: SponsorDocumentKind;
  locale: Locale;
  documents: SponsorshipDocuments;
  /** CIF o NIF del comercio, descifrado en servidor. */
  taxId: string;
  /** Razón social del emisor del ajuste de la consola: solo para facturas anteriores al 4.2b, que no la guardaban. */
  issuerName?: string;
  /** `?pedido=&sig=` con la firma del pedido, para pasar de un documento a otro; `null` si se entró con la firma del cartel (solo abre el cartel). */
  query: string | null;
  /** `?pedido=&sig=` con la firma propia del cartel: el enlace al cartel es el que se comparte y no abre los documentos fiscales. */
  posterQuery: string;
  /** URL pública absoluta del directorio de comercios de la entidad (el QR del cartel). */
  directoryUrl: string;
  /** «Comercio amigo desde…» del cartel (decisión 270): solo en modo publicidad. */
  tenure?: { sinceYear: number; courses: number } | null;
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-0.5 border-b border-patio-rule py-2 sm:grid-cols-[12rem_1fr] sm:gap-3">
      <dt className="text-sm font-bold text-ink-soft">{label}</dt>
      <dd className="font-semibold text-ink wrap-anywhere">{children}</dd>
    </div>
  );
}

type Invoice = NonNullable<SponsorshipDocuments['sponsor']>['invoices'][number];

async function InvoiceSheet({ invoice, locale, documents, taxId, issuerName }: { invoice: Invoice; locale: Locale; documents: SponsorshipDocuments; taxId: string; issuerName?: string }) {
  const t = await getTranslations({ locale, namespace: 'portal.sponsorDocs' });
  const format = await getFormatter({ locale });
  // El QR tributario solo va en las facturas que se envían a la AEAT (Sprint 5.23, decisión 246): con el envío apagado no lleva ni QR ni leyenda.
  const qrSvg = invoice.verifactuQrUrl ? await QRCode.toString(invoice.verifactuQrUrl, { type: 'svg', errorCorrectionLevel: 'M', margin: 2 }) : null;
  const date = (value: Date) => format.dateTime(value, { dateStyle: 'long', timeZone: 'Europe/Madrid' });
  return (
    <>
      {qrSvg && invoice.verifactuQrUrl ? (
        // Al principio de la factura y centrado, con «QR tributario:» encima y la frase de Veri*factu debajo (especificaciones del QR de la AEAT, versión 0.5.0).
        <div className="flex flex-col items-center gap-1 rounded-xl border border-patio-rule p-3 text-center" data-testid="invoice-verifactu-qr">
          <p className="font-bold text-varsity-navy">{t('factura.qrTitle')}</p>
          <div role="img" aria-label={t('factura.qrLabel')} className="size-36 [&>svg]:size-full" dangerouslySetInnerHTML={{ __html: qrSvg }} />
          <p className="font-bold text-varsity-navy">{t('factura.verifactu')}</p>
          <a href={invoice.verifactuQrUrl} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center font-bold text-sky-800 underline print:hidden">
            {t(isTestQrUrl(invoice.verifactuQrUrl) ? 'factura.verifyTest' : 'factura.verify')}
          </a>
        </div>
      ) : null}
      <dl>
        <Row label={t('factura.number')}>
          <span className="font-mono" data-testid="invoice-number">
            {invoice.invoiceNumber}
          </span>
        </Row>
        {invoice.rectifiesInvoice ? (
          <Row label={t('rectificativa.rectifies')}>
            <span className="font-mono">{invoice.rectifiesInvoice.invoiceNumber}</span>
          </Row>
        ) : null}
        <Row label={t('factura.date')}>{date(invoice.issuedAt)}</Row>
        <Row label={t('factura.issuer')}>{invoice.issuerName ?? issuerName ?? t('factura.issuerFallback')}</Row>
        <Row label={t('factura.issuerTaxId')}>
          <span className="font-mono">{invoice.issuerTaxId}</span>
        </Row>
        <Row label={t('factura.recipient')}>{documents.sponsor?.name}</Row>
        <Row label={t('factura.recipientTaxId')}>
          <span className="font-mono">{taxId}</span>
        </Row>
        <Row label={t('factura.concept')}>{invoice.concept}</Row>
        <Row label={t('factura.base')}>
          <CurrencyText cents={invoice.baseAmountCents} />
        </Row>
        <Row label={t('factura.vat', { rate: format.number(invoice.taxRateBps / 100) })}>
          <CurrencyText cents={invoice.taxAmountCents} />
        </Row>
        <Row label={t('factura.total')}>
          <CurrencyText cents={invoice.totalAmountCents} className="font-corp text-lg font-extrabold text-varsity-navy" />
        </Row>
      </dl>
    </>
  );
}

export async function SponsorDocument({ kind, locale, documents, taxId, issuerName, query, posterQuery, directoryUrl, tenure = null }: Props) {
  const t = await getTranslations({ locale, namespace: 'portal.sponsorDocs' });
  const format = await getFormatter({ locale });
  const { sponsor } = documents;
  const invoice = sponsor?.invoices.find((entry) => entry.invoiceType === 'F1') ?? null;
  const rectifying = sponsor?.invoices.find((entry) => entry.invoiceType === 'R1') ?? null;
  const date = (value: Date) => format.dateTime(value, { dateStyle: 'long', timeZone: 'Europe/Madrid' });
  // Un contracargo solo llega aquí con la disputa ganada (N36): se mantiene como si nada.
  const returned = documents.status !== 'COMPLETED' && documents.status !== 'CHARGEBACK';
  const donation = sponsor?.mode === 'DONATION';
  // Un cobro devuelto, o contracargado sin ganar la disputa (esos no llegan aquí), ya no es un donativo irrevocable: nunca lleva el certificado (auditoría de
  // seguridad del 5.16a, H3).
  const certificate = donation && !returned && isLey49Verified(documents.organization);
  // Si su campaña ya había cerrado o su dinero se reasignó, el destino es la entidad: sus campañas y actividades (art. 24.1 de la Ley 49/2002).
  const elsewhere = sponsor !== null && sponsor.reassignedCents > 0;
  // Solo se ofrecen los documentos que existen: la rectificativa, si se devolvió con factura; el cartel, mientras el comercio esté aprobado y sea de publicidad.
  // La factura de la entidad, solo en publicidad (Sprint 5.16c): la emite y la sube la entidad tras admitirlo.
  const available = SPONSOR_DOCUMENTS.filter((entry) =>
    entry === 'rectificativa' ? rectifying !== null : entry === 'cartel' ? sponsor?.status === 'APPROVED' && !donation : entry === 'factura-entidad' ? !donation && (sponsor?.entityVatCents ?? 0) > 0 : true
  );
  const titleOf = (entry: SponsorDocumentKind) => (entry === 'justificante' && donation ? t(certificate ? 'donation.certificateTitle' : 'donation.receiptTitle') : t(`${entry}.title`));
  const shownInvoice = kind === 'rectificativa' ? rectifying : invoice;

  return (
    <article className="korum-trust-vault mx-auto max-w-2xl space-y-4 p-6 print:border-0 print:shadow-none" aria-labelledby="document-title" data-testid={`sponsor-${kind}`}>
      <header className="flex items-center justify-between gap-3 border-b-2 border-varsity-navy pb-3">
        <KorumLogo size={40} />
        <p className="text-end text-sm font-bold text-ink-soft">{t('platform')}</p>
      </header>
      <h1 id="document-title" className="font-corp text-2xl font-extrabold text-varsity-navy">
        {titleOf(kind)}
      </h1>
      {returned && kind !== 'rectificativa' ? (
        <p role="status" className="rounded-xl bg-amber-100 p-3 font-bold text-amber-950">
          {t('returned')}
        </p>
      ) : null}

      {kind === 'cartel' ? (
        <SponsorPoster locale={locale} documents={documents} directoryUrl={directoryUrl} tenure={tenure} />
      ) : kind === 'factura-entidad' ? (
        sponsor?.entityInvoiceAt && query !== null ? (
          <div className="space-y-3">
            <p className="text-ink">{t('factura-entidad.ready', { entity: documents.organization.legalName, date: date(sponsor.entityInvoiceAt) })}</p>
            <a href={`${SPONSOR_ENTITY_INVOICE_DOWNLOAD}${query}`} rel="noreferrer" className="inline-flex min-h-11 items-center rounded-xl bg-varsity-navy px-4 font-bold text-white hover:bg-varsity-navy/90 print:hidden" data-testid="entity-invoice-download">
              {t('factura-entidad.download')}
            </a>
            <p className="text-sm text-ink-soft">{t('factura-entidad.issuedBy', { entity: documents.organization.legalName })}</p>
          </div>
        ) : (
          <p role="status" className="rounded-xl bg-patio-cream p-4 text-ink">
            {t('factura-entidad.none', { entity: documents.organization.legalName })}
          </p>
        )
      ) : kind === 'justificante' && donation ? (
        <>
          <dl>
            <Row label={t('donation.donor')}>{sponsor?.name}</Row>
            <Row label={t('justificante.taxId')}>
              <span className="font-mono">{taxId}</span>
            </Row>
            <Row label={t('donation.entity')}>{documents.organization.legalName}</Row>
            {documents.organization.cif ? (
              <Row label={t('donation.entityTaxId')}>
                <span className="font-mono">{documents.organization.cif}</span>
              </Row>
            ) : null}
            <Row label={t('donation.destination')}>{elsewhere ? t('donation.destinationEntity', { entity: documents.organization.legalName }) : documents.initiative.title}</Row>
            <Row label={t('donation.amount')}>
              <CurrencyText cents={documents.amountCents} className="font-corp text-lg font-extrabold text-varsity-navy" />
            </Row>
            <Row label={t('donation.date')}>{date(documents.createdAt)}</Row>
          </dl>
          <p className="rounded-xl bg-emerald-50 p-3 text-sm font-semibold text-emerald-950">{t('donation.whole', { amount: formatCents(documents.amountCents, locale) })}</p>
          <p className="text-sm text-ink-soft">
            {returned
              ? t('donation.receiptReturnedText', { entity: documents.organization.legalName })
              : certificate
                ? t('donation.certificateText', {
                    entity: documents.organization.legalName,
                    taxId: documents.organization.cif ?? '',
                    hasTaxId: documents.organization.cif ? 'yes' : 'no',
                    destination: elsewhere ? t('donation.destinationEntity', { entity: documents.organization.legalName }) : documents.initiative.title
                  })
                : t('donation.receiptText', { entity: documents.organization.legalName })}
          </p>
        </>
      ) : kind === 'justificante' ? (
        <>
          <dl>
            <Row label={t('justificante.sponsor')}>{sponsor?.name}</Row>
            <Row label={t('justificante.taxId')}>
              <span className="font-mono">{taxId}</span>
            </Row>
            <Row label={t('justificante.recipient')}>{documents.organization.legalName}</Row>
            {sponsor?.renewedFromId ? (
              <Row label={t('justificante.destination')}>{t('justificante.renewal')}</Row>
            ) : sponsor && sponsor.initiativeId === null ? (
              <Row label={t('justificante.destination')}>{t('justificante.schoolFund', { entity: documents.organization.legalName })}</Row>
            ) : (
              <>
                <Row label={t('justificante.initiative')}>{documents.initiative.title}</Row>
                <Row label={t('justificante.destination')}>{sponsor?.isMatchingPool ? t('justificante.pool') : t('justificante.escrow')}</Row>
              </>
            )}
            <Row label={t('justificante.category')}>{t(`level.${sponsor?.categoryLevel ?? 'PLATA'}`)}</Row>
            <Row label={t('justificante.amount')}>
              <CurrencyText cents={documents.amountCents} className="font-corp text-lg font-extrabold text-varsity-navy" />
            </Row>
            <Row label={t('justificante.date')}>{date(documents.createdAt)}</Row>
          </dl>
          <p className="rounded-xl bg-emerald-50 p-3 text-sm font-semibold text-emerald-950">
            {t(sponsor && sponsor.initiativeId === null ? 'justificante.wholeSchool' : sponsor?.renewedFromId ? 'justificante.wholeRenewal' : 'justificante.whole', { amount: formatCents(documents.amountCents, locale) })}
          </p>
          <p className="text-sm text-ink-soft">{t('justificante.notInvoice')}</p>
        </>
      ) : shownInvoice ? (
        <>
          {kind === 'rectificativa' ? <p className="rounded-xl bg-amber-50 p-3 text-sm font-semibold text-amber-950">{t('rectificativa.explain')}</p> : null}
          <InvoiceSheet invoice={shownInvoice} locale={locale} documents={documents} taxId={taxId} issuerName={issuerName} />
        </>
      ) : (
        <p role="status" className="rounded-xl bg-patio-cream p-4 text-ink">
          {t(kind === 'rectificativa' ? 'rectificativa.none' : 'factura.none')}
        </p>
      )}

      {query !== null && available.length > 1 ? (
        <nav aria-label={t('otherDocuments')} className="border-t border-patio-rule pt-3 print:hidden">
          <ul className="flex flex-wrap gap-2">
            {available
              .filter((entry) => entry !== kind)
              .map((entry) => (
                <li key={entry}>
                  <Link href={`${sponsorDocumentPath(documents.organization.slug, entry)}${entry === 'cartel' ? posterQuery : query}`} className="inline-flex min-h-11 items-center rounded-xl border-2 border-varsity-navy/30 bg-white px-3 font-bold text-varsity-navy hover:border-varsity-navy">
                    {titleOf(entry)}
                  </Link>
                </li>
              ))}
          </ul>
        </nav>
      ) : null}
      <PrintButton label={t('print')} />
    </article>
  );
}
