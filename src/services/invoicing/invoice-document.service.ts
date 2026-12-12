import type { Keyring } from '@/core/security/crypto';
import { renderInvoiceDocumentPdf, type InvoiceDocumentData, type InvoiceDocumentInput, type InvoiceDocumentTranslator, type InvoiceDocumentType } from '@/core/tax/invoice-document';
import { openInvoiceRecipientTaxId } from '@/core/tax/tax-id-vault';
import type { Db } from '@/lib/db';

/**
 * Lectura de facturas para su PDF (Sprint 5.20b). Quien llama ya ha decidido que se puede ver (enlace firmado de la compra, firmante de la entidad o
 * Super-Admin): aquí solo se lee y se descifra el NIF del destinatario de una completa, que la factura necesita. Una factura con el plazo de conservación
 * cumplido ya no lo tiene y el PDF lo dice.
 */

const INVOICE_SELECT = {
  id: true,
  invoiceNumber: true,
  invoiceType: true,
  issuedAt: true,
  issuerName: true,
  issuerTaxId: true,
  issuerAddress: true,
  recipientName: true,
  recipientTaxIdEnc: true,
  recipientTaxIdKeyVersion: true,
  recipientAddress: true,
  purgedAt: true,
  concept: true,
  baseAmountCents: true,
  taxAmountCents: true,
  totalAmountCents: true,
  verifactuQrUrl: true,
  organizationId: true,
  payoutId: true,
  entityRefundChargeId: true,
  entityDebtId: true,
  entityDebtPaymentId: true,
  sponsorId: true,
  contributionId: true,
  rectifiesInvoice: { select: { invoiceNumber: true, issuedAt: true } },
  lines: { orderBy: { position: 'asc' }, select: { kind: true, baseAmountCents: true, taxRateBps: true, taxAmountCents: true, totalAmountCents: true } }
} as const;

type InvoiceRow = NonNullable<Awaited<ReturnType<typeof findInvoice>>>;

const findInvoice = (db: Db, id: number) => db.invoice.findUnique({ where: { id }, select: INVOICE_SELECT });

const isDocumentType = (value: string): value is InvoiceDocumentType => value === 'F1' || value === 'F2' || value === 'R1' || value === 'R5';

function documentOf(row: InvoiceRow, keyring: Keyring | null): InvoiceDocumentData {
  if (!isDocumentType(row.invoiceType)) throw new RangeError(`La factura ${row.invoiceNumber} tiene un tipo desconocido.`);
  const simplified = row.invoiceType === 'F2' || row.invoiceType === 'R5';
  const purged = row.purgedAt !== null;
  const taxId = !simplified && !purged && row.recipientTaxIdEnc && keyring ? openInvoiceRecipientTaxId(keyring, { invoiceNumber: row.invoiceNumber, recipientTaxIdEnc: row.recipientTaxIdEnc, recipientTaxIdKeyVersion: row.recipientTaxIdKeyVersion }) : null;
  return {
    invoiceNumber: row.invoiceNumber,
    invoiceType: row.invoiceType,
    issuedAt: row.issuedAt,
    issuer: { name: row.issuerName, taxId: row.issuerTaxId, address: row.issuerAddress },
    recipient: simplified ? null : { name: row.recipientName, taxId, address: row.recipientAddress },
    recipientPurged: purged,
    rectifies: row.rectifiesInvoice,
    concept: row.concept,
    lines: row.lines,
    baseAmountCents: row.baseAmountCents,
    taxAmountCents: row.taxAmountCents,
    totalAmountCents: row.totalAmountCents,
    verifactuQrUrl: row.verifactuQrUrl
  };
}

const noteOf = (row: InvoiceRow): InvoiceDocumentInput['note'] =>
  row.entityRefundChargeId !== null ? 'entityCharge' : row.entityDebtId !== null ? 'entityBreach' : row.entityDebtPaymentId !== null ? 'korumService' : row.contributionId !== null && row.sponsorId === null ? 'purchase' : row.payoutId !== null && row.sponsorId === null ? 'payout' : 'sponsor';

export interface InvoicePdf {
  bytes: Uint8Array;
  /** Número de la factura principal, para el nombre del fichero. */
  invoiceNumber: string;
  organizationId: string;
}

/**
 * Factura simplificada de una compra con sus rectificativas, en un solo PDF (lo que abre el enlace del recibo). `null` si la compra aún no tiene factura
 * (sin gestión, anterior al Sprint 5.20b o pendiente de emitir).
 */
export async function renderPurchaseInvoicePdf(db: Db, contributionId: number, locale: InvoiceDocumentInput['locale'], t: InvoiceDocumentTranslator, now: Date = new Date()): Promise<InvoicePdf | null> {
  const original = await db.invoice.findFirst({ where: { contributionId, invoiceType: 'F2' }, select: { id: true } });
  if (!original) return null;
  const rows = await db.invoice.findMany({ where: { OR: [{ id: original.id }, { rectifiesInvoiceId: original.id, invoiceType: 'R5' }] }, orderBy: { id: 'asc' }, select: INVOICE_SELECT });
  const first = rows[0];
  if (!first) return null;
  return { bytes: renderInvoiceDocumentPdf({ invoices: rows.map((row) => documentOf(row, null)), note: 'purchase', generatedAt: now, locale }, t), invoiceNumber: first.invoiceNumber, organizationId: first.organizationId };
}

/**
 * Una factura completa (o su rectificativa) con las rectificativas que la corrigen. `scope` limita lo que se puede abrir: la entidad, solo las de sus
 * liquidaciones, las de sus cargos por devoluciones (Sprint 5.20b2) las de sus deudas por incumplimiento (Sprint 5.20c3) y las de los servicios que KORUM le pidió (Sprint 5.20c4); la consola, cualquiera. `null` si no existe o no entra en ese alcance (quien llama responde igual en los dos casos).
 */
export async function renderInvoicePdf(
  db: Db,
  keyring: Keyring,
  invoiceId: number,
  scope: { kind: 'organizationPayouts'; organizationId: string } | { kind: 'console' },
  locale: InvoiceDocumentInput['locale'],
  t: InvoiceDocumentTranslator,
  now: Date = new Date()
): Promise<InvoicePdf | null> {
  const row = await findInvoice(db, invoiceId);
  if (!row) return null;
  if (scope.kind === 'organizationPayouts' && (row.organizationId !== scope.organizationId || (row.payoutId === null && row.entityRefundChargeId === null && row.entityDebtId === null && row.entityDebtPaymentId === null) || row.sponsorId !== null)) return null;
  const rectifications = await db.invoice.findMany({ where: { rectifiesInvoiceId: row.id }, orderBy: { id: 'asc' }, select: INVOICE_SELECT });
  const rows = [row, ...rectifications];
  return { bytes: renderInvoiceDocumentPdf({ invoices: rows.map((invoice) => documentOf(invoice, keyring)), note: noteOf(row), generatedAt: now, locale }, t), invoiceNumber: row.invoiceNumber, organizationId: row.organizationId };
}

/** Dueño de una factura, para distinguir en la auditoría un intento sobre otra entidad de un identificador que no existe. */
export async function invoiceOwner(db: Db, invoiceId: number): Promise<string | null> {
  return (await db.invoice.findUnique({ where: { id: invoiceId }, select: { organizationId: true } }))?.organizationId ?? null;
}
