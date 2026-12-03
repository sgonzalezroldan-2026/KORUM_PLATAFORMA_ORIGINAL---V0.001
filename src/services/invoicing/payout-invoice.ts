import { payoutInvoiceLines, type PayoutRetained } from '@/core/finance/invoice-lines';
import { raiseAlert, resolveAlert } from '@/core/jobs/ops-alerts';
import { fiscalPlaceOf } from '@/core/onboarding/fiscal-address';
import { validateTaxId } from '@/core/tax/tax-id';
import type { Db } from '@/lib/db';
import type { InvoicingContext } from '@/services/payments/sponsor-fee-invoice';
import { issueCompleteInvoice } from './invoice.service';
import { loadInvoicingContext } from './invoicing-context';

/**
 * Factura completa de una liquidación a la entidad (Sprint 5.20b; decisiones 50 y 183): una sola factura por todo lo que KORUM retiene (comisión, mantenimiento
 * y pasarela), una línea por importe con su base y su cuota, las mismas que el asiento de la aprobación. Sale en la misma transacción que la aprobación,
 * firmada o entrega automática.
 *
 * **Nunca frena la liquidación:** sin los datos del emisor o sin un NIF válido de la entidad, el dinero sale igual y queda la alerta `INVOICE_PENDING` con lo
 * retenido, que la tarea `INVOICE_SUBMIT` reintenta. Sin domicilio fiscal la factura sale con lo que hay y la consola avisa (`INVOICE_RECIPIENT_INCOMPLETE`).
 */

export const payoutPendingKey = (payoutId: number) => `INVOICE_PENDING:EscrowPayout:${payoutId}`;
export const recipientIncompleteKey = (organizationId: string) => `INVOICE_RECIPIENT_INCOMPLETE:${organizationId}`;

/** Domicilio fiscal completo de una entidad para su factura: calle y número, código postal, municipio y provincia. `null` sin calle. */
export function fiscalAddressOf(organization: { fiscalAddress: string | null; postalCode: string | null; city: string | null; province: string }): string | null {
  const street = organization.fiscalAddress?.trim();
  if (!street) return null;
  // El mismo formato que ven la entidad y el Super-Admin en pantalla.
  return [street, fiscalPlaceOf(organization)].filter(Boolean).join(', ');
}

export interface PayoutInvoiceInput {
  payoutId: number;
  organizationId: string;
  initiativeTitle: string;
  retained: PayoutRetained;
  /** Si quien llama ya los tiene; si no, se leen dentro de la transacción. */
  invoicing?: InvoicingContext;
}

export type PayoutInvoiceOutcome = 'NONE' | 'ISSUED' | 'PENDING';

export async function issuePayoutInvoiceInTx(tx: Db, input: PayoutInvoiceInput, at: Date): Promise<PayoutInvoiceOutcome> {
  const lines = payoutInvoiceLines(input.retained);
  // Una campaña sin nada retenido (al 0 %, sin mantenimiento y con la pasarela cubierta por KORUM) no lleva factura.
  if (lines.length === 0) return 'NONE';
  const organization = await tx.organization.findUniqueOrThrow({ where: { id: input.organizationId }, select: { legalName: true, cif: true, fiscalAddress: true, postalCode: true, city: true, province: true } });
  const invoicing = input.invoicing ?? (await loadInvoicingContext(tx));
  const taxId = organization.cif ? validateTaxId(organization.cif) : null;
  if (!invoicing || !taxId?.valid) {
    const reason = invoicing ? 'RECIPIENT_TAX_ID' : 'ISSUER_MISSING';
    await raiseAlert(
      tx,
      { type: 'INVOICE_PENDING', severity: 'WARNING', dedupeKey: payoutPendingKey(input.payoutId), organizationId: input.organizationId, targetType: 'EscrowPayout', targetId: String(input.payoutId), detail: { payoutId: input.payoutId, reason, retained: { ...input.retained }, initiativeTitle: input.initiativeTitle } },
      at
    );
    return 'PENDING';
  }
  const address = fiscalAddressOf(organization);
  await issueCompleteInvoice(
    tx,
    {
      idempotencyKey: `invoice:payout:${input.payoutId}`,
      organizationId: input.organizationId,
      issuer: { taxId: invoicing.issuerTaxId, name: invoicing.issuerName },
      recipient: { name: organization.legalName, taxId: taxId.normalized, address },
      keyring: invoicing.keyring,
      concept: `Servicio de la plataforma KORUM · Liquidación de «${input.initiativeTitle}»`,
      lines,
      payoutId: input.payoutId
    },
    at
  );
  if (!address) {
    await raiseAlert(tx, { type: 'INVOICE_RECIPIENT_INCOMPLETE', severity: 'INFO', dedupeKey: recipientIncompleteKey(input.organizationId), organizationId: input.organizationId, targetType: 'Organization', targetId: input.organizationId, detail: { payoutId: input.payoutId } }, at);
  }
  await resolveAlert(tx, payoutPendingKey(input.payoutId), at);
  return 'ISSUED';
}
