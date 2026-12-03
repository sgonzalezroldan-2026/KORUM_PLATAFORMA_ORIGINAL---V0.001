import { z } from 'zod';
import { postJournal } from '@/core/finance/ledger.service';
import type { JournalLine } from '@/core/finance/ledger-accounts';
import { resolveAlert } from '@/core/jobs/ops-alerts';
import { assertVerifiedSuperadmin, revalidateActor, type VerifiedSuperadminActor } from '@/core/security/verified-actor';
import { inTransaction, type Db } from '@/lib/db';
import type { RequestMeta } from '@/repositories/tenant-guard';
import { writeAudit } from '@/services/audit/audit.service';
import { auditWho } from '@/services/admin/global-rules.service';
import { RectificationNotAllowedError, rectifyInvoice } from './invoice.service';
import { loadInvoicingContext } from './invoicing-context';

/**
 * Factura de la gestión de un comercio con contracargo (Sprint 5.20b; decisiones 27 y 182). Se **mantiene** salvo que el banco indique fraude (el titular no
 * autorizó el pago); lo marca el Super-Admin en la alerta `INVOICE_RECTIFY_PENDING` del contracargo, con su segundo factor y auditoría: «anular la factura» o
 * «mantenerla». **El libro sigue a la factura:** si se mantiene, la gestión sigue siendo ingreso con su cuota y lo que no se cobró es pérdida de KORUM; si se anula,
 * gestión y cuota salen de sus cuentas con la rectificativa. Un contracargo cuyo caso sigue abierto se decide al cerrarlo; uno ganado ante el banco no era fraude.
 * Un cobro que ya se había devuelto antes del contracargo no se mantiene: su gestión ya salió del libro con la devolución; solo se anula.
 */

export const SPONSOR_INVOICE_DECISIONS = ['VOID', 'KEEP'] as const;
export type SponsorInvoiceDecision = (typeof SPONSOR_INVOICE_DECISIONS)[number];

export type SponsorInvoiceDecisionErrorCode = 'NOT_FOUND' | 'NOT_OPEN' | 'CASE_OPEN' | 'CHARGEBACK_WON' | 'ALREADY_REFUNDED' | 'ISSUER_MISSING' | 'ISSUER_CHANGED';

export class SponsorInvoiceDecisionError extends Error {
  constructor(readonly code: SponsorInvoiceDecisionErrorCode) {
    super(`La factura del comercio no se puede decidir así: ${code}.`);
    this.name = 'SponsorInvoiceDecisionError';
  }
}

const OPERATION = 'invoice.chargeback_decision';
const detailSchema = z.object({ cause: z.literal('CHARGEBACK'), contributionId: z.number().int().positive() });

/** Gestión y cuota que el libro reconoce hoy de un cobro de un comercio. */
async function sponsorFeeOnLedger(tx: Db, contributionId: number): Promise<{ baseCents: number; vatCents: number }> {
  const rows = await tx.escrowLedgerEntry.groupBy({ by: ['account', 'direction'], where: { journal: { contributionId }, account: { in: ['KORUM_REVENUE_SPONSOR_FEE', 'TAX_PAYABLE_VAT'] } }, _sum: { amountCents: true } });
  const net = (account: string) => rows.filter((row) => row.account === account).reduce((total, row) => total + (row.direction === 'CREDIT' ? 1 : -1) * (row._sum.amountCents ?? 0), 0);
  return { baseCents: net('KORUM_REVENUE_SPONSOR_FEE'), vatCents: net('TAX_PAYABLE_VAT') };
}

/** Lo que mueve el libro para que coincida con lo decidido: hacia lo facturado (mantener) o hacia cero (anular), contra la pérdida que asume KORUM. */
function alignmentLines(delta: { baseCents: number; vatCents: number }, organizationId: string): JournalLine[] {
  if (delta.baseCents * delta.vatCents < 0) throw new Error('La gestión y su cuota no pueden moverse en sentidos distintos.');
  const keep = delta.baseCents + delta.vatCents > 0;
  const lines: JournalLine[] = [{ account: 'CHARGEBACK_LOSSES', direction: keep ? 'DEBIT' : 'CREDIT', amountCents: Math.abs(delta.baseCents + delta.vatCents), organizationId }];
  for (const [account, cents] of [['KORUM_REVENUE_SPONSOR_FEE', delta.baseCents], ['TAX_PAYABLE_VAT', delta.vatCents]] as const) {
    if (cents !== 0) lines.push({ account, direction: keep ? 'CREDIT' : 'DEBIT', amountCents: Math.abs(cents), organizationId });
  }
  return lines;
}

export async function decideSponsorChargebackInvoice(db: Db, actor: VerifiedSuperadminActor, alertId: string, decision: SponsorInvoiceDecision, now: Date = new Date(), meta?: RequestMeta): Promise<void> {
  assertVerifiedSuperadmin(actor, OPERATION, now);
  // Como en el webhook, los datos del emisor se leen antes de abrir la transacción.
  const invoicing = await loadInvoicingContext(db);
  await inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, OPERATION, now);
    const alert = await tx.opsAlert.findUnique({ where: { id: alertId }, select: { type: true, status: true, dedupeKey: true, targetId: true, detailJson: true } });
    const detail = detailSchema.safeParse(alert?.detailJson);
    if (!alert || alert.type !== 'INVOICE_RECTIFY_PENDING' || !detail.success) throw new SponsorInvoiceDecisionError('NOT_FOUND');
    // Quien llega segundo ve la alerta ya cerrada: la fila queda bloqueada hasta confirmar.
    const claimed = await tx.opsAlert.updateMany({ where: { id: alertId, status: 'OPEN' }, data: { lastSeenAt: now } });
    if (claimed.count !== 1) throw new SponsorInvoiceDecisionError('NOT_OPEN');
    const invoice = await tx.invoice.findUnique({ where: { id: Number(alert.targetId) }, select: { id: true, invoiceNumber: true, invoiceType: true, organizationId: true, baseAmountCents: true, taxAmountCents: true, rectifications: { select: { id: true } } } });
    if (!invoice || invoice.invoiceType !== 'F1') throw new SponsorInvoiceDecisionError('NOT_FOUND');
    const { contributionId } = detail.data;
    // Ya devuelto antes del contracargo: la gestión volvió al comercio y salió del libro con su cuota; volver a reconocerla sería ingreso de algo devuelto.
    if (decision === 'KEEP' && (await tx.ledgerJournal.count({ where: { contributionId, kind: 'ESCROW_REFUND_DONOR' } })) > 0) throw new SponsorInvoiceDecisionError('ALREADY_REFUNDED');

    const onLedger = await sponsorFeeOnLedger(tx, contributionId);
    const voided = invoice.rectifications.length > 0;
    const target = decision === 'KEEP' && !voided ? { baseCents: invoice.baseAmountCents, vatCents: invoice.taxAmountCents } : { baseCents: 0, vatCents: 0 };
    const delta = { baseCents: target.baseCents - onLedger.baseCents, vatCents: target.vatCents - onLedger.vatCents };
    if (delta.baseCents !== 0 || delta.vatCents !== 0) {
      // El asiento lleva la campaña del cobro, como el cobro y el contracargo: el BI por iniciativa lee la iniciativa del asiento.
      const { initiativeId } = await tx.contribution.findUniqueOrThrow({ where: { id: contributionId }, select: { initiativeId: true } });
      // Lo que no estaba en la hucha espera en revisión hasta cerrar su caso (Sprint 5.19b): hasta entonces no se sabe si se pierde.
      const chargebackCase = await tx.chargebackCase.findFirst({ where: { contributionId }, select: { status: true, outcome: true } });
      if (chargebackCase?.status === 'OPEN') throw new SponsorInvoiceDecisionError('CASE_OPEN');
      if (decision === 'VOID' && chargebackCase?.outcome === 'WON') throw new SponsorInvoiceDecisionError('CHARGEBACK_WON');
      await postJournal(tx, {
        idempotencyKey: `invoice:chargeback-decision:${invoice.id}`,
        kind: 'INVOICE_VAT',
        description: decision === 'VOID' ? `Gestión de un comercio anulada por fraude: ${invoice.invoiceNumber}` : `Gestión de un comercio mantenida tras su contracargo: ${invoice.invoiceNumber}`,
        organizationId: invoice.organizationId,
        initiativeId,
        contributionId,
        occurredAt: now,
        createdById: actor.userId,
        lines: alignmentLines(delta, invoice.organizationId)
      });
    }
    if (decision === 'VOID' && !voided) {
      if (!invoicing) throw new SponsorInvoiceDecisionError('ISSUER_MISSING');
      try {
        await rectifyInvoice(tx, { invoiceId: invoice.id, issuerTaxId: invoicing.issuerTaxId, issuerName: invoicing.issuerName, keyring: invoicing.keyring, concept: 'Anulación del servicio de gestión: pago no autorizado por su titular' }, now);
      } catch (error) {
        if (error instanceof RectificationNotAllowedError) throw new SponsorInvoiceDecisionError('ISSUER_CHANGED');
        throw error;
      }
    }
    await resolveAlert(tx, alert.dedupeKey, now);
    await writeAudit(tx, {
      ...auditWho(actor, meta),
      organizationId: invoice.organizationId,
      action: decision === 'VOID' ? 'invoice.chargeback_voided' : 'invoice.chargeback_kept',
      targetType: 'Invoice',
      targetId: String(invoice.id),
      metadata: { invoiceNumber: invoice.invoiceNumber, contributionId, ledgerAdjusted: delta.baseCents !== 0 || delta.vatCents !== 0 }
    });
  });
}
