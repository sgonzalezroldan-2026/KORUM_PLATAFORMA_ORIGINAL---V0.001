import { totalsOf, type InvoiceLineAmounts } from '@/core/finance/invoice-lines';
import type { Keyring } from '@/core/security/crypto';
import { normalizeTaxId } from '@/core/tax/tax-id';
import { sealInvoiceRecipientTaxId } from '@/core/tax/tax-id-vault';
import { inTransaction, isRootDb, isUniqueViolation, QUEUED_TRANSACTION, type Db } from '@/lib/db';
import { getSetting } from '@/services/settings/settings.service';
import { computeVerifactuHash, invoiceYearOf, recordOfInvoice, verifactuQrUrl } from '@/core/tax/verifactu/huella';
import { environmentForNewInvoice, qrBaseUrlOf } from './verifactu/verifactu-config';
import { kickVerifactuQueue } from './verifactu/verifactu-kick';

/**
 * La cadena de facturas de KORUM (skill korum-fiscal-invoicing §2 y §3; QA-REG02). Cada factura encadena su huella con la anterior y lleva el número
 * siguiente de su serie, así que dos a la vez se ponen en cola con un **bloqueo propio** de la transacción (Sprint 5.20b). Antes se bloqueaba la fila de
 * `GlobalConfig`, que también bloquea quien cambia las reglas globales (y después las entidades): con facturas en los cobros, eso podía cruzarse.
 *
 * Desde el Sprint 5.23 (decisión 246), cada factura se emite con el estado del envío a la AEAT de ese momento: con el interruptor encendido, con su entorno, su
 * QR y en la cola (que se vacía después de responder); apagado, «sin enviar», sin QR, y no entra nunca en la cola. La emisión no espera a la AEAT.
 */

/** Las cuatro clases de factura que emite KORUM y su serie, cada una con su numeración por año (art. 6 RD 1619/2012). */
export const INVOICE_SERIES = { F1: 'FAC', R1: 'REC', F2: 'FS', R5: 'RFS' } as const;
export type InvoiceType = keyof typeof INVOICE_SERIES;

const CHAIN_LOCK = 'korum:invoice-chain';

/** Pone a la transacción en la cola de la cadena: hasta confirmarla, nadie más numera ni encadena. Se puede pedir varias veces en la misma transacción. */
export async function lockInvoiceChain(tx: Db): Promise<void> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${CHAIN_LOCK}))::text`;
}

async function nextInvoiceNumber(tx: Db, year: number, series: string): Promise<string> {
  const prefix = `${series}-${year}-`;
  const latest = await tx.invoice.findFirst({ where: { series, invoiceNumber: { startsWith: prefix } }, orderBy: { id: 'desc' }, select: { invoiceNumber: true } });
  const sequence = latest ? Number(latest.invoiceNumber.slice(prefix.length)) + 1 : 1;
  if (!Number.isSafeInteger(sequence)) throw new Error(`Numeración de facturas ilegible tras ${latest?.invoiceNumber}.`);
  return `${prefix}${String(sequence).padStart(4, '0')}`;
}

export { recordOfInvoice };

/** Destinatario de una factura completa. Una simplificada no lleva ninguno. */
export interface InvoiceRecipient {
  name: string;
  /** NIF ya validado y normalizado; en claro solo en memoria: se guarda cifrado con el número de la factura como contexto. */
  taxId: string;
  /** Domicilio tal como es al emitirla; sin él, la factura sale igual y la consola avisa (decisión 183). */
  address: string | null;
  keyring: Keyring;
}

export interface ChainedInvoice {
  idempotencyKey: string;
  invoiceType: InvoiceType;
  organizationId: string;
  issuerTaxId: string;
  /** Razón social del emisor: se guarda con la factura, que no cambia aunque cambie el ajuste de la consola. */
  issuerName: string | null;
  recipient: InvoiceRecipient | null;
  concept: string;
  /** En una rectificativa, por diferencias: lo que se corrige (casi siempre en negativo). */
  lines: InvoiceLineAmounts[];
  rectifiesInvoiceId?: number;
  sponsorId?: number;
  payoutId?: number;
  contributionId?: number;
  /** El cargo a la entidad por las devoluciones que provocó (Sprint 5.20b2). */
  entityRefundChargeId?: number;
  /** La deuda por incumplimiento de tipo «comisión que correspondía» (Sprint 5.20c3). */
  entityDebtId?: number;
  /** El pago de un servicio que KORUM pidió a la entidad (Sprint 5.20c4). */
  entityDebtPaymentId?: number;
  /** Comprobación con la cadena ya bloqueada, justo antes de escribir (una rectificativa no deja lo facturado en negativo). */
  checkLocked?: (tx: Db) => Promise<void>;
}

const SIMPLIFIED: ReadonlySet<InvoiceType> = new Set(['F2', 'R5']);

/** Domicilio de KORUM de los datos de empresa de la consola, tal como está al emitir. Sin él (o ilegible) la factura sale igual y el PDF no lo enseña. */
async function issuerAddressOf(tx: Db): Promise<string | null> {
  try {
    return (await getSetting(tx, 'platform.company'))?.address.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Escribe una factura al final de la cadena, con su número, su huella y sus líneas. Repetirla con la misma clave devuelve la misma factura. Dentro de una
 * transacción ajena, el bloqueo dura hasta que esta se confirma.
 */
export async function appendToChain(db: Db, input: ChainedInvoice, now: Date) {
  if (input.lines.length === 0) throw new RangeError('Una factura sin líneas no se emite.');
  const totals = totalsOf(input.lines);
  // El NIF del emisor entra tal cual en la huella, el QR y el registro de la AEAT: siempre normalizado (`B12345674`), venga de donde venga.
  const issuerTaxId = normalizeTaxId(input.issuerTaxId);
  const existing = await db.invoice.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
  if (existing) return existing;
  try {
    const invoice = await inTransaction(db, async (tx) => {
      await lockInvoiceChain(tx);
      const repeated = await tx.invoice.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
      if (repeated) return repeated;
      await input.checkLocked?.(tx);

      const previous = await tx.invoice.findFirst({ orderBy: { id: 'desc' }, select: { verifactuHash: true, issuedAt: true } });
      // Se fija tras el bloqueo y nunca antes que la anterior: quien esperó turno en Nochevieja no queda detrás con un año pasado. En segundos,
      // porque la huella se debe poder recalcular con lo que queda guardado.
      const issuedAt = new Date(Math.max(Math.floor(now.getTime() / 1000) * 1000, previous?.issuedAt.getTime() ?? 0));
      const series = INVOICE_SERIES[input.invoiceType];
      const issuerAddress = await issuerAddressOf(tx);
      const invoiceNumber = await nextInvoiceNumber(tx, invoiceYearOf(issuedAt), series);
      const record = recordOfInvoice({ invoiceNumber, invoiceType: input.invoiceType, ...totals, prevVerifactuHash: previous?.verifactuHash ?? null, issuedAt }, issuerTaxId);
      const recipient = input.recipient;
      const environment = await environmentForNewInvoice(tx);
      const invoice = await tx.invoice.create({
        data: {
          invoiceNumber,
          series,
          invoiceType: input.invoiceType,
          rectifiesInvoiceId: input.rectifiesInvoiceId ?? null,
          idempotencyKey: input.idempotencyKey,
          organizationId: input.organizationId,
          sponsorId: input.sponsorId ?? null,
          payoutId: input.payoutId ?? null,
          contributionId: input.contributionId ?? null,
          entityRefundChargeId: input.entityRefundChargeId ?? null,
          entityDebtId: input.entityDebtId ?? null,
          entityDebtPaymentId: input.entityDebtPaymentId ?? null,
          recipientName: recipient?.name ?? null,
          recipientAddress: recipient?.address ?? null,
          ...(recipient ? sealInvoiceRecipientTaxId(recipient.keyring, invoiceNumber, recipient.taxId) : {}),
          issuerTaxId,
          issuerName: input.issuerName,
          issuerAddress,
          concept: input.concept.slice(0, 300),
          baseAmountCents: totals.baseAmountCents,
          taxRateBps: input.lines[0]!.taxRateBps,
          taxAmountCents: totals.taxAmountCents,
          totalAmountCents: totals.totalAmountCents,
          prevVerifactuHash: record.previousHash,
          verifactuHash: computeVerifactuHash(record),
          verifactuEnvironment: environment,
          verifactuQrUrl: environment ? verifactuQrUrl(record, qrBaseUrlOf(environment)) : null,
          verifactuStatus: environment ? 'PENDING' : 'NOT_SUBMITTED',
          issuedAt,
          // Solo los importes de cada línea: quien llama puede pasar filas leídas de otra factura (una rectificativa entera), con su `id` y su `invoiceId`.
          lines: {
            create: input.lines.map((line, index) => ({ position: index + 1, kind: line.kind, baseAmountCents: line.baseAmountCents, taxRateBps: line.taxRateBps, taxAmountCents: line.taxAmountCents, totalAmountCents: line.totalAmountCents }))
          }
        }
      });
      await tx.auditLog.create({
        data: {
          actorType: 'SYSTEM',
          organizationId: input.organizationId,
          action: SIMPLIFIED.has(input.invoiceType) ? (input.rectifiesInvoiceId ? 'invoice.simplified_rectified' : 'invoice.simplified_issued') : input.rectifiesInvoiceId ? 'invoice.rectified' : 'invoice.issued',
          targetType: 'Invoice',
          targetId: String(invoice.id),
          metadataJson: { invoiceNumber, invoiceType: input.invoiceType, totalAmountCents: totals.totalAmountCents, rectifiesInvoiceId: input.rectifiesInvoiceId ?? null }
        }
      });
      return invoice;
    }, QUEUED_TRANSACTION);
    if (invoice.verifactuStatus === 'PENDING') kickVerifactuQueue();
    return invoice;
  } catch (error) {
    // Dos llamadas con la misma clave a la vez: se devuelve la que ganó. Dentro de una transacción ajena la violación la aborta y no se puede consultar nada más en ella:
    // que lo reintente quien la abrió (al reintentar, la clave ya existe y devuelve la misma factura).
    if (!isUniqueViolation(error) || !isRootDb(db)) throw error;
    const winner = await db.invoice.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
    if (!winner) throw error;
    return winner;
  }
}
