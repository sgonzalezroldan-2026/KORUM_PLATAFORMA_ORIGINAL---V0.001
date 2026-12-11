import { breachCommissionInvoiceLine } from '@/core/finance/entity-breach-debt-rules';
import { debtReference } from '@/core/finance/entity-debt-rules';
import { raiseAlert, resolveAlert } from '@/core/jobs/ops-alerts';
import type { Db } from '@/lib/db';
import type { InvoicingContext } from './invoicing-context';
import { issueOrganizationInvoiceInTx, loadInvoiceRecipient } from './organization-invoice';

/**
 * Factura completa de la comisión que correspondía de una deuda por incumplimiento (Sprint 5.20c3, decisión 196): se emite cuando la deuda nace, en la misma
 * transacción que su asiento, con una sola línea de comisión por tramos con el IVA dentro (la misma base y la misma cuota que el asiento). Una penalización no
 * lleva IVA ni factura: lleva su justificante.
 *
 * **Nunca frena la deuda:** sin los datos del emisor o sin un NIF válido de la entidad, la deuda nace igual y queda la alerta `INVOICE_PENDING`, que la tarea
 * `INVOICE_SUBMIT` reintenta leyendo la deuda guardada. Sin domicilio fiscal, sale con lo que hay y la consola avisa (`INVOICE_RECIPIENT_INCOMPLETE`).
 */

export const entityBreachPendingKey = (debtId: number) => `INVOICE_PENDING:EntityDebt:${debtId}`;

export interface EntityBreachInvoiceInput {
  debtId: number;
  reference: string;
  organizationId: string;
  initiativeTitle: string;
  amountCents: number;
  /** El emisor, leído **antes** de abrir la transacción (necesita otra conexión). Sin él, la factura queda pendiente. */
  invoicing: InvoicingContext | undefined;
}

export async function issueEntityBreachInvoiceInTx(tx: Db, input: EntityBreachInvoiceInput, at: Date): Promise<'ISSUED' | 'PENDING'> {
  const { organization, taxId } = await loadInvoiceRecipient(tx, input.organizationId);
  const invoicing = input.invoicing;
  if (!invoicing || !taxId?.valid) {
    const reason = invoicing ? 'RECIPIENT_TAX_ID' : 'ISSUER_MISSING';
    await raiseAlert(
      tx,
      { type: 'INVOICE_PENDING', severity: 'WARNING', dedupeKey: entityBreachPendingKey(input.debtId), organizationId: input.organizationId, targetType: 'EntityDebt', targetId: String(input.debtId), detail: { debtId: input.debtId, reason, totalCents: input.amountCents } },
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
      pendingKey: entityBreachPendingKey(input.debtId),
      incompleteDetail: { debtId: input.debtId },
      invoice: {
        idempotencyKey: `invoice:entity-breach:${input.debtId}`,
        concept: `Comisión de la plataforma que correspondía, por incumplimiento de las condiciones (${input.reference}) · «${input.initiativeTitle}»`,
        lines: [breachCommissionInvoiceLine(input.amountCents)],
        entityDebtId: input.debtId
      }
    },
    at
  );
  return 'ISSUED';
}

/** Reintento de la tarea `INVOICE_SUBMIT`: con la deuda guardada (su importe no cambia). Si ya tiene factura o no es una comisión, se cierra la alerta. */
export async function retryEntityBreachInvoiceInTx(tx: Db, debtId: number, invoicing: InvoicingContext, at: Date): Promise<'NONE' | 'ISSUED' | 'PENDING'> {
  const debt = await tx.entityDebt.findUnique({ where: { id: debtId }, select: { id: true, organizationId: true, origin: true, breachKind: true, originalCents: true, initiative: { select: { title: true } }, invoices: { where: { invoiceType: 'F1' }, select: { id: true }, take: 1 } } });
  if (!debt || debt.origin !== 'BREACH' || debt.breachKind !== 'COMMISSION' || debt.invoices.length > 0) {
    await resolveAlert(tx, entityBreachPendingKey(debtId), at);
    return 'NONE';
  }
  return issueEntityBreachInvoiceInTx(tx, { debtId, reference: debtReference(debt.id), organizationId: debt.organizationId, initiativeTitle: debt.initiative.title, amountCents: debt.originalCents, invoicing }, at);
}
