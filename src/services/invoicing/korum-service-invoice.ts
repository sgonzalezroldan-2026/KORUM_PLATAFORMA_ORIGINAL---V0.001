import { serviceReference } from '@/core/finance/korum-payment-rules';
import { KORUM_VAT_BPS } from '@/core/finance/vat';
import { vatOnTopLine } from '@/core/finance/invoice-lines';
import { raiseAlert, resolveAlert } from '@/core/jobs/ops-alerts';
import { validateTaxId } from '@/core/tax/tax-id';
import type { Db } from '@/lib/db';
import { chargebackAlertDetail, chargebackAlertOf } from '@/services/debts/panel-payment-shared';
import type { InvoicingContext } from '@/services/payments/sponsor-fee-invoice';
import { issueCompleteInvoice, RectificationNotAllowedError, rectifyInvoice } from './invoice.service';
import { fiscalAddressOf, recipientIncompleteKey } from './payout-invoice';

/**
 * Factura completa del pago de un servicio que KORUM pidió a la entidad desde la consola (Sprint 5.20c4, decisión 233): una línea `KORUM_SERVICE` con la base que
 * escribió el Super-Admin y el 21 % encima, la misma base y la misma cuota que el asiento del cobro. Se liga al pago (`Invoice.entityDebtPaymentId`, que la base
 * solo deja en un pago de un servicio de la misma entidad) y sale en la transacción del aviso de PAYCOMET. Si el banco devuelve después ese pago, una
 * rectificativa `R1` la anula entera, en la transacción del contracargo. La aportación voluntaria no lleva factura (decisión 232).
 *
 * **Nunca frena el dinero:** sin los datos del emisor o sin un NIF válido de la entidad, el cobro (o el contracargo) se asienta igual y queda la alerta
 * `INVOICE_PENDING` (`INVOICE_PENDING:EntityDebtPayment:{id}`), que la tarea `INVOICE_SUBMIT` reintenta con lo guardado: lo que haga falta en ese momento (la
 * factura, su rectificativa o ninguna de las dos si el pago se cobró y se devolvió antes de poder facturarlo).
 */

export const serviceInvoicePendingKey = (paymentId: number): string => `INVOICE_PENDING:EntityDebtPayment:${paymentId}`;

/** `OUTSIDE`: la factura (o su rectificativa) se emitió fuera de la plataforma, y el Super-Admin cerró su alerta con una nota; la que la anule, también fuera. */
export type ServiceInvoiceOutcome = 'NONE' | 'ISSUED' | 'RECTIFIED' | 'PENDING' | 'OUTSIDE';

/**
 * Los pagos de servicios cuya factura pendiente cerró a mano el Super-Admin porque la emitió fuera de la plataforma (`EntityDebtPayment.invoiceOutsideAt`, que
 * pone el cierre con nota de su alerta `INVOICE_PENDING`; solo se admite con un NIF de la entidad que no vale o con el emisor cambiado, y se guarda en el pago
 * porque la alerta se borra a los 12 meses de cerrarse). Sin factura en la plataforma, no es que «no se llegara a emitir»: se emitió fuera y fuera se anula.
 */
export async function serviceInvoicesIssuedOutside(db: Db, paymentIds: readonly number[]): Promise<Set<number>> {
  if (paymentIds.length === 0) return new Set();
  const rows = await db.entityDebtPayment.findMany({ where: { id: { in: [...paymentIds] }, purpose: 'SERVICE', invoiceOutsideAt: { not: null } }, select: { id: true } });
  return new Set(rows.map((row) => row.id));
}

/**
 * El Super-Admin cerró con nota la factura pendiente de un pago de servicio porque la emitió fuera (la factura o, tras un contracargo, su rectificativa): el
 * pago lo guarda y la alerta del contracargo, si la hay, deja de decir que la rectificativa está pendiente. Va en la misma transacción que el cierre.
 */
export async function noteServiceInvoiceClosedOutsideInTx(tx: Db, dedupeKey: string, at: Date): Promise<void> {
  const paymentId = servicePaymentIdOfAlert(dedupeKey);
  if (paymentId === null) return;
  await tx.entityDebtPayment.updateMany({ where: { id: paymentId, purpose: 'SERVICE', invoiceOutsideAt: null }, data: { invoiceOutsideAt: at } });
  await refreshChargebackAlert(tx, paymentId, 'OUTSIDE');
}

/** El pago de un servicio cuya factura espera en esta alerta, o `null` si la alerta es de otra cosa. */
export function servicePaymentIdOfAlert(dedupeKey: string): number | null {
  const match = /^INVOICE_PENDING:EntityDebtPayment:(\d+)$/.exec(dedupeKey);
  return match?.[1] ? Number(match[1]) : null;
}

/** La alerta del contracargo del pago, si ya existe, dice lo que pasó con la factura después (un reintento emite la rectificativa que faltaba). */
async function refreshChargebackAlert(tx: Db, paymentId: number, invoice: 'RECTIFIED' | 'OUTSIDE'): Promise<void> {
  const { key } = chargebackAlertOf('SERVICE', paymentId);
  const detail = await chargebackAlertDetail(tx, key);
  if (detail.invoice === undefined || detail.invoice === invoice) return;
  await tx.opsAlert.updateMany({ where: { dedupeKey: key }, data: { detailJson: { ...(detail as Record<string, string | number | boolean | null>), invoice } } });
}

async function pending(tx: Db, payment: { id: number; organizationId: string; appliedCents: number }, reason: string, at: Date): Promise<'PENDING'> {
  await raiseAlert(
    tx,
    { type: 'INVOICE_PENDING', severity: 'WARNING', dedupeKey: serviceInvoicePendingKey(payment.id), organizationId: payment.organizationId, targetType: 'EntityDebtPayment', targetId: String(payment.id), detail: { debtPaymentId: payment.id, reason, totalCents: payment.appliedCents } },
    at
  );
  return 'PENDING';
}

/**
 * Pone al día la factura del pago de un servicio: la emite si se cobró y aún no la tiene, la rectifica entera si el banco lo devolvió y no está anulada, y cierra
 * la alerta si ya no queda nada que hacer. Quien llama tiene el pago bloqueado (el aviso de PAYCOMET, o el reintento, que lo bloquea aquí).
 */
export async function syncServiceInvoiceInTx(tx: Db, paymentId: number, invoicing: InvoicingContext | undefined, at: Date): Promise<ServiceInvoiceOutcome> {
  await tx.entityDebtPayment.updateMany({ where: { id: paymentId }, data: { updatedAt: at } });
  const payment = await tx.entityDebtPayment.findUnique({
    where: { id: paymentId },
    select: {
      id: true,
      organizationId: true,
      purpose: true,
      status: true,
      appliedCents: true,
      invoiceOutsideAt: true,
      serviceRequest: { select: { id: true, concept: true, baseCents: true, vatCents: true } },
      invoices: { where: { invoiceType: 'F1' }, select: { id: true, totalAmountCents: true, rectifications: { select: { totalAmountCents: true } } }, take: 1 }
    }
  });
  const request = payment?.serviceRequest;
  const charged = payment !== null && payment.purpose === 'SERVICE' && request !== null && request !== undefined && payment.appliedCents > 0 && (payment.status === 'COMPLETED' || payment.status === 'CHARGEBACK');
  if (!payment || !request || !charged) {
    await resolveAlert(tx, serviceInvoicePendingKey(paymentId), at);
    return 'NONE';
  }
  const invoice = payment.invoices[0];
  // Emitida fuera de la plataforma (la factura o su rectificativa): la marca manda, también si un reintento ya había leído la alerta abierta antes del cierre
  // con nota. No se emite ni se rectifica nada aquí (sería un documento fiscal duplicado) y la alerta no se vuelve a abrir.
  if (payment.invoiceOutsideAt !== null) {
    await resolveAlert(tx, serviceInvoicePendingKey(paymentId), at);
    if (payment.status === 'CHARGEBACK') await refreshChargebackAlert(tx, paymentId, 'OUTSIDE');
    return 'OUTSIDE';
  }
  if (payment.status === 'CHARGEBACK') {
    const left = invoice ? invoice.totalAmountCents + invoice.rectifications.reduce((sum, row) => sum + row.totalAmountCents, 0) : 0;
    // Sin factura emitida (estaba pendiente) o ya anulada: no hay nada que rectificar.
    if (!invoice || left <= 0) {
      await resolveAlert(tx, serviceInvoicePendingKey(paymentId), at);
      return 'NONE';
    }
    if (!invoicing) return pending(tx, payment, 'ISSUER_MISSING', at);
    try {
      await rectifyInvoice(tx, { invoiceId: invoice.id, issuerTaxId: invoicing.issuerTaxId, issuerName: invoicing.issuerName, keyring: invoicing.keyring, concept: `Anulación del servicio ${serviceReference(request.id)}: un contracargo devolvió su pago` }, at);
    } catch (error) {
      if (!(error instanceof RectificationNotAllowedError)) throw error;
      return pending(tx, payment, 'ISSUER_CHANGED', at);
    }
    await resolveAlert(tx, serviceInvoicePendingKey(paymentId), at);
    await refreshChargebackAlert(tx, paymentId, 'RECTIFIED');
    return 'RECTIFIED';
  }
  if (invoice) {
    await resolveAlert(tx, serviceInvoicePendingKey(paymentId), at);
    return 'NONE';
  }
  const organization = await tx.organization.findUniqueOrThrow({ where: { id: payment.organizationId }, select: { legalName: true, cif: true, fiscalAddress: true, postalCode: true, city: true, province: true } });
  const taxId = organization.cif ? validateTaxId(organization.cif) : null;
  if (!invoicing) return pending(tx, payment, 'ISSUER_MISSING', at);
  if (!taxId?.valid) return pending(tx, payment, 'RECIPIENT_TAX_ID', at);
  const line = vatOnTopLine('KORUM_SERVICE', request.baseCents, KORUM_VAT_BPS);
  // El asiento del cobro y la fila del servicio llevan la misma cuota (la base de datos la recalcula igual): si no, no se factura algo que no cuadra.
  if (line.taxAmountCents !== request.vatCents || line.totalAmountCents !== payment.appliedCents) throw new RangeError(`La factura del servicio ${serviceReference(request.id)} no cuadra con su cobro.`);
  const address = fiscalAddressOf(organization);
  await issueCompleteInvoice(
    tx,
    {
      idempotencyKey: `invoice:korum-service:${payment.id}`,
      organizationId: payment.organizationId,
      issuer: { taxId: invoicing.issuerTaxId, name: invoicing.issuerName },
      recipient: { name: organization.legalName, taxId: taxId.normalized, address },
      keyring: invoicing.keyring,
      concept: `${request.concept} (${serviceReference(request.id)})`,
      lines: [line],
      entityDebtPaymentId: payment.id
    },
    at
  );
  if (!address) {
    await raiseAlert(tx, { type: 'INVOICE_RECIPIENT_INCOMPLETE', severity: 'INFO', dedupeKey: recipientIncompleteKey(payment.organizationId), organizationId: payment.organizationId, targetType: 'Organization', targetId: payment.organizationId, detail: { debtPaymentId: payment.id } }, at);
  }
  await resolveAlert(tx, serviceInvoicePendingKey(paymentId), at);
  return 'ISSUED';
}
