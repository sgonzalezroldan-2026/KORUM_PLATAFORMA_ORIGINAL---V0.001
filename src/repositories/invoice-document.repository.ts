import { getKeyring } from '@/config/keyring';
import type { InvoiceDocumentInput, InvoiceDocumentTranslator } from '@/core/tax/invoice-document';
import type { KorumPrismaClient } from '@/lib/prisma';
import { authorizeConsoleSession } from '@/services/admin/console-alerts.service';
import { invoiceOwner, renderInvoicePdf, type InvoicePdf } from '@/services/invoicing/invoice-document.service';
import { authorizeTenant, recordAudit, recordCrossTenantAttempt, recordKorumEntityAccess, recordMissingResourceProbe, TenantAccessError, type SessionActor } from './tenant-guard';

/**
 * Descarga de facturas de KORUM en PDF (Sprint 5.20b): quién puede abrir cuál.
 *
 * - **Panel de la entidad:** quien firma por ella (`DIRECTOR` o `COSIGNER`) con el segundo factor, y solo las facturas de **sus** liquidaciones (las que KORUM
 *   le emite por lo retenido) con sus rectificativas. Nunca la de un comercio ni la simplificada de quien compra, que son de KORUM a otra persona. Un
 *   identificador de otra entidad responde igual que uno que no existe; la auditoría sí los distingue.
 * - **Consola:** el Super-Admin con su segundo factor, cualquier factura, como un acceso a los datos de esa entidad. También la de una entidad cerrada: las
 *   facturas son de KORUM, que las conserva por obligación propia, y no forman parte de la copia bloqueada (condiciones para entidades §15.3, B2 del 5.10d).
 *
 * Cada descarga queda en `AuditLog` (`invoice.downloaded`) antes de entregar el PDF: si no se puede anotar, no se entrega.
 */

type Locale = InvoiceDocumentInput['locale'];

export async function downloadPayoutInvoice(db: KorumPrismaClient, actor: SessionActor, organizationId: string, invoiceId: number, locale: Locale, t: InvoiceDocumentTranslator): Promise<InvoicePdf | null> {
  if (actor.kind === 'user' && actor.secondFactor !== true) {
    await recordAudit(db, actor, { action: 'tenant.access_denied', organizationId, targetType: 'Organization', targetId: organizationId, metadata: { reason: 'SECOND_FACTOR_REQUIRED', attempted: 'invoice.read' } });
    throw new TenantAccessError('ROLE_NOT_ALLOWED');
  }
  await authorizeTenant(db, actor, organizationId, { roles: ['DIRECTOR', 'COSIGNER'], action: 'invoice.read', targetType: 'Invoice', targetId: invoiceId });
  const pdf = await renderInvoicePdf(db, getKeyring(), invoiceId, { kind: 'organizationPayouts', organizationId }, locale, t);
  if (!pdf) {
    const owner = await invoiceOwner(db, invoiceId);
    const probe = { organizationId, resourceType: 'Invoice', resourceId: invoiceId };
    if (owner && owner !== organizationId) await recordCrossTenantAttempt(db, actor, { ...probe, ownerOrganizationId: owner });
    else await recordMissingResourceProbe(db, actor, probe);
    return null;
  }
  await recordAudit(db, actor, { action: 'invoice.downloaded', organizationId, targetType: 'Invoice', targetId: String(invoiceId), metadata: { invoiceNumber: pdf.invoiceNumber, scope: 'entity' } }, { required: true });
  return pdf;
}

export async function downloadConsoleInvoice(db: KorumPrismaClient, actor: SessionActor, invoiceId: number, locale: Locale, t: InvoiceDocumentTranslator): Promise<InvoicePdf | null> {
  await authorizeConsoleSession(db, actor, 'console.invoice', 'Invoice');
  const owner = await invoiceOwner(db, invoiceId);
  if (!owner) return null;
  await recordKorumEntityAccess(db, actor, owner, 'console.invoice', { targetType: 'Invoice', targetId: String(invoiceId) });
  const pdf = await renderInvoicePdf(db, getKeyring(), invoiceId, { kind: 'console' }, locale, t);
  if (!pdf) return null;
  await recordAudit(db, actor, { action: 'invoice.downloaded', organizationId: owner, targetType: 'Invoice', targetId: String(invoiceId), metadata: { invoiceNumber: pdf.invoiceNumber, scope: 'console' } }, { required: true });
  return pdf;
}
