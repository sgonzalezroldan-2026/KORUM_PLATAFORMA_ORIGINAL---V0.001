import { PURCHASE_FEE_KIND, purchaseInvoiceStep, type NetVat } from '@/core/finance/invoice-lines';
import { raiseAlert, resolveAlert } from '@/core/jobs/ops-alerts';
import type { InvoiceLineKind, LedgerAccount } from '@/generated/prisma/enums';
import type { PayinFee } from '@/core/finance/vat';
import type { Db } from '@/lib/db';
import type { InvoicingContext } from '@/services/payments/sponsor-fee-invoice';
import { lockInvoiceChain } from './invoice-chain';
import { issueSimplifiedInvoice, RectificationNotAllowedError, rectifyByDifference } from './invoice.service';
import { loadInvoicingContext } from './invoicing-context';

/**
 * Factura simplificada de una compra (Sprint 5.20b, N5; skill korum-fiscal-invoicing §2): los Gastos de gestión digital de unas entradas o unos vales y la
 * gestión de Mi Hucha llevan el IVA dentro y quien paga recibe su factura en el recibo. **La factura sigue al libro:** tras cada asiento de una compra (el
 * cobro, una devolución entera o parcial, un contracargo, el cierre de su caso) se compara lo que el libro dice que KORUM cobró, base y cuota, con lo ya
 * facturado; si no coincide, se emite la simplificada o su rectificativa por la diferencia, en la misma transacción.
 *
 * **Nunca frena el dinero:** sin los datos del emisor, o si el NIF emisor cambió, el asiento sigue adelante y queda la alerta `INVOICE_PENDING`, que la tarea
 * `INVOICE_SUBMIT` vuelve a intentar cada día (`retryPendingInvoices`).
 */

const FEE_ACCOUNTS = Object.keys(PURCHASE_FEE_KIND) as LedgerAccount[];

export const purchasePendingKey = (contributionId: number) => `INVOICE_PENDING:Contribution:${contributionId}`;

interface PurchaseLedger {
  account: LedgerAccount;
  kind: InvoiceLineKind;
  net: NetVat;
}

/** Base y cuota netas de la gestión de una compra según su libro mayor; `null` si nunca tuvo gestión con IVA dentro (una donación, un comercio). */
async function purchaseLedgerOf(tx: Db, contributionId: number): Promise<PurchaseLedger | null> {
  const rows = await tx.escrowLedgerEntry.groupBy({
    by: ['account', 'direction'],
    where: { journal: { contributionId }, account: { in: [...FEE_ACCOUNTS, 'TAX_PAYABLE_VAT'] } },
    _sum: { amountCents: true }
  });
  const net = (accounts: readonly LedgerAccount[]) =>
    rows.filter((row) => accounts.includes(row.account)).reduce((total, row) => total + (row.direction === 'CREDIT' ? 1 : -1) * (row._sum.amountCents ?? 0), 0);
  const feeAccount = FEE_ACCOUNTS.find((account) => rows.some((row) => row.account === account));
  if (!feeAccount) return null;
  return { account: feeAccount, kind: PURCHASE_FEE_KIND[feeAccount]!, net: { baseCents: net(FEE_ACCOUNTS), vatCents: net(['TAX_PAYABLE_VAT']) } };
}

/** La gestión que el libro aún reconoce como ingreso de una compra (base y cuota netas), para deshacerla al perder su contracargo (N41). */
export async function purchaseFeeNet(tx: Db, contributionId: number): Promise<PayinFee | null> {
  const ledger = await purchaseLedgerOf(tx, contributionId);
  return ledger && ledger.net.baseCents > 0 ? { account: ledger.account, baseCents: ledger.net.baseCents, vatCents: ledger.net.vatCents } : null;
}

const CONCEPT: Readonly<Record<string, string>> = { DIGITAL_FEE: 'Gastos de gestión digital', PLEDGE_FEE: 'Gestión de Mi Hucha' };

export interface SyncOptions {
  /** Solo el cobro (o el reintento de uno que no pudo facturarse) emite la primera simplificada; lo demás solo la rectifica. */
  mayIssue: boolean;
  /** Si quien llama ya los tiene (leídos antes de abrir la transacción); si no, se leen dentro de ella. */
  invoicing?: InvoicingContext;
}

export type SyncOutcome = 'NONE' | 'ISSUED' | 'RECTIFIED' | 'PENDING';

/** Deja lo facturado de una compra igual que su libro mayor. Dentro de la transacción de quien asentó, con la cadena de facturas bloqueada al leer lo facturado. */
export async function syncPurchaseInvoiceInTx(tx: Db, contributionId: number, at: Date, options: SyncOptions): Promise<SyncOutcome> {
  // La mayoría de los asientos (donaciones, comercios) no tocan ninguna gestión con IVA dentro: no hace falta ponerse en la cola de la cadena.
  const touched = await tx.escrowLedgerEntry.findFirst({ where: { journal: { contributionId }, account: { in: FEE_ACCOUNTS } }, select: { id: true } });
  if (!touched) return 'NONE';
  await lockInvoiceChain(tx);
  const ledger = await purchaseLedgerOf(tx, contributionId);
  if (!ledger) return 'NONE';
  const invoices = await tx.invoice.findMany({ where: { contributionId, invoiceType: { in: ['F2', 'R5'] } }, orderBy: { id: 'asc' }, select: { id: true, invoiceType: true, baseAmountCents: true, taxAmountCents: true } });
  const original = invoices.find((invoice) => invoice.invoiceType === 'F2');
  const invoiced = invoices.reduce<NetVat>((sum, invoice) => ({ baseCents: sum.baseCents + invoice.baseAmountCents, vatCents: sum.vatCents + invoice.taxAmountCents }), { baseCents: 0, vatCents: 0 });
  const step = purchaseInvoiceStep(ledger.kind, ledger.net, invoiced, original !== undefined, options.mayIssue);
  if (step.action === 'NONE') {
    // Solo se da por resuelta una factura pendiente si lo facturado ya coincide con el libro (una compra anterior al sprint, sin simplificada, no tiene ninguna).
    if (ledger.net.baseCents === invoiced.baseCents && ledger.net.vatCents === invoiced.vatCents) await resolveAlert(tx, purchasePendingKey(contributionId), at);
    return 'NONE';
  }

  const contribution = await tx.contribution.findUniqueOrThrow({ where: { id: contributionId }, select: { organizationId: true, initiative: { select: { title: true } } } });
  const invoicing = options.invoicing ?? (await loadInvoicingContext(tx));
  const pending = (reason: 'ISSUER_MISSING' | 'ISSUER_CHANGED') =>
    raiseAlert(tx, { type: 'INVOICE_PENDING', severity: 'WARNING', dedupeKey: purchasePendingKey(contributionId), organizationId: contribution.organizationId, targetType: 'Contribution', targetId: String(contributionId), detail: { contributionId, reason, action: step.action } }, at);
  if (!invoicing) {
    await pending('ISSUER_MISSING');
    return 'PENDING';
  }
  const concept = `${CONCEPT[ledger.kind] ?? 'Gestión'} · ${contribution.initiative.title}`;
  if (step.action === 'ISSUE') {
    await issueSimplifiedInvoice(tx, { idempotencyKey: `invoice:purchase:${contributionId}`, organizationId: contribution.organizationId, contributionId, issuer: { taxId: invoicing.issuerTaxId, name: invoicing.issuerName }, concept, lines: [step.line] }, at);
  } else {
    try {
      await rectifyByDifference(
        tx,
        {
          invoiceId: original!.id,
          idempotencyKey: `invoice:purchase:${contributionId}:r${invoices.length}`,
          issuerTaxId: invoicing.issuerTaxId,
          issuerName: invoicing.issuerName,
          keyring: invoicing.keyring,
          // Sirve para una devolución y para un contracargo perdido (N41): lo que cambia es la gestión facturada, no por qué.
          concept: step.line.totalAmountCents < 0 ? `Anulación de la gestión · ${concept}` : `Gestión facturada de nuevo · ${concept}`,
          lines: [step.line]
        },
        at
      );
    } catch (error) {
      if (!(error instanceof RectificationNotAllowedError)) throw error;
      await pending('ISSUER_CHANGED');
      return 'PENDING';
    }
  }
  await resolveAlert(tx, purchasePendingKey(contributionId), at);
  return step.action === 'ISSUE' ? 'ISSUED' : 'RECTIFIED';
}

/** Lo facturado y lo asentado de una compra, para el cuadre (QA-FIS11) y la consola: `null` si la compra nunca tuvo gestión con IVA dentro. */
export async function purchaseInvoiceBalance(db: Db, contributionId: number): Promise<{ ledger: NetVat; invoiced: NetVat } | null> {
  const ledger = await purchaseLedgerOf(db, contributionId);
  if (!ledger) return null;
  const sums = await db.invoice.aggregate({ where: { contributionId, invoiceType: { in: ['F2', 'R5'] } }, _sum: { baseAmountCents: true, taxAmountCents: true } });
  return { ledger: ledger.net, invoiced: { baseCents: sums._sum.baseAmountCents ?? 0, vatCents: sums._sum.taxAmountCents ?? 0 } };
}
