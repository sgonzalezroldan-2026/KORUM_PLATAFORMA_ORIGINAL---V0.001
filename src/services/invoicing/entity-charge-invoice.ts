import { entityChargeInvoiceLines, type EntityChargeAmounts } from '@/core/finance/entity-refund-charge';
import { raiseAlert, resolveAlert } from '@/core/jobs/ops-alerts';
import { validateTaxId } from '@/core/tax/tax-id';
import type { Db } from '@/lib/db';
import type { InvoicingContext } from '@/services/payments/sponsor-fee-invoice';
import { issueCompleteInvoice } from './invoice.service';
import { loadInvoicingContext } from './invoicing-context';
import { fiscalAddressOf, recipientIncompleteKey } from './payout-invoice';

/**
 * Factura completa del cargo a la entidad por las devoluciones que provocó (Sprint 5.20b2; decisiones 179 y 180): se emite cuando el cargo nace, en la misma
 * transacción que su asiento, con una línea por importe (la gestión devuelta con su IVA dentro; la pasarela y el coste de devolver con su IVA encima), las
 * mismas bases y cuotas que el asiento. Es aparte de la de la liquidación: una venta que se queda sin dinero no tiene liquidación y su cargo es todo deuda.
 *
 * **Nunca frena el cargo:** sin los datos del emisor o sin un NIF válido de la entidad, el cargo nace igual y queda la alerta `INVOICE_PENDING`, que la tarea
 * `INVOICE_SUBMIT` reintenta leyendo el cargo guardado. Sin domicilio fiscal, sale con lo que hay y la consola avisa (`INVOICE_RECIPIENT_INCOMPLETE`).
 */

export const entityChargePendingKey = (chargeId: number) => `INVOICE_PENDING:EntityRefundCharge:${chargeId}`;

export interface EntityChargeInvoiceInput {
  chargeId: number;
  organizationId: string;
  initiativeTitle: string;
  amounts: EntityChargeAmounts;
  invoicing?: InvoicingContext;
}

export async function issueEntityChargeInvoiceInTx(tx: Db, input: EntityChargeInvoiceInput, at: Date): Promise<'NONE' | 'ISSUED' | 'PENDING'> {
  const lines = entityChargeInvoiceLines(input.amounts);
  if (lines.length === 0) return 'NONE';
  const organization = await tx.organization.findUniqueOrThrow({ where: { id: input.organizationId }, select: { legalName: true, cif: true, fiscalAddress: true, postalCode: true, city: true, province: true } });
  const invoicing = input.invoicing ?? (await loadInvoicingContext(tx));
  const taxId = organization.cif ? validateTaxId(organization.cif) : null;
  if (!invoicing || !taxId?.valid) {
    const reason = invoicing ? 'RECIPIENT_TAX_ID' : 'ISSUER_MISSING';
    // El importe se relee del cargo guardado al reintentar: la alerta solo dice cuál y por qué.
    await raiseAlert(
      tx,
      { type: 'INVOICE_PENDING', severity: 'WARNING', dedupeKey: entityChargePendingKey(input.chargeId), organizationId: input.organizationId, targetType: 'EntityRefundCharge', targetId: String(input.chargeId), detail: { chargeId: input.chargeId, reason, totalCents: input.amounts.totalCents } },
      at
    );
    return 'PENDING';
  }
  const address = fiscalAddressOf(organization);
  await issueCompleteInvoice(
    tx,
    {
      idempotencyKey: `invoice:entity-charge:${input.chargeId}`,
      organizationId: input.organizationId,
      issuer: { taxId: invoicing.issuerTaxId, name: invoicing.issuerName },
      recipient: { name: organization.legalName, taxId: taxId.normalized, address },
      keyring: invoicing.keyring,
      concept: `Devoluciones provocadas por la entidad · «${input.initiativeTitle}»`,
      lines,
      entityRefundChargeId: input.chargeId
    },
    at
  );
  if (!address) {
    await raiseAlert(tx, { type: 'INVOICE_RECIPIENT_INCOMPLETE', severity: 'INFO', dedupeKey: recipientIncompleteKey(input.organizationId), organizationId: input.organizationId, targetType: 'Organization', targetId: input.organizationId, detail: { chargeId: input.chargeId } }, at);
  }
  await resolveAlert(tx, entityChargePendingKey(input.chargeId), at);
  return 'ISSUED';
}

/** Reintento de la tarea `INVOICE_SUBMIT`: con el cargo guardado (sus importes no cambian) y el título de su venta. */
export async function retryEntityChargeInvoiceInTx(tx: Db, chargeId: number, invoicing: InvoicingContext, at: Date): Promise<'NONE' | 'ISSUED' | 'PENDING'> {
  const charge = await tx.entityRefundCharge.findUnique({ where: { id: chargeId }, include: { initiative: { select: { title: true } } } });
  const result = charge ? await issueEntityChargeInvoiceInTx(tx, { chargeId, organizationId: charge.organizationId, initiativeTitle: charge.initiative.title, amounts: charge, invoicing }, at) : 'NONE';
  // Sin nada que facturar no hay factura pendiente: su alerta se cierra, para que no se quede abierta para siempre en la consola.
  if (result === 'NONE') await resolveAlert(tx, entityChargePendingKey(chargeId), at);
  return result;
}
