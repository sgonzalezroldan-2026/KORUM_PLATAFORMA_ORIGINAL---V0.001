import type { Keyring } from '@/core/security/crypto';
import { normalizeTaxId } from '@/core/tax/tax-id';
import { openInvoiceRecipientTaxId } from '@/core/tax/tax-id-vault';
import { computeVerifactuHash, formatCents, generatedAtOf, issueDateOf, recordOfInvoice } from '@/core/tax/verifactu/huella';
import { altaProblems, MAX_RECORDS_PER_SUBMISSION, registroAlta, type AltaProblem, type SistemaInformatico, type VerifactuAltaInput } from '@/core/tax/verifactu/registro';
import type { XmlFragment } from '@/core/tax/verifactu/xml';
import type { VerifactuEnvironment } from '@/generated/prisma/enums';
import type { Db } from '@/lib/db';
import { sistemaInformaticoOf } from './verifactu-config';

/**
 * El lote que sale en un envío a la AEAT (Sprint 5.23): las facturas `PENDING` de un entorno, en el orden de la cadena y del mismo NIF emisor (la cabecera
 * lleva un solo obligado), cada una convertida en su registro de alta con lo que se guardó al emitirla. Una factura cuyo registro la AEAT rechazaría por su
 * forma (un NIF que no es válido, un importe que no cuadra) no sale: se aparta como rechazada por KORUM, para que no tumbe el envío entero. Tampoco sale la
 * que se retocó fuera de KORUM (su huella ya no sale de sus datos): la AEAT la aceptaría con errores y lo enviado no sería lo que se emitió. Lo que no es de la
 * factura sino de la configuración (el NIF de un destinatario cifrado con una clave que el servidor ya no tiene) no la aparta: el lote se para (`keyUnavailable`) y
 * la cola lo avisa como un fallo de configuración, para enviarla en cuanto vuelva la clave.
 */

const INVOICE_SELECT = {
  id: true,
  organizationId: true,
  invoiceNumber: true,
  invoiceType: true,
  issuerTaxId: true,
  issuerName: true,
  concept: true,
  recipientName: true,
  recipientTaxIdEnc: true,
  recipientTaxIdKeyVersion: true,
  taxAmountCents: true,
  totalAmountCents: true,
  prevVerifactuHash: true,
  verifactuHash: true,
  issuedAt: true,
  lines: { orderBy: { position: 'asc' }, select: { taxRateBps: true, baseAmountCents: true, taxAmountCents: true } },
  rectifiesInvoice: { select: { issuerTaxId: true, invoiceNumber: true, issuedAt: true } }
} as const;

export interface BatchInvoice {
  id: number;
  organizationId: string;
  invoiceNumber: string;
  issuedAt: Date;
}

export interface BuiltBatch {
  issuer: { name: string; taxId: string };
  records: XmlFragment[];
  included: BatchInvoice[];
  rejected: Array<BatchInvoice & { problems: AltaProblem[] }>;
}

/** Facturas completas cuyo NIF del destinatario no se puede descifrar con las claves que tiene el servidor: no sale nada hasta que vuelva la clave. */
export interface HeldBatch {
  keyUnavailable: number;
}

/** Marca de un NIF que no se pudo descifrar: no es un NIF vacío (eso sí sería un defecto de la factura). */
const KEY_UNAVAILABLE = Symbol('key-unavailable');

type InvoiceRow = Awaited<ReturnType<typeof loadPending>>[number];

function loadPending(tx: Db, environment: VerifactuEnvironment) {
  return tx.invoice.findMany({ where: { verifactuStatus: 'PENDING', verifactuEnvironment: environment }, orderBy: { id: 'asc' }, take: MAX_RECORDS_PER_SUBMISSION, select: INVOICE_SELECT });
}

function recipientOf(invoice: InvoiceRow, keyring: Keyring): { name: string; taxId: string } | null | typeof KEY_UNAVAILABLE {
  if (invoice.invoiceType !== 'F1' && invoice.invoiceType !== 'R1') return null;
  if (!invoice.recipientName || !invoice.recipientTaxIdEnc) return { name: invoice.recipientName ?? '', taxId: '' };
  try {
    return { name: invoice.recipientName, taxId: openInvoiceRecipientTaxId(keyring, { invoiceNumber: invoice.invoiceNumber, recipientTaxIdEnc: invoice.recipientTaxIdEnc, recipientTaxIdKeyVersion: invoice.recipientTaxIdKeyVersion }) };
  } catch {
    // Sin la clave con que se cifró (una rotación sin la clave anterior en `ENCRYPTION_PREVIOUS_KEYS`), el NIF no se puede leer: es la configuración, no la factura,
    // y no sale nada hasta que vuelva. Con la clave presente, no descifrar es un dato dañado de esta factura: se aparta sola (`RECIPIENT`) y las demás siguen.
    if (invoice.recipientTaxIdKeyVersion === null || !keyring.keys.has(invoice.recipientTaxIdKeyVersion)) return KEY_UNAVAILABLE;
    return { name: invoice.recipientName, taxId: '' };
  }
}

/** El registro de alta de una factura emitida, con los valores de su huella. */
export function altaInputOf(invoice: InvoiceRow, previous: { issuerTaxId: string | null; invoiceNumber: string; issuedAt: Date; verifactuHash: string } | null, keyring: Keyring): VerifactuAltaInput | typeof KEY_UNAVAILABLE {
  const rectified = invoice.rectifiesInvoice;
  const recipient = recipientOf(invoice, keyring);
  if (recipient === KEY_UNAVAILABLE) return KEY_UNAVAILABLE;
  return {
    issuerTaxId: invoice.issuerTaxId ?? '',
    issuerName: invoice.issuerName ?? '',
    invoiceNumber: invoice.invoiceNumber,
    issueDate: issueDateOf(invoice.issuedAt),
    invoiceType: invoice.invoiceType as VerifactuAltaInput['invoiceType'],
    concept: invoice.concept,
    recipient,
    // La factura rectificada y la anterior se citan con el NIF normalizado: no entra en la huella de este registro y es como la AEAT las tiene.
    rectified: rectified ? { issuerTaxId: normalizeTaxId(rectified.issuerTaxId ?? ''), invoiceNumber: rectified.invoiceNumber, issueDate: issueDateOf(rectified.issuedAt) } : null,
    lines: invoice.lines,
    taxAmountCents: invoice.taxAmountCents,
    totalAmountCents: invoice.totalAmountCents,
    taxTotal: formatCents(invoice.taxAmountCents),
    amountTotal: formatCents(invoice.totalAmountCents),
    previous: previous ? { issuerTaxId: normalizeTaxId(previous.issuerTaxId ?? ''), invoiceNumber: previous.invoiceNumber, issueDate: issueDateOf(previous.issuedAt), hash: previous.verifactuHash } : null,
    generatedAt: generatedAtOf(invoice.issuedAt),
    hash: invoice.verifactuHash
  };
}

/** Construye el siguiente lote, `null` si no hay nada pendiente en ese entorno o, si el NIF de algún destinatario no se puede descifrar, cuántos esperan por eso. */
export async function buildNextBatch(tx: Db, environment: VerifactuEnvironment, keyring: Keyring): Promise<BuiltBatch | HeldBatch | null> {
  const pending = await loadPending(tx, environment);
  const first = pending[0];
  if (!first) return null;
  // Un solo obligado por envío: si el NIF emisor cambió (de la sociedad de pruebas a la real), el lote acaba en la última factura del primero.
  const firstOtherIssuer = pending.findIndex((invoice) => invoice.issuerTaxId !== first.issuerTaxId);
  const sameIssuer = firstOtherIssuer === -1 ? pending : pending.slice(0, firstOtherIssuer);
  const previousHashes = sameIssuer.map((invoice) => invoice.prevVerifactuHash).filter((hash): hash is string => hash !== null);
  const previousRows = await tx.invoice.findMany({ where: { verifactuHash: { in: previousHashes } }, select: { issuerTaxId: true, invoiceNumber: true, issuedAt: true, verifactuHash: true } });
  const previousByHash = new Map(previousRows.map((row) => [row.verifactuHash, row]));
  const checked: Array<{ invoice: InvoiceRow; input: VerifactuAltaInput; problems: AltaProblem[] }> = [];
  let keyUnavailable = 0;
  for (const invoice of sameIssuer) {
    const previous = invoice.prevVerifactuHash === null ? null : (previousByHash.get(invoice.prevVerifactuHash) ?? null);
    const input = altaInputOf(invoice, previous, keyring);
    if (input === KEY_UNAVAILABLE) {
      keyUnavailable += 1;
      continue;
    }
    const problems = altaProblems(input);
    // Una huella anterior que no está en la base rompería el encadenamiento que se envía: el registro no sale así.
    if (invoice.prevVerifactuHash !== null && previous === null) problems.push('PREVIOUS_NOT_FOUND');
    // Retocada fuera de KORUM: la huella ya no sale de sus datos.
    if (problems.length === 0 && computeVerifactuHash(recordOfInvoice(invoice, input.issuerTaxId)) !== invoice.verifactuHash) problems.push('HASH_MISMATCH');
    checked.push({ invoice, input, problems });
  }
  // Nada sale mientras falte una clave: ni las demás (la consola avisa una vez de la configuración, sin abrir y cerrar el aviso con cada envío).
  if (keyUnavailable > 0) return { keyUnavailable };
  // La cabecera lleva el obligado de la primera factura que sale (una apartada podría no tener la razón social).
  const sendable = checked.find((entry) => entry.problems.length === 0);
  const issuer = { name: sendable?.input.issuerName ?? '', taxId: first.issuerTaxId ?? '' };
  const system: SistemaInformatico = sistemaInformaticoOf(issuer, environment);

  const batch: BuiltBatch = { issuer, records: [], included: [], rejected: [] };
  for (const { invoice, input, problems } of checked) {
    const summary = { id: invoice.id, organizationId: invoice.organizationId, invoiceNumber: invoice.invoiceNumber, issuedAt: invoice.issuedAt };
    if (problems.length > 0) batch.rejected.push({ ...summary, problems });
    else {
      batch.records.push(registroAlta(input, system));
      batch.included.push(summary);
    }
  }
  return batch;
}
