import type { Db } from '@/lib/db';
import { purchasePendingKey } from '@/services/invoicing/purchase-invoices';
import type { EmailInvoice, TemplateContext } from './templates/email-content';

/**
 * Datos de la entidad y de la iniciativa que necesita una plantilla, leídos al enviar (no al escribir el mensaje): así el recibo o el
 * aviso muestran el título actual y los mensajes que escriben las tareas (que solo guardan identificadores) siguen sirviendo.
 */

export class EmailContextError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'EmailContextError';
  }
}

const INITIATIVE_SELECT = {
  id: true,
  title: true,
  closesAt: true,
  goalCents: true,
  raisedCents: true,
  totalContributions: true,
  selfBoostCents: true,
  ticketSubtype: true,
  ticketVenue: true,
  voucherValidUntil: true,
  status: true,
  format: true,
  thanksMessage: true,
  organizationId: true,
  organization: { select: { name: true, legalName: true, slug: true, suspensions: { where: { liftedAt: null, initiativeId: null }, select: { id: true }, take: 1 } } },
  // Una suspensión activa de la campaña o de la entidad entera: el aviso de las 72 horas no sale y el recibo no invita a compartir (Sprint 5.25a).
  suspensions: { where: { liftedAt: null }, select: { id: true }, take: 1 }
} as const;

const initiativeIdOf = (payload: unknown): number | undefined => {
  const value = typeof payload === 'object' && payload !== null ? (payload as { initiativeId?: unknown }).initiativeId : undefined;
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
};

export async function loadEmailContext(db: Db, message: { organizationId: string | null; payloadJson: unknown }, needs: 'initiative' | 'organization' | undefined): Promise<Pick<TemplateContext, 'organization' | 'initiative'>> {
  const initiativeId = initiativeIdOf(message.payloadJson);
  if (initiativeId !== undefined) {
    const initiative = await db.initiative.findUnique({ where: { id: initiativeId }, select: INITIATIVE_SELECT });
    if (!initiative) throw new EmailContextError('La iniciativa del mensaje ya no existe.');
    // Un mensaje de una entidad nunca debe mostrar datos de otra: sin entidad en el mensaje no hay con qué comprobarlo, y si no coinciden, no se envía.
    if (!message.organizationId) throw new EmailContextError('El mensaje cita una iniciativa pero no indica su entidad.');
    if (message.organizationId !== initiative.organizationId) throw new EmailContextError('La iniciativa del mensaje es de otra entidad.');
    const { suspensions, organization: { suspensions: entitySuspensions, ...organization }, ...view } = initiative;
    return { organization, initiative: { ...view, suspended: suspensions.length > 0 || entitySuspensions.length > 0 } };
  }
  if (message.organizationId) {
    const organization = await db.organization.findUnique({ where: { id: message.organizationId }, select: { name: true, legalName: true, slug: true } });
    if (!organization) throw new EmailContextError('La entidad del mensaje ya no existe.');
    return { organization };
  }
  if (needs) throw new EmailContextError(`La plantilla necesita ${needs === 'initiative' ? 'una iniciativa' : 'una entidad'} y el mensaje no la indica.`);
  return {};
}

const contributionIdOf = (payload: unknown): number | undefined => {
  const value = typeof payload === 'object' && payload !== null ? (payload as { contributionId?: unknown }).contributionId : undefined;
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
};

/**
 * Factura simplificada de la compra del mensaje (Sprint 5.20b), leída al enviar: la emitida con lo que ya la rectifica o, si su emisión quedó pendiente, «en
 * preparación». `undefined` si el mensaje no cita una compra (los escritos antes del sprint), si la compra no es de la entidad del mensaje o si no lleva factura
 * (una donación, o una compra sin gestión). El enlace lo firma quien envía con su secreto.
 */
export async function loadEmailInvoice(db: Db, message: { organizationId: string | null; payloadJson: unknown }, link: (contributionId: number) => string): Promise<EmailInvoice | undefined> {
  const contributionId = contributionIdOf(message.payloadJson);
  if (contributionId === undefined || !message.organizationId) return undefined;
  const contribution = await db.contribution.findUnique({ where: { id: contributionId }, select: { organizationId: true } });
  if (!contribution || contribution.organizationId !== message.organizationId) return undefined;
  const invoice = await db.invoice.findFirst({
    where: { contributionId, invoiceType: 'F2' },
    select: {
      invoiceNumber: true,
      issuedAt: true,
      issuerName: true,
      issuerTaxId: true,
      baseAmountCents: true,
      taxAmountCents: true,
      totalAmountCents: true,
      verifactuQrUrl: true,
      lines: { orderBy: { position: 'asc' }, select: { kind: true, totalAmountCents: true } },
      rectifications: { select: { totalAmountCents: true } }
    }
  });
  if (invoice) {
    return {
      status: 'ISSUED',
      invoiceNumber: invoice.invoiceNumber,
      issuedAt: invoice.issuedAt,
      issuerName: invoice.issuerName,
      issuerTaxId: invoice.issuerTaxId,
      lines: invoice.lines,
      baseAmountCents: invoice.baseAmountCents,
      taxAmountCents: invoice.taxAmountCents,
      totalAmountCents: invoice.totalAmountCents,
      rectifiedCents: invoice.rectifications.reduce((sum, rectification) => sum + rectification.totalAmountCents, 0),
      url: link(contributionId),
      verifactuQrUrl: invoice.verifactuQrUrl
    };
  }
  const pending = await db.opsAlert.findUnique({ where: { dedupeKey: purchasePendingKey(contributionId) }, select: { status: true } });
  return pending?.status === 'OPEN' ? { status: 'PENDING', url: link(contributionId) } : undefined;
}
