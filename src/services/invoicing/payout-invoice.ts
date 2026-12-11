import { payoutInvoiceLines, type PayoutRetained } from '@/core/finance/invoice-lines';
import { raiseAlert } from '@/core/jobs/ops-alerts';
import type { Db } from '@/lib/db';
import { loadInvoicingContext, type InvoicingContext } from './invoicing-context';
import { issueOrganizationInvoiceInTx, loadInvoiceRecipient } from './organization-invoice';

/**
 * Factura completa de una liquidación a la entidad (Sprint 5.20b; decisiones 50 y 183): una sola factura por todo lo que KORUM retiene (comisión, mantenimiento
 * y pasarela), una línea por importe con su base y su cuota, las mismas que el asiento de la aprobación. Sale en la misma transacción que la aprobación,
 * firmada o entrega automática.
 *
 * **Nunca frena la liquidación:** sin los datos del emisor o sin un NIF válido de la entidad, el dinero sale igual y queda la alerta `INVOICE_PENDING` con lo
 * retenido, que la tarea `INVOICE_SUBMIT` reintenta. Sin domicilio fiscal la factura sale con lo que hay y la consola avisa (`INVOICE_RECIPIENT_INCOMPLETE`).
 */

export const payoutPendingKey = (payoutId: number) => `INVOICE_PENDING:EscrowPayout:${payoutId}`;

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
  const { organization, taxId } = await loadInvoiceRecipient(tx, input.organizationId);
  const invoicing = input.invoicing ?? (await loadInvoicingContext(tx));
  if (!invoicing || !taxId?.valid) {
    const reason = invoicing ? 'RECIPIENT_TAX_ID' : 'ISSUER_MISSING';
    await raiseAlert(
      tx,
      { type: 'INVOICE_PENDING', severity: 'WARNING', dedupeKey: payoutPendingKey(input.payoutId), organizationId: input.organizationId, targetType: 'EscrowPayout', targetId: String(input.payoutId), detail: { payoutId: input.payoutId, reason, retained: { ...input.retained }, initiativeTitle: input.initiativeTitle } },
      at
    );
    return 'PENDING';
  }
  await issueOrganizationInvoiceInTx(
    tx,
    {
      organizationId: input.organizationId,
      invoicing,
      organization,
      taxIdNormalized: taxId.normalized,
      pendingKey: payoutPendingKey(input.payoutId),
      incompleteDetail: { payoutId: input.payoutId },
      invoice: { idempotencyKey: `invoice:payout:${input.payoutId}`, concept: `Servicio de la plataforma KORUM · Liquidación de «${input.initiativeTitle}»`, lines, payoutId: input.payoutId }
    },
    at
  );
  return 'ISSUED';
}
