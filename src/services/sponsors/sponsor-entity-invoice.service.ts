import { signCheckoutResult } from '@/core/checkout/checkout-rules';
import { fiscalRetainUntil } from '@/core/privacy/retention-policy';
import { SIGNER_ROLES } from '@/core/security/double-check-evaluation';
import { inTransaction } from '@/lib/db';
import type { KorumPrismaClient } from '@/lib/prisma';
import { reserveAttempt } from '@/lib/rate-limit';
import { SPONSOR_INVOICE_ORG_RULE, SPONSOR_INVOICE_SPONSOR_RULE } from '@/lib/rate-limit-rules';
import { requireOwnedResource } from '@/repositories/ownership';
import { authorizeTenant, recordAudit, TenantAccessError, type SessionActor } from '@/repositories/tenant-guard';
import { getFileUrl, uploadFile } from '@/services/storage/file-asset.service';
import type { StorageProvider } from '@/services/storage/storage-provider';
import { ADMITTED_SPONSOR_STATUSES } from './sponsor-category';

/**
 * Factura de la entidad al comercio en modo publicidad (Sprint 5.16c, decisión 120). La publicidad la presta la entidad: es ella quien emite la factura del
 * patrocinio con su IVA (que el comercio pagó encima del nivel) y la sube aquí, en PDF, después de admitirlo. Solo `DIRECTOR` o `COSIGNER` de **esa** entidad, con el
 * segundo factor; el Super-Admin no la sube. Al subirla, el comercio recibe un email con el enlace para descargarla (el de su pedido). Una nueva sustituye a la que
 * se ve (un error se corrige con otra factura, que la entidad emite); la anterior se conserva con su plazo. No retiene ni retrasa ningún dinero.
 *
 * Se conserva 6 años desde el cierre del ejercicio del cobro (tabla de plazos §3.8), como los demás documentos fiscales.
 */

export const MAX_ENTITY_INVOICE_BYTES = 4 * 1024 * 1024;

export type EntityInvoiceRejection = 'NOT_INVOICEABLE' | 'RATE_LIMITED';

export class EntityInvoiceError extends Error {
  readonly reason: EntityInvoiceRejection;

  constructor(reason: EntityInvoiceRejection) {
    super(`No se puede subir la factura de la entidad: ${reason}.`);
    this.name = 'EntityInvoiceError';
    this.reason = reason;
  }
}

type Action = 'sponsor.entity_invoice_upload' | 'sponsor.entity_invoice_open';

async function authorize(db: KorumPrismaClient, actor: SessionActor, organizationId: string, sponsorId: number, action: Action): Promise<string> {
  if (actor.kind !== 'user' || actor.secondFactor !== true) {
    await recordAudit(db, actor, { action: 'tenant.access_denied', organizationId, targetType: 'Sponsor', targetId: String(sponsorId), metadata: { reason: 'SECOND_FACTOR_REQUIRED', attempted: action } });
    throw new TenantAccessError(actor.kind === 'user' ? 'ROLE_NOT_ALLOWED' : 'ANONYMOUS');
  }
  await authorizeTenant(db, actor, organizationId, { roles: SIGNER_ROLES, action, targetType: 'Sponsor', targetId: sponsorId, allowSuperadmin: false });
  const owner = await db.sponsor.findUnique({ where: { id: sponsorId }, select: { organizationId: true } });
  await requireOwnedResource(db, actor, { organizationId, resourceType: 'Sponsor', resourceId: sponsorId, resourceLabel: 'Comercio', ownerOrganizationId: owner?.organizationId ?? null });
  return (actor as Extract<SessionActor, { kind: 'user' }>).userId;
}

/** Un comercio al que la entidad debe su factura: en publicidad, con IVA de la entidad, admitido y cobrado (no una renovación que aún puede devolverse). */
const INVOICEABLE = { mode: 'ADVERTISING' as const, entityVatCents: { gt: 0 }, status: { in: [...ADMITTED_SPONSOR_STATUSES] }, paidAt: { not: null }, duplicateHeldUntil: null, contribution: { status: 'COMPLETED' as const } };

export interface UploadEntityInvoiceInput {
  organizationId: string;
  sponsorId: number;
  bytes: Uint8Array;
  declaredMimeType: string;
  fileName?: string;
}

export async function uploadSponsorEntityInvoice(
  db: KorumPrismaClient,
  storage: StorageProvider,
  actor: SessionActor,
  input: UploadEntityInvoiceInput,
  options: { hmacSecret: string },
  now: Date = new Date()
): Promise<{ messageIds: number[] }> {
  const userId = await authorize(db, actor, input.organizationId, input.sponsorId, 'sponsor.entity_invoice_upload');
  const sponsor = await db.sponsor.findFirst({
    where: { id: input.sponsorId, organizationId: input.organizationId, ...INVOICEABLE },
    select: { id: true, email: true, paidAt: true, entityInvoiceFileId: true, contribution: { select: { paycometOrder: true, locale: true } } }
  });
  if (!sponsor?.paidAt || !sponsor.contribution?.paycometOrder) throw new EntityInvoiceError('NOT_INVOICEABLE');
  if (!(await reserveAttempt(db, `${SPONSOR_INVOICE_ORG_RULE.prefix}${input.organizationId}`, SPONSOR_INVOICE_ORG_RULE, now))) throw new EntityInvoiceError('RATE_LIMITED');
  if (!(await reserveAttempt(db, `${SPONSOR_INVOICE_SPONSOR_RULE.prefix}${sponsor.id}`, SPONSOR_INVOICE_SPONSOR_RULE, now))) throw new EntityInvoiceError('RATE_LIMITED');
  // `uploadFile` comprueba que es de verdad un PDF, su tamaño y su extensión.
  const asset = await uploadFile(db, storage, {
    purpose: 'SPONSOR_ENTITY_INVOICE',
    bytes: input.bytes,
    declaredMimeType: input.declaredMimeType,
    fileName: input.fileName,
    organizationId: input.organizationId,
    uploadedById: userId,
    retainUntil: fiscalRetainUntil(sponsor.paidAt)
  });
  const order = sponsor.contribution.paycometOrder;
  return inTransaction(db, async (tx) => {
    const { count } = await tx.sponsor.updateMany({ where: { id: sponsor.id, ...INVOICEABLE }, data: { entityInvoiceFileId: asset.id, entityInvoiceAt: now } });
    if (count !== 1) throw new EntityInvoiceError('NOT_INVOICEABLE');
    const replaced = sponsor.entityInvoiceFileId !== null;
    // Una por fichero: si la entidad sube otra (corrige su factura), el comercio recibe también la nueva.
    const message = await tx.outboxMessage.create({
      data: {
        idempotencyKey: `sponsor.entityInvoice:${sponsor.id}:${asset.id}`,
        templateKey: 'sponsor.entityInvoice',
        locale: sponsor.contribution!.locale,
        toAddress: sponsor.email,
        organizationId: input.organizationId,
        // El enlace del pedido es secreto: con fecha propia, porque la bandeja lo daría por caducado a la hora.
        payloadJson: { sponsorId: sponsor.id, replaced, order, sig: signCheckoutResult(options.hmacSecret, order), expiresAt: new Date(now.getTime() + 30 * 86_400_000).toISOString() }
      },
      select: { id: true }
    });
    await recordAudit(tx, actor, { action: 'sponsor.entity_invoice_uploaded', organizationId: input.organizationId, targetType: 'Sponsor', targetId: String(sponsor.id), metadata: { fileId: asset.id, replaced, sizeBytes: input.bytes.length, by: userId } }, { required: true });
    return { messageIds: [message.id] };
  });
}

/** URL firmada de 5 minutos para que quien firma abra la factura subida de un comercio de su entidad. */
export async function openSponsorEntityInvoice(db: KorumPrismaClient, storage: StorageProvider, actor: SessionActor, organizationId: string, sponsorId: number): Promise<string> {
  await authorize(db, actor, organizationId, sponsorId, 'sponsor.entity_invoice_open');
  const sponsor = await db.sponsor.findFirst({ where: { id: sponsorId, organizationId }, select: { entityInvoiceFileId: true } });
  if (!sponsor?.entityInvoiceFileId) throw new EntityInvoiceError('NOT_INVOICEABLE');
  return getFileUrl(db, storage, actor, sponsor.entityInvoiceFileId, { expiresInSeconds: 300 });
}

/**
 * La factura de la entidad para el comercio, con el enlace firmado de su pedido (la ruta ya comprobó la firma). Sin sesión: solo el fichero de ese pedido, con una
 * URL de 5 minutos. `null` si no hay factura o el fichero ya no está.
 */
export async function entityInvoiceUrlForOrder(db: KorumPrismaClient, storage: StorageProvider, order: string): Promise<string | null> {
  const contribution = await db.contribution.findUnique({
    where: { paycometOrder: order },
    select: { type: true, sponsor: { select: { entityInvoiceFile: { select: { bucket: true, objectKey: true, deletedAt: true, purpose: true } } } } }
  });
  const file = contribution?.type === 'SPONSORSHIP' ? contribution.sponsor?.entityInvoiceFile : null;
  if (!file || file.deletedAt !== null || file.purpose !== 'SPONSOR_ENTITY_INVOICE') return null;
  return storage.createSignedUrl(file.bucket, file.objectKey, 300);
}
