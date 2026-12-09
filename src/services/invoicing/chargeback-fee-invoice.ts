import { chargebackReference } from '@/core/finance/chargeback-review-rules';
import { KORUM_VAT_BPS } from '@/core/finance/vat';
import type { RectifiableLine } from '@/core/finance/entity-debt-rules';
import { vatOnTopLine, type InvoiceLineAmounts } from '@/core/finance/invoice-lines';
import { raiseAlert, resolveAlert } from '@/core/jobs/ops-alerts';
import { validateTaxId } from '@/core/tax/tax-id';
import type { Db } from '@/lib/db';
import type { InvoicingContext } from '@/services/payments/sponsor-fee-invoice';
import { entityBreachPendingKey, retryEntityBreachInvoiceInTx } from './entity-breach-invoice';
import { issueCompleteInvoice } from './invoice.service';
import { fiscalAddressOf, recipientIncompleteKey } from './payout-invoice';

/**
 * Factura completa de la tasa de PAYCOMET de un contracargo perdido que asume la entidad (Sprint 5.20c3d, decisión 225): una línea con la tasa del caso y su IVA
 * encima, como los demás costes de PAYCOMET que paga la entidad (decisiones 173 y 179), con la misma base y la misma cuota que el asiento del cierre. Lo
 * reclamado del pago en sí no lleva IVA ni factura. Se liga a la deuda del caso (`Invoice.entityDebtId`) y se emite en la transacción de su asiento.
 *
 * **Nunca frena la deuda:** sin los datos del emisor o sin un NIF válido de la entidad, la deuda nace igual y queda la alerta `INVOICE_PENDING` (la misma clave
 * que la de una deuda por incumplimiento, `INVOICE_PENDING:EntityDebt:{id}`), que la tarea `INVOICE_SUBMIT` reintenta leyendo el caso guardado. Sin domicilio
 * fiscal, sale con lo que hay y la consola avisa. Con la tasa a 0 € no hay factura. Si mientras está pendiente se rebaja la deuda o se revisa a favor de la
 * entidad, el libro deshace la tasa igual (la factura nunca frena el dinero) y el reintento factura solo lo que queda de ella (`unissuedChargebackFeeRemaining`).
 */

export interface ChargebackFeeInvoiceInput {
  debtId: number;
  caseId: number;
  organizationId: string;
  initiativeTitle: string;
  feeCents: number;
  /** El emisor, leído **antes** de abrir la transacción (necesita otra conexión). Sin él, la factura queda pendiente. */
  invoicing: InvoicingContext | undefined;
  /** Lo que se factura, si no es la tasa entera: lo que queda de ella cuando la factura sale tarde (reintento). */
  line?: InvoiceLineAmounts;
}

/**
 * Lo que queda de la tasa de PAYCOMET reclamada de una deuda cuya factura **aún no se ha emitido**: la tasa del caso con su IVA encima menos lo que ya deshizo
 * el libro (la rebaja de la deuda y la revisión a favor cargan `CHARGEBACK_FEES_RECOVERED` y `TAX_PAYABLE_VAT` en su asiento). Vacío si no queda nada.
 */
export async function unissuedChargebackFeeRemaining(tx: Db, debtId: number, claimFeeCents: number): Promise<RectifiableLine[]> {
  if (claimFeeCents <= 0) return [];
  const claimed = vatOnTopLine('CHARGEBACK_FEE', claimFeeCents, KORUM_VAT_BPS);
  const [movements, review] = await Promise.all([
    tx.entityDebtMovement.findMany({ where: { debtId, kind: 'FORGIVEN' }, select: { journalId: true } }),
    tx.chargebackCaseReview.findUnique({ where: { debtId }, select: { journalId: true } })
  ]);
  const journalIds = [...movements.map((movement) => movement.journalId), review?.journalId ?? null].filter((id): id is number => id !== null);
  const reversed = journalIds.length === 0
    ? []
    : await tx.escrowLedgerEntry.groupBy({ by: ['account'], where: { journalId: { in: journalIds }, direction: 'DEBIT', account: { in: ['CHARGEBACK_FEES_RECOVERED', 'TAX_PAYABLE_VAT'] } }, _sum: { amountCents: true } });
  const reversedOf = (account: string) => reversed.find((row) => row.account === account)?._sum.amountCents ?? 0;
  const baseAmountCents = claimed.baseAmountCents - reversedOf('CHARGEBACK_FEES_RECOVERED');
  const taxAmountCents = claimed.taxAmountCents - reversedOf('TAX_PAYABLE_VAT');
  if (baseAmountCents < 0 || taxAmountCents < 0) throw new RangeError(`El libro deshizo más tasa de la que se reclamó en la deuda ${debtId}.`);
  return baseAmountCents + taxAmountCents > 0 ? [{ kind: 'CHARGEBACK_FEE', baseAmountCents, taxAmountCents, totalAmountCents: baseAmountCents + taxAmountCents }] : [];
}

/**
 * De unas deudas, las que tienen la factura de su tasa (o de su incumplimiento) aún pendiente de emitir: su alerta `INVOICE_PENDING` sigue abierta. La que ya
 * no tiene nada que facturar (la tasa entera rebajada o revisada a favor mientras esperaba) la tiene cerrada, y el panel y la consola ya no prometen factura.
 */
export async function debtsWithPendingInvoice(db: Db, debtIds: readonly number[]): Promise<Set<number>> {
  if (debtIds.length === 0) return new Set();
  const keys = new Map(debtIds.map((id) => [entityBreachPendingKey(id), id]));
  const open = await db.opsAlert.findMany({ where: { dedupeKey: { in: [...keys.keys()] }, status: 'OPEN' }, select: { dedupeKey: true } });
  return new Set(open.map((alert) => keys.get(alert.dedupeKey)).filter((id): id is number => id !== undefined));
}

export async function issueChargebackFeeInvoiceInTx(tx: Db, input: ChargebackFeeInvoiceInput, at: Date): Promise<'ISSUED' | 'PENDING' | 'NONE'> {
  if (input.feeCents <= 0) return 'NONE';
  const line = input.line ?? vatOnTopLine('CHARGEBACK_FEE', input.feeCents, KORUM_VAT_BPS);
  const organization = await tx.organization.findUniqueOrThrow({ where: { id: input.organizationId }, select: { legalName: true, cif: true, fiscalAddress: true, postalCode: true, city: true, province: true } });
  const invoicing = input.invoicing;
  const taxId = organization.cif ? validateTaxId(organization.cif) : null;
  if (!invoicing || !taxId?.valid) {
    const reason = invoicing ? 'RECIPIENT_TAX_ID' : 'ISSUER_MISSING';
    await raiseAlert(
      tx,
      { type: 'INVOICE_PENDING', severity: 'WARNING', dedupeKey: entityBreachPendingKey(input.debtId), organizationId: input.organizationId, targetType: 'EntityDebt', targetId: String(input.debtId), detail: { debtId: input.debtId, reason, totalCents: line.totalAmountCents } },
      at
    );
    return 'PENDING';
  }
  const address = fiscalAddressOf(organization);
  await issueCompleteInvoice(
    tx,
    {
      idempotencyKey: `invoice:chargeback-fee:${input.debtId}`,
      organizationId: input.organizationId,
      issuer: { taxId: invoicing.issuerTaxId, name: invoicing.issuerName },
      recipient: { name: organization.legalName, taxId: taxId.normalized, address },
      keyring: invoicing.keyring,
      concept: `Comisión de PAYCOMET por el contracargo ${chargebackReference(input.caseId)}, perdido ante el banco${input.line ? ', en lo que queda de ella tras su rebaja' : ''} · «${input.initiativeTitle}»`,
      lines: [line],
      entityDebtId: input.debtId
    },
    at
  );
  if (!address) {
    await raiseAlert(tx, { type: 'INVOICE_RECIPIENT_INCOMPLETE', severity: 'INFO', dedupeKey: recipientIncompleteKey(input.organizationId), organizationId: input.organizationId, targetType: 'Organization', targetId: input.organizationId, detail: { debtId: input.debtId } }, at);
  }
  await resolveAlert(tx, entityBreachPendingKey(input.debtId), at);
  return 'ISSUED';
}

/**
 * Reintento de la tarea `INVOICE_SUBMIT` de la factura de una deuda: la de una deuda por incumplimiento (Sprint 5.20c3) o la de la tasa de un contracargo
 * (Sprint 5.20c3d). Sus importes se releen de lo guardado (la deuda o su caso), que no cambia; la de la tasa, menos lo que el libro ya deshizo de ella mientras
 * esperaba (una rebaja o una revisión a favor). Si ya tiene factura o no queda nada que facturar, se cierra la alerta.
 */
export async function retryEntityDebtInvoiceInTx(tx: Db, debtId: number, invoicing: InvoicingContext, at: Date): Promise<'NONE' | 'ISSUED' | 'PENDING'> {
  // La deuda bloqueada, como en la rebaja y en la revisión: si una de ellas deshace parte de la tasa a la vez, la factura sale después y solo por lo que quede.
  await tx.entityDebt.updateMany({ where: { id: debtId }, data: { updatedAt: at } });
  const debt = await tx.entityDebt.findUnique({
    where: { id: debtId },
    select: { origin: true, organizationId: true, initiative: { select: { title: true } }, chargebackCase: { select: { id: true, claimFeeCents: true } }, invoices: { where: { invoiceType: 'F1' }, select: { id: true }, take: 1 } }
  });
  if (debt?.origin !== 'CHARGEBACK_CLAIM') return retryEntityBreachInvoiceInTx(tx, debtId, invoicing, at);
  const feeCents = debt.chargebackCase?.claimFeeCents ?? 0;
  if (!debt.chargebackCase || feeCents <= 0 || debt.invoices.length > 0) {
    await resolveAlert(tx, entityBreachPendingKey(debtId), at);
    return 'NONE';
  }
  let remaining: RectifiableLine | undefined;
  try {
    [remaining] = await unissuedChargebackFeeRemaining(tx, debtId, feeCents);
  } catch (error) {
    // Un libro que deshizo más tasa de la reclamada no se factura: la alerta sigue abierta y el reintento pasa a la siguiente (la conciliación lo ve).
    if (error instanceof RangeError) return 'PENDING';
    throw error;
  }
  if (!remaining) {
    await resolveAlert(tx, entityBreachPendingKey(debtId), at);
    return 'NONE';
  }
  const claimed = vatOnTopLine('CHARGEBACK_FEE', feeCents, KORUM_VAT_BPS);
  const whole = remaining.baseAmountCents === claimed.baseAmountCents && remaining.taxAmountCents === claimed.taxAmountCents;
  const line: InvoiceLineAmounts = { kind: 'CHARGEBACK_FEE', baseAmountCents: remaining.baseAmountCents, taxRateBps: KORUM_VAT_BPS, taxAmountCents: remaining.taxAmountCents, totalAmountCents: remaining.totalAmountCents };
  return issueChargebackFeeInvoiceInTx(tx, { debtId, caseId: debt.chargebackCase.id, organizationId: debt.organizationId, initiativeTitle: debt.initiative.title, feeCents, invoicing, ...(whole ? {} : { line }) }, at);
}
