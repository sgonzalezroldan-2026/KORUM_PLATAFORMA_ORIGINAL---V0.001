import { negatedLines, totalsOf, vatOnTopLine, type InvoiceLineAmounts } from '@/core/finance/invoice-lines';
import { assertVerifiedSuperadmin, revalidateActor, type VerifiedSuperadminActor } from '@/core/security/verified-actor';
import type { Keyring } from '@/core/security/crypto';
import { validateTaxId } from '@/core/tax/tax-id';
import { openInvoiceRecipientTaxId } from '@/core/tax/tax-id-vault';
import { inTransaction, type Db } from '@/lib/db';
import { appendToChain, recordOfInvoice, type InvoiceRecipient } from './invoice-chain';
import { InvoicingProviderError, type InvoicingProvider } from './invoicing-provider';
import { computeVerifactuHash } from './verifactu-record';

export { recordOfInvoice } from './invoice-chain';

/**
 * Facturas de KORUM (skill korum-fiscal-invoicing §2; QA-REG02, QA-FIS11). La numeración, la huella y las líneas se fijan en `invoice-chain.ts`; aquí, qué
 * factura se emite y cómo se rectifica. El proveedor se llama **después** de confirmar, para no tener una conexión externa dentro de la transacción, y un
 * resultado desconocido queda en `SENT` hasta que lo compruebe una persona.
 */

/** Quién emite: siempre KORUM, con los datos de `/admin/ajustes` al emitir. */
export interface InvoiceIssuer {
  taxId: string;
  name: string;
}

export interface IssueInvoiceInput {
  idempotencyKey: string;
  organizationId: string;
  issuerTaxId: string;
  /** Razón social del emisor: se guarda con la factura, que no cambia aunque cambie el ajuste de la consola. */
  issuerName?: string;
  recipientName: string;
  /** En claro solo en memoria: se guarda cifrado con el número de la factura como contexto. */
  recipientTaxId: string;
  recipientAddress?: string | null;
  /** Llavero con el que se cifra el NIF del destinatario. */
  keyring: Keyring;
  concept: string;
  baseAmountCents: number;
  taxRateBps: number;
  sponsorId?: number;
  payoutId?: number;
}

function validRecipient(name: string, rawTaxId: string, address: string | null | undefined, keyring: Keyring): InvoiceRecipient {
  const recipient = validateTaxId(rawTaxId);
  if (!recipient.valid) throw new RangeError('El NIF del destinatario de la factura no es válido.');
  return { name, taxId: recipient.normalized, address: address?.trim() ? address.trim() : null, keyring };
}

/** Factura completa de la gestión de un comercio: una línea con el IVA **encima** de la base (Sprint 3.5). Repetirla con la misma clave devuelve la misma factura. */
export async function issueInvoice(db: Db, input: IssueInvoiceInput, now: Date = new Date()) {
  if (!Number.isSafeInteger(input.baseAmountCents) || input.baseAmountCents <= 0) throw new RangeError('La base de la factura debe ser un importe positivo.');
  const recipient = validRecipient(input.recipientName, input.recipientTaxId, input.recipientAddress, input.keyring);
  return appendToChain(
    db,
    {
      idempotencyKey: input.idempotencyKey,
      invoiceType: 'F1',
      organizationId: input.organizationId,
      issuerTaxId: input.issuerTaxId,
      issuerName: input.issuerName ?? null,
      recipient,
      concept: input.concept,
      lines: [vatOnTopLine('SPONSOR_FEE', input.baseAmountCents, input.taxRateBps)],
      ...(input.sponsorId === undefined ? {} : { sponsorId: input.sponsorId }),
      ...(input.payoutId === undefined ? {} : { payoutId: input.payoutId })
    },
    now
  );
}

export interface CompleteInvoiceInput {
  idempotencyKey: string;
  organizationId: string;
  issuer: InvoiceIssuer;
  recipient: { name: string; taxId: string; address: string | null };
  keyring: Keyring;
  concept: string;
  /** Una por importe del libro mayor, con su propia cuota. */
  lines: InvoiceLineAmounts[];
  payoutId?: number;
  /** Factura del cargo a la entidad por las devoluciones que provocó (Sprint 5.20b2). */
  entityRefundChargeId?: number;
  /** Factura de la comisión que correspondía de una deuda por incumplimiento (Sprint 5.20c3). */
  entityDebtId?: number;
  /** Factura del pago de un servicio que KORUM pidió a la entidad (Sprint 5.20c4, decisión 233). */
  entityDebtPaymentId?: number;
}

/** Factura completa con varias líneas con el IVA dentro: la de una liquidación a la entidad, por todo lo retenido (decisión 50). */
export async function issueCompleteInvoice(db: Db, input: CompleteInvoiceInput, now: Date = new Date()) {
  if (input.lines.some((line) => line.totalAmountCents <= 0)) throw new RangeError('Una factura completa solo lleva importes positivos.');
  return appendToChain(
    db,
    {
      idempotencyKey: input.idempotencyKey,
      invoiceType: 'F1',
      organizationId: input.organizationId,
      issuerTaxId: input.issuer.taxId,
      issuerName: input.issuer.name,
      recipient: validRecipient(input.recipient.name, input.recipient.taxId, input.recipient.address, input.keyring),
      concept: input.concept,
      lines: input.lines,
      ...(input.payoutId === undefined ? {} : { payoutId: input.payoutId }),
      ...(input.entityRefundChargeId === undefined ? {} : { entityRefundChargeId: input.entityRefundChargeId }),
      ...(input.entityDebtId === undefined ? {} : { entityDebtId: input.entityDebtId }),
      ...(input.entityDebtPaymentId === undefined ? {} : { entityDebtPaymentId: input.entityDebtPaymentId })
    },
    now
  );
}

export interface SimplifiedInvoiceInput {
  idempotencyKey: string;
  organizationId: string;
  contributionId: number;
  issuer: InvoiceIssuer;
  concept: string;
  lines: InvoiceLineAmounts[];
}

/** Factura simplificada (art. 4 RD 1619/2012) de quien compra entradas o vales o paga Mi Hucha: sin destinatario, dentro de su recibo. */
export async function issueSimplifiedInvoice(db: Db, input: SimplifiedInvoiceInput, now: Date = new Date()) {
  if (input.lines.some((line) => line.totalAmountCents <= 0)) throw new RangeError('Una factura simplificada solo lleva importes positivos.');
  return appendToChain(
    db,
    { idempotencyKey: input.idempotencyKey, invoiceType: 'F2', organizationId: input.organizationId, contributionId: input.contributionId, issuerTaxId: input.issuer.taxId, issuerName: input.issuer.name, recipient: null, concept: input.concept, lines: input.lines },
    now
  );
}

export class RectificationNotAllowedError extends Error {
  constructor(invoiceNumber: string, reason: string) {
    super(`La factura ${invoiceNumber} no se puede rectificar aquí: ${reason}.`);
    this.name = 'RectificationNotAllowedError';
  }
}

export interface RectifyInvoiceInput {
  invoiceId: number;
  /** NIF emisor vigente. La rectificativa la emite el mismo obligado que la original: si el NIF ha cambiado, no se emite (gestión manual). */
  issuerTaxId: string;
  /** Razón social vigente, para la rectificativa si la original no la guardó. */
  issuerName?: string;
  keyring: Keyring;
  /** Motivo, para el concepto de la rectificativa (sin datos personales). */
  concept: string;
}

export interface RectifyByDifferenceInput extends RectifyInvoiceInput {
  idempotencyKey: string;
  /** Lo que cambia, por diferencias: en negativo lo que se anula. */
  lines: InvoiceLineAmounts[];
}

/**
 * Rectificativa por diferencias (art. 15 RD 1619/2012): `R1` de una completa, `R5` de una simplificada. Va en su propia serie, apunta a la que corrige y entra
 * en la misma cadena Veri*factu. Lo facturado nunca queda en negativo. El NIF del destinatario de una completa se descifra con la clave de la original y se
 * vuelve a cifrar con el número nuevo; el domicilio es el de la original.
 */
export async function rectifyByDifference(db: Db, input: RectifyByDifferenceInput, now: Date = new Date()) {
  // La misma rectificativa repetida (un aviso de PAYCOMET que llega dos veces) devuelve la que ya existe, antes de comprobar lo que queda por rectificar.
  const existing = await db.invoice.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
  if (existing) return existing;
  const original = await db.invoice.findUniqueOrThrow({ where: { id: input.invoiceId }, include: { rectifications: { select: { totalAmountCents: true } } } });
  const complete = original.invoiceType === 'F1';
  if (!complete && original.invoiceType !== 'F2') throw new RangeError(`La factura ${original.invoiceNumber} es una rectificativa: se rectifica la original.`);
  if (original.purgedAt) throw new RectificationNotAllowedError(original.invoiceNumber, 'ya se borró su destinatario al cumplir su plazo');
  if (original.issuerTaxId !== input.issuerTaxId) throw new RectificationNotAllowedError(original.invoiceNumber, 'el NIF emisor ha cambiado desde que se emitió');
  const difference = totalsOf(input.lines).totalAmountCents;
  const assertNotNegative = (rectified: readonly { totalAmountCents: number }[]) => {
    const already = rectified.reduce((total, rectification) => total + rectification.totalAmountCents, 0);
    if (original.totalAmountCents + already + difference < 0) throw new RangeError(`La rectificativa dejaría la factura ${original.invoiceNumber} en negativo.`);
  };
  assertNotNegative(original.rectifications);
  let recipient: InvoiceRecipient | null = null;
  if (complete) {
    if (!original.recipientTaxIdEnc || !original.recipientName) throw new RangeError(`La factura ${original.invoiceNumber} no guarda el NIF del destinatario.`);
    const taxId = openInvoiceRecipientTaxId(input.keyring, { invoiceNumber: original.invoiceNumber, recipientTaxIdEnc: original.recipientTaxIdEnc, recipientTaxIdKeyVersion: original.recipientTaxIdKeyVersion });
    recipient = { name: original.recipientName, taxId, address: original.recipientAddress, keyring: input.keyring };
  }
  return appendToChain(
    db,
    {
      idempotencyKey: input.idempotencyKey,
      invoiceType: complete ? 'R1' : 'R5',
      organizationId: original.organizationId,
      issuerTaxId: original.issuerTaxId,
      issuerName: original.issuerName ?? input.issuerName ?? null,
      recipient,
      concept: `${input.concept} · Rectifica ${original.invoiceNumber}`,
      lines: input.lines,
      rectifiesInvoiceId: original.id,
      // Otra rectificativa de la misma factura escrita mientras tanto cuenta: se vuelve a sumar con la cadena bloqueada.
      checkLocked: async (tx) => assertNotNegative(await tx.invoice.findMany({ where: { rectifiesInvoiceId: original.id }, select: { totalAmountCents: true } })),
      ...(original.sponsorId === null ? {} : { sponsorId: original.sponsorId }),
      ...(original.payoutId === null ? {} : { payoutId: original.payoutId }),
      ...(original.contributionId === null ? {} : { contributionId: original.contributionId }),
      ...(original.entityRefundChargeId === null ? {} : { entityRefundChargeId: original.entityRefundChargeId }),
      ...(original.entityDebtId === null ? {} : { entityDebtId: original.entityDebtId }),
      ...(original.entityDebtPaymentId === null ? {} : { entityDebtPaymentId: original.entityDebtPaymentId })
    },
    now
  );
}

/**
 * Rectificativa que anula una factura entera: sus mismas líneas en negativo, de modo que la suma de ambas es cero. Repetirla devuelve la misma rectificativa
 * (una factura se anula una sola vez).
 */
export async function rectifyInvoice(db: Db, input: RectifyInvoiceInput, now: Date = new Date()) {
  const original = await db.invoice.findUniqueOrThrow({ where: { id: input.invoiceId }, include: { lines: { orderBy: { position: 'asc' } } } });
  return rectifyByDifference(db, { ...input, idempotencyKey: `invoice:rectify:${original.id}`, lines: negatedLines(original.lines) }, now);
}

export type SubmitInvoiceOutcome = 'ACCEPTED' | 'ACCEPTED_WITH_ERRORS' | 'REJECTED' | 'RETRY_LATER' | 'UNKNOWN' | 'ALREADY_SENT';

/** Envía una factura al proveedor. La reserva (`PENDING` → `SENT`) impide enviarla dos veces, igual que `refundSendingAt` en los reembolsos. */
export async function submitInvoice(db: Db, provider: InvoicingProvider, invoiceId: number, now: Date = new Date()): Promise<SubmitInvoiceOutcome> {
  const invoice = await db.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
  if (!invoice.issuerTaxId) throw new Error(`La factura ${invoice.invoiceNumber} no se emitió con este servicio.`);
  // La huella apunta a la factura anterior: enviarlas fuera de orden registraría una cadena que el proveedor aún no tiene.
  const earlier = await db.invoice.findFirst({ where: { id: { lt: invoiceId }, verifactuStatus: { in: ['PENDING', 'SENT'] } }, select: { id: true } });
  if (earlier && invoice.verifactuStatus === 'PENDING') return 'RETRY_LATER';
  const { count } = await db.invoice.updateMany({ where: { id: invoiceId, verifactuStatus: 'PENDING' }, data: { verifactuStatus: 'SENT', sentAt: now } });
  if (count === 0) return 'ALREADY_SENT';

  const audit = (action: string, code: string) => db.auditLog.create({ data: { actorType: 'SYSTEM', organizationId: invoice.organizationId, action, targetType: 'Invoice', targetId: String(invoiceId), metadataJson: { code } } });
  try {
    const result = await provider.registerInvoice(recordOfInvoice(invoice, invoice.issuerTaxId), invoice.verifactuHash);
    await db.invoice.update({ where: { id: invoiceId }, data: { verifactuStatus: result.status, providerReference: result.providerReference } });
    if (result.status !== 'ACCEPTED') await audit('invoice.registration_issue', result.status);
    return result.status;
  } catch (error) {
    if (!(error instanceof InvoicingProviderError)) throw error;
    if (error.outcomeUnknown) {
      await audit('invoice.registration_unknown', error.code);
      return 'UNKNOWN';
    }
    await db.invoice.update({ where: { id: invoiceId }, data: { verifactuStatus: 'PENDING', sentAt: null } });
    await audit('invoice.registration_retry', error.code);
    return 'RETRY_LATER';
  }
}

/** Envía en orden las pendientes (hasta `limit`) y se detiene en la primera que no pase. La ejecuta la tarea `INVOICE_SUBMIT`. */
export async function submitPendingInvoices(db: Db, provider: InvoicingProvider, options: { limit?: number; now?: Date; deadline?: number } = {}): Promise<{ submitted: number; stoppedAt: number | null }> {
  const pending = await db.invoice.findMany({ where: { verifactuStatus: 'PENDING' }, orderBy: { id: 'asc' }, take: options.limit, select: { id: true } });
  let submitted = 0;
  for (const { id } of pending) {
    // Sin tiempo para otra llamada al proveedor: cortar una a medias deja la factura en `SENT` y obliga a resolverla a mano.
    if (options.deadline !== undefined && Date.now() > options.deadline) return { submitted, stoppedAt: null };
    const outcome = await submitInvoice(db, provider, id, options.now);
    if (outcome === 'RETRY_LATER' || outcome === 'UNKNOWN') return { submitted, stoppedAt: id };
    submitted += 1;
  }
  return { submitted, stoppedAt: null };
}

export class InvoiceNotAllowedError extends Error {
  constructor(invoiceId: number, reason: string) {
    super(`La factura ${invoiceId} no se puede resolver: ${reason}.`);
    this.name = 'InvoiceNotAllowedError';
  }
}

export type UnknownInvoiceResolution =
  /** El proveedor no la tiene: vuelve a la cola de envío. */
  | { registered: false }
  /** El proveedor la tiene, con este estado y esta referencia. */
  | { registered: true; status: 'ACCEPTED' | 'ACCEPTED_WITH_ERRORS' | 'REJECTED'; providerReference: string | null };

/**
 * Resuelve una factura de resultado desconocido, cuando una persona (solo un Super-Admin verificado, `VerifiedSuperadminActor`) ya ha comprobado en el
 * proveedor qué pasó. Mientras una esté en `SENT`, el envío de todas las siguientes se detiene. Queda en la auditoría.
 */
export async function resolveUnknownInvoice(db: Db, actor: VerifiedSuperadminActor, invoiceId: number, resolution: UnknownInvoiceResolution, now: Date = new Date()): Promise<void> {
  assertVerifiedSuperadmin(actor, 'invoice.resolve_unknown', now);
  await inTransaction(db, async (tx) => {
    await revalidateActor(tx, actor, 'invoice.resolve_unknown', now);
    const invoice = await tx.invoice.findUniqueOrThrow({ where: { id: invoiceId }, select: { organizationId: true } });
    const data = resolution.registered ? { verifactuStatus: resolution.status, providerReference: resolution.providerReference } : { verifactuStatus: 'PENDING' as const, sentAt: null };
    const { count } = await tx.invoice.updateMany({ where: { id: invoiceId, verifactuStatus: 'SENT' }, data });
    if (count === 0) throw new InvoiceNotAllowedError(invoiceId, 'no está pendiente de resolver');
    await tx.auditLog.create({
      data: { actorType: 'USER', actorUserId: actor.userId, organizationId: invoice.organizationId, action: 'invoice.registration_resolved', targetType: 'Invoice', targetId: String(invoiceId), metadataJson: { registered: resolution.registered } }
    });
  });
}

export interface ChainCheck {
  checked: number;
  brokenLinks: string[];
  /** Huella distinta de la que da el registro. Las facturas de demostración de la semilla no llevan NIF emisor ni huella oficial: no se recalculan. */
  wrongHashes: string[];
  /** Factura cuyas líneas no suman lo que dice su cabecera (Sprint 5.20b). */
  wrongLines: string[];
}

const OFFICIAL_HASH = /^[0-9A-F]{64}$/;

/** Recorre la cadena: cada factura debe apuntar a la anterior, su huella debe salir de sus propios datos y sus líneas deben sumar lo que dice. */
export async function verifyInvoiceChain(db: Db): Promise<ChainCheck> {
  const invoices = await db.invoice.findMany({ orderBy: { id: 'asc' }, include: { lines: { select: { baseAmountCents: true, taxAmountCents: true, totalAmountCents: true } } } });
  const result: ChainCheck = { checked: invoices.length, brokenLinks: [], wrongHashes: [], wrongLines: [] };
  let previousHash: string | null = null;
  for (const invoice of invoices) {
    if (invoice.prevVerifactuHash !== previousHash) result.brokenLinks.push(invoice.invoiceNumber);
    if (invoice.issuerTaxId && OFFICIAL_HASH.test(invoice.verifactuHash) && computeVerifactuHash(recordOfInvoice(invoice, invoice.issuerTaxId)) !== invoice.verifactuHash) result.wrongHashes.push(invoice.invoiceNumber);
    const sums = totalsOf(invoice.lines);
    if (sums.baseAmountCents !== invoice.baseAmountCents || sums.taxAmountCents !== invoice.taxAmountCents || sums.totalAmountCents !== invoice.totalAmountCents) result.wrongLines.push(invoice.invoiceNumber);
    previousHash = invoice.verifactuHash;
  }
  return result;
}
