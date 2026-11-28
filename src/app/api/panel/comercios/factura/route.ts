import { after, NextResponse } from 'next/server';
import { z } from 'zod';
import { getEnv } from '@/config/env';
import { getSessionActor } from '@/lib/auth/session';
import { reportError } from '@/lib/error-reporting';
import { isSameOrigin } from '@/lib/http/same-origin';
import { getPrisma } from '@/lib/prisma';
import { findOrganizationIdBySlug } from '@/repositories/organization.repository';
import { recordAudit, ResourceNotFoundError, TenantAccessError, type SessionActor } from '@/repositories/tenant-guard';
import { buildOutboxDeps } from '@/services/email/outbox-deps';
import { dispatchOutbox } from '@/services/email/outbox-processor';
import { EntityInvoiceError, MAX_ENTITY_INVOICE_BYTES, openSponsorEntityInvoice, uploadSponsorEntityInvoice } from '@/services/sponsors/sponsor-entity-invoice.service';
import { FileRejectedError } from '@/services/storage/file-asset.service';
import { getStorageProvider } from '@/services/storage/provider-factory';

/**
 * Factura de la entidad a un comercio en modo publicidad (Sprint 5.16c, decisión 120). `POST` la sube en PDF (ruta y no Server Action por el tope de 1 MB de las
 * acciones, como el logotipo): antes de leer el cuerpo, que la petición venga de la propia web, su tamaño y la sesión con el segundo factor. `GET` la abre para quien
 * firma, con una URL de 5 minutos. La entidad sale de su `orgSlug` y el comercio debe ser suyo (lo comprueba el servicio, que lo deja en la auditoría).
 */

const fields = z.object({ orgSlug: z.string().min(1).max(80), sponsorId: z.coerce.number().int().positive().max(2_147_483_647) });

const json = (body: Record<string, unknown>, status: number) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

async function deny(actor: SessionActor, reason: string) {
  if (actor.kind === 'user') await recordAudit(getPrisma(), actor, { action: 'api.panel_sponsor_invoice_denied', organizationId: null, targetType: 'Route', targetId: 'api/panel/comercios/factura', metadata: { reason } });
  return json({ ok: false, error: 'FORBIDDEN' }, 403);
}

function failure(error: unknown) {
  if (error instanceof TenantAccessError) return json({ ok: false, error: 'FORBIDDEN' }, 403);
  if (error instanceof ResourceNotFoundError) return json({ ok: false, error: 'NOT_FOUND' }, 404);
  if (error instanceof EntityInvoiceError) return json({ ok: false, error: error.reason }, error.reason === 'RATE_LIMITED' ? 429 : 422);
  if (error instanceof FileRejectedError) return json({ ok: false, error: `FILE_${error.reason}` }, 422);
  throw error;
}

export async function POST(request: Request) {
  const actor = await getSessionActor();
  if (!isSameOrigin(request)) return deny(actor, 'ORIGIN');
  const length = Number(request.headers.get('content-length'));
  if (!Number.isFinite(length) || length <= 0) return json({ ok: false, error: 'LENGTH_REQUIRED' }, 411);
  if (length > MAX_ENTITY_INVOICE_BYTES + 64 * 1024) return json({ ok: false, error: 'TOO_LARGE' }, 413);
  if (actor.kind !== 'user' || actor.secondFactor !== true) return deny(actor, 'SECOND_FACTOR');

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return json({ ok: false, error: 'INVALID_INPUT' }, 400);
  }
  const parsed = fields.safeParse({ orgSlug: form.get('orgSlug'), sponsorId: form.get('sponsorId') });
  const file = form.get('file');
  if (!parsed.success || !(file instanceof File) || file.size === 0) return json({ ok: false, error: 'INVALID_INPUT' }, 400);
  if (file.size > MAX_ENTITY_INVOICE_BYTES) return json({ ok: false, error: 'TOO_LARGE' }, 413);

  const db = getPrisma();
  const organizationId = await findOrganizationIdBySlug(db, parsed.data.orgSlug);
  if (!organizationId) return deny(actor, 'UNKNOWN_ORGANIZATION');
  try {
    const { messageIds } = await uploadSponsorEntityInvoice(
      db,
      getStorageProvider(),
      actor,
      { organizationId, sponsorId: parsed.data.sponsorId, bytes: new Uint8Array(await file.arrayBuffer()), declaredMimeType: file.type, fileName: file.name },
      { hmacSecret: getEnv().DATA_HMAC_SECRET }
    );
    // El email con el enlace sale al momento, no con la tarea de la bandeja.
    after(() =>
      dispatchOutbox(db, buildOutboxDeps(db), { ids: messageIds, limit: messageIds.length })
        .then(() => undefined)
        .catch((error: unknown) => reportError(error, { stage: 'outbox-after-entity-invoice' }))
    );
    return json({ ok: true }, 200);
  } catch (error) {
    return failure(error);
  }
}

export async function GET(request: Request) {
  const actor = await getSessionActor();
  if (actor.kind !== 'user' || actor.secondFactor !== true) return deny(actor, 'SECOND_FACTOR');
  const url = new URL(request.url);
  const parsed = fields.safeParse({ orgSlug: url.searchParams.get('orgSlug'), sponsorId: url.searchParams.get('sponsorId') });
  if (!parsed.success) return json({ ok: false, error: 'INVALID_INPUT' }, 400);
  const db = getPrisma();
  const organizationId = await findOrganizationIdBySlug(db, parsed.data.orgSlug);
  if (!organizationId) return deny(actor, 'UNKNOWN_ORGANIZATION');
  try {
    const signed = await openSponsorEntityInvoice(db, getStorageProvider(), actor, organizationId, parsed.data.sponsorId);
    return NextResponse.redirect(signed, { status: 303, headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
  } catch (error) {
    return failure(error);
  }
}
