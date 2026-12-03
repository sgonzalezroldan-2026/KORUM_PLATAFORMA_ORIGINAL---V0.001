import type { Keyring } from '@/core/security/crypto';
import { SPONSOR_FEE_VAT_BPS } from '@/core/sponsors/sponsorship-rules';
import { openSponsorTaxId } from '@/core/tax/tax-id-vault';
import type { Db } from '@/lib/db';
import { issueInvoice } from '@/services/invoicing/invoice.service';
import { PaymentReconciliationError } from './payment-reversals';

/**
 * Lo necesario para facturar dentro del cobro. Sin el NIF emisor o sin la razón social el webhook falla y se reintenta: no se asienta un fee que no
 * se pueda facturar.
 */
export interface InvoicingContext {
  issuerTaxId: string;
  /** Razón social del emisor (`invoicing.issuerName`): la llevan la factura y la rectificativa impresas. */
  issuerName: string;
  keyring: Keyring;
}

export type SponsorRow = Awaited<ReturnType<Db['sponsor']['findUniqueOrThrow']>>;

/** Factura de la gestión de KORUM de este cobro (una por patrocinio: cada renovación es una fila nueva con su propia factura). */
export async function issueFeeInvoice(tx: Db, sponsor: SponsorRow, order: string, occurredAt: Date, invoicing: InvoicingContext | undefined, renewal: boolean): Promise<void> {
  if (sponsor.feeGeneratedCents <= 0) return;
  if (!invoicing) throw new PaymentReconciliationError(`Cobro ${order}: falta el NIF emisor para facturar el fee del patrocinio.`);
  const organization = await tx.organization.findUniqueOrThrow({ where: { id: sponsor.organizationId }, select: { name: true } });
  await issueInvoice(
    tx,
    {
      idempotencyKey: `sponsor:fee:${sponsor.id}`,
      organizationId: sponsor.organizationId,
      issuerTaxId: invoicing.issuerTaxId,
      issuerName: invoicing.issuerName,
      // La razón social y el domicilio de facturación, si el comercio dio unos distintos de su nombre y su dirección (Sprint 5.16b).
      recipientName: sponsor.billingName.trim() || sponsor.name,
      recipientAddress: sponsor.billingAddress.trim() || sponsor.address.trim() || null,
      recipientTaxId: sponsor.cifEnc ? openSponsorTaxId(invoicing.keyring, { organizationId: sponsor.organizationId, cifEnc: sponsor.cifEnc, cifKeyVersion: sponsor.cifKeyVersion }) : '',
      keyring: invoicing.keyring,
      concept:
        sponsor.mode === 'DONATION'
          ? `Servicio de gestión de la donación de un comercio · ${organization.name}`
          : `Servicio de gestión · Comercio amigo ${sponsor.categoryLevel}${renewal ? ' · Renovación anual' : sponsor.amplifiesId !== null ? ' · Ampliación' : ''} · ${organization.name}`,
      baseAmountCents: sponsor.feeGeneratedCents,
      taxRateBps: SPONSOR_FEE_VAT_BPS,
      sponsorId: sponsor.id
    },
    occurredAt
  );
}
