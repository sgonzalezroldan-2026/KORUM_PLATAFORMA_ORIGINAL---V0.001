import { z } from 'zod';
import { resolveAlert } from '@/core/jobs/ops-alerts';
import { inTransaction, type Db } from '@/lib/db';
import { retryEntityDebtInvoiceInTx } from './chargeback-fee-invoice';
import { retryEntityChargeInvoiceInTx } from './entity-charge-invoice';
import { RectificationNotAllowedError, rectifyInvoice } from './invoice.service';
import type { InvoicingContext } from '@/services/payments/sponsorship-events';
import { loadInvoicingContext } from './invoicing-context';
import { syncServiceInvoiceInTx } from './korum-service-invoice';
import { issuePayoutInvoiceInTx, recipientIncompleteKey } from './payout-invoice';
import { syncPurchaseInvoiceInTx } from './purchase-invoices';

/**
 * Las facturas que no pudieron salir con su asiento (Sprint 5.20b, decisión 183): la tarea `INVOICE_SUBMIT` las vuelve a intentar cada día, antes de enviar las
 * pendientes a Veri*factu, y cierra cada alerta al emitir su factura. Lo mismo con la rectificativa de un comercio devuelto que quedó pendiente (Sprint 4.2b) y
 * con el aviso de una entidad sin domicilio fiscal, que se cierra solo cuando la entidad lo escribe. Las que no se pueden emitir (otro NIF emisor, una entidad sin NIF
 * válido) pasan al final de la cola en cada intento (`lastSeenAt`): nunca dejan sin turno a las que vienen detrás. La rectificativa del contracargo de un comercio no
 * se reintenta: la decide el Super-Admin (decisión 182).
 */

/**
 * Lo retenido que guardó la alerta. `selfBoostCents` (Sprint 5.21) es la bonificación del Auto-Impulso: sin ella, el reintento facturaría la comisión entera que
 * el asiento no cobró. Una alerta de antes del sprint no la tiene: 0. Nunca pasa de la comisión (decisión 81): un detalle que lo hiciera no es válido y la alerta
 * sigue pendiente, en lugar de cortar la tanda.
 */
const retainedSchema = z
  .object({ bracketFeeCents: z.number().int().min(0), selfBoostCents: z.number().int().min(0).default(0), maintFeeCents: z.number().int().min(0), gatewayInGoalCents: z.number().int().min(0) })
  .refine((retained) => retained.selfBoostCents <= retained.bracketFeeCents);
const payoutDetailSchema = z.object({ retained: retainedSchema, initiativeTitle: z.string() });
const rectifyDetailSchema = z.object({ cause: z.enum(['REFUND', 'CHARGEBACK']) });

export interface RetryResult {
  issued: number;
  stillPending: number;
}

export async function retryPendingInvoices(db: Db, now: Date, limit: number): Promise<RetryResult> {
  const result: RetryResult = { issued: 0, stillPending: 0 };
  // Todas las entidades con el aviso abierto que ya escribieron su domicilio, de una vez: una por entidad, así que son pocas.
  const incomplete = await db.opsAlert.findMany({ where: { type: 'INVOICE_RECIPIENT_INCOMPLETE', status: 'OPEN', organizationId: { not: null } }, select: { organizationId: true } });
  const withAddress = await db.organization.findMany({ where: { id: { in: incomplete.flatMap(({ organizationId }) => (organizationId ? [organizationId] : [])) }, fiscalAddress: { not: null } }, select: { id: true, fiscalAddress: true } });
  for (const organization of withAddress) {
    if (organization.fiscalAddress?.trim()) await resolveAlert(db, recipientIncompleteKey(organization.id), now);
  }

  const alerts = await db.opsAlert.findMany({
    where: { OR: [{ type: 'INVOICE_PENDING' }, { type: 'INVOICE_RECTIFY_PENDING', detailJson: { path: ['cause'], equals: 'REFUND' } }], status: 'OPEN' },
    orderBy: [{ lastSeenAt: 'asc' }, { id: 'asc' }],
    take: limit,
    select: { type: true, dedupeKey: true, targetType: true, targetId: true, organizationId: true, detailJson: true }
  });
  if (alerts.length === 0) return result;
  // Se leen antes de abrir cada transacción, como en el webhook. Sin ellos no hay nada que intentar.
  const invoicing = await loadInvoicingContext(db);
  if (!invoicing) return { issued: 0, stillPending: alerts.length };

  for (const alert of alerts) {
    if (await retryOne(db, alert, invoicing, now)) result.issued += 1;
    else result.stillPending += 1;
    // Si sigue abierta (no se pudo, o no tocaba emitir nada), al final de la cola: la siguiente pasada empieza por las que aún no se han intentado.
    await db.opsAlert.updateMany({ where: { dedupeKey: alert.dedupeKey, status: 'OPEN' }, data: { lastSeenAt: now } });
  }
  return result;
}

type RetriedAlert = { type: string; dedupeKey: string; targetType: string | null; targetId: string | null; organizationId: string | null; detailJson: unknown };

/** Un intento: `true` si la factura salió (o ya no hacía falta). */
async function retryOne(db: Db, alert: RetriedAlert, invoicing: InvoicingContext, now: Date): Promise<boolean> {
  const id = Number(alert.targetId);
  if (!Number.isSafeInteger(id)) return false;
  if (alert.type === 'INVOICE_PENDING' && alert.targetType === 'Contribution') {
    return (await inTransaction(db, (tx) => syncPurchaseInvoiceInTx(tx, id, now, { mayIssue: true, invoicing }))) !== 'PENDING';
  }
  if (alert.type === 'INVOICE_PENDING' && alert.targetType === 'EscrowPayout' && alert.organizationId) {
    const detail = payoutDetailSchema.safeParse(alert.detailJson);
    if (!detail.success) return false;
    const organizationId = alert.organizationId;
    return (await inTransaction(db, (tx) => issuePayoutInvoiceInTx(tx, { payoutId: id, organizationId, initiativeTitle: detail.data.initiativeTitle, retained: detail.data.retained, invoicing }, now))) !== 'PENDING';
  }
  // El cargo a la entidad por las devoluciones que provocó (Sprint 5.20b2): sus importes se releen del cargo guardado, que no cambia.
  if (alert.type === 'INVOICE_PENDING' && alert.targetType === 'EntityRefundCharge') {
    return (await inTransaction(db, (tx) => retryEntityChargeInvoiceInTx(tx, id, invoicing, now))) !== 'PENDING';
  }
  // La comisión que correspondía de una deuda por incumplimiento (Sprint 5.20c3) o la tasa de PAYCOMET de un contracargo reclamado (Sprint 5.20c3d): su importe se
  // relee de lo guardado, que no cambia.
  if (alert.type === 'INVOICE_PENDING' && alert.targetType === 'EntityDebt') {
    return (await inTransaction(db, (tx) => retryEntityDebtInvoiceInTx(tx, id, invoicing, now))) !== 'PENDING';
  }
  // El pago de un servicio que KORUM pidió a la entidad (Sprint 5.20c4): su factura o, si el banco devolvió el pago, su rectificativa.
  if (alert.type === 'INVOICE_PENDING' && alert.targetType === 'EntityDebtPayment') {
    return (await inTransaction(db, (tx) => syncServiceInvoiceInTx(tx, id, invoicing, now))) !== 'PENDING';
  }
  if (alert.type === 'INVOICE_RECTIFY_PENDING' && rectifyDetailSchema.safeParse(alert.detailJson).data?.cause === 'REFUND') {
    // Un comercio devuelto sin los datos del emisor: su rectificativa sale en cuanto los haya. La de un contracargo la decide el Super-Admin (decisión 182).
    try {
      await inTransaction(db, async (tx) => {
        await rectifyInvoice(tx, { invoiceId: id, issuerTaxId: invoicing.issuerTaxId, issuerName: invoicing.issuerName, keyring: invoicing.keyring, concept: 'Anulación del servicio de gestión: patrocinio devuelto' }, now);
        await resolveAlert(tx, alert.dedupeKey, now);
      });
      return true;
    } catch (error) {
      if (!(error instanceof RectificationNotAllowedError)) throw error;
    }
  }
  return false;
}
