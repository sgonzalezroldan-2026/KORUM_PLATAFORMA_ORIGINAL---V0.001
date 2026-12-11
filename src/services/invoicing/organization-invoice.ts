import { raiseAlert, resolveAlert } from '@/core/jobs/ops-alerts';
import { fiscalAddressOf } from '@/core/onboarding/fiscal-address';
import { validateTaxId, type TaxIdValidation } from '@/core/tax/tax-id';
import type { Db } from '@/lib/db';
import { issueCompleteInvoice, type CompleteInvoiceInput } from './invoice.service';
import type { InvoicingContext } from './invoicing-context';

/**
 * Lo común de las facturas completas de KORUM a una entidad (la liquidación, el cargo por las devoluciones que provocó, la comisión de una deuda por
 * incumplimiento, la tasa de un contracargo y el pago de un servicio): leer sus datos de destinatario y, ya comprobados el emisor y su NIF, emitir la factura,
 * avisar si falta el domicilio fiscal y cerrar la alerta de la factura pendiente. Cada factura conserva en su archivo sus retornos tempranos, cuándo lee el
 * emisor y su propia alerta `INVOICE_PENDING`.
 */

export const recipientIncompleteKey = (organizationId: string) => `INVOICE_RECIPIENT_INCOMPLETE:${organizationId}`;

const RECIPIENT_SELECT = { legalName: true, cif: true, fiscalAddress: true, postalCode: true, city: true, province: true } as const;

export interface InvoiceRecipient {
  legalName: string;
  cif: string | null;
  fiscalAddress: string | null;
  postalCode: string | null;
  city: string | null;
  province: string;
}

/** La entidad como destinataria de su factura y su NIF ya comprobado (`null` si no tiene). */
export async function loadInvoiceRecipient(tx: Db, organizationId: string): Promise<{ organization: InvoiceRecipient; taxId: TaxIdValidation | null }> {
  const organization = await tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: RECIPIENT_SELECT });
  return { organization, taxId: organization.cif ? validateTaxId(organization.cif) : null };
}

/** Lo propio de cada factura: el emisor, el destinatario y el llavero los pone `issueOrganizationInvoiceInTx`. */
export type OrganizationInvoice = Pick<CompleteInvoiceInput, 'idempotencyKey' | 'concept' | 'lines' | 'payoutId' | 'entityRefundChargeId' | 'entityDebtId' | 'entityDebtPaymentId'>;

export interface OrganizationInvoiceInput {
  organizationId: string;
  invoicing: InvoicingContext;
  organization: InvoiceRecipient;
  /** El NIF de la entidad ya validado y normalizado. */
  taxIdNormalized: string;
  /** La alerta `INVOICE_PENDING` de esta factura, que se cierra al emitirla. */
  pendingKey: string;
  /** El detalle de la alerta `INVOICE_RECIPIENT_INCOMPLETE` si la entidad no tiene domicilio fiscal: de qué factura es. */
  incompleteDetail: Record<string, number>;
  invoice: OrganizationInvoice;
}

/** Emite la factura completa (sin domicilio fiscal, sale con lo que hay y la consola avisa) y cierra su alerta pendiente. */
export async function issueOrganizationInvoiceInTx(tx: Db, input: OrganizationInvoiceInput, at: Date): Promise<void> {
  const { organizationId, invoicing, organization } = input;
  const address = fiscalAddressOf(organization);
  await issueCompleteInvoice(
    tx,
    {
      ...input.invoice,
      organizationId,
      issuer: { taxId: invoicing.issuerTaxId, name: invoicing.issuerName },
      recipient: { name: organization.legalName, taxId: input.taxIdNormalized, address },
      keyring: invoicing.keyring
    },
    at
  );
  if (!address) {
    await raiseAlert(tx, { type: 'INVOICE_RECIPIENT_INCOMPLETE', severity: 'INFO', dedupeKey: recipientIncompleteKey(organizationId), organizationId, targetType: 'Organization', targetId: organizationId, detail: input.incompleteDetail }, at);
  }
  await resolveAlert(tx, input.pendingKey, at);
}
