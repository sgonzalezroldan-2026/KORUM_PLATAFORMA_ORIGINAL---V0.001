import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getSessionActor } from '@/lib/auth/session';
import { getPrisma } from '@/lib/prisma';
import { findOrganizationIdBySlug } from '@/repositories/organization.repository';
import { recordAudit, ResourceNotFoundError, TenantAccessError, type SessionActor } from '@/repositories/tenant-guard';
import { DIRECT_UPLOAD_PURPOSES } from '@/services/storage/direct-upload-rules';
import { DirectUploadError, startDirectUpload } from '@/services/storage/direct-upload.service';
import { FileRejectedError } from '@/services/storage/file-asset.service';
import { getStorageProvider } from '@/services/storage/provider-factory';

/**
 * Permiso para subir un fichero grande directamente al almacén (Sprint 5.11b, P18.4): las fotos Antes / Después de un logro y el justificante de una
 * liquidación. Responde la URL firmada y las cabeceras del `PUT`; el fichero no pasa por aquí. Quien llama sale de la sesión (firmante con el segundo factor) y
 * la entidad, de su `orgSlug`. Se comprueba que la petición viene de la propia web y el cuerpo, que es solo la descripción del fichero, es pequeño.
 */

const fields = z.object({
  orgSlug: z.string().min(1).max(80),
  purpose: z.enum(DIRECT_UPLOAD_PURPOSES),
  initiativeId: z.number().int().positive().max(2_147_483_647),
  sizeBytes: z.number().int().positive().max(1024 * 1024 * 1024),
  mimeType: z.string().min(1).max(100),
  fileName: z.string().max(255).optional()
});

const json = (body: Record<string, unknown>, status: number) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

/** Una persona con sesión que recibe un 403 deja rastro (Regla 01 §4); sin sesión no se escribe nada. */
async function deny(actor: SessionActor, reason: string) {
  if (actor.kind === 'user') await recordAudit(getPrisma(), actor, { action: 'api.panel_direct_upload_denied', organizationId: null, targetType: 'Route', targetId: 'api/panel/subida', metadata: { reason } });
  return json({ ok: false, error: 'FORBIDDEN' }, 403);
}

function sameOrigin(request: Request): boolean {
  const origin = request.headers.get('origin');
  if (!origin) return false;
  try {
    return new URL(origin).host === (request.headers.get('x-forwarded-host') ?? request.headers.get('host'));
  } catch {
    return false;
  }
}

export async function POST(request: Request) {
  const actor = await getSessionActor();
  if (!sameOrigin(request)) return deny(actor, 'ORIGIN');
  const length = Number(request.headers.get('content-length'));
  if (!Number.isFinite(length) || length <= 0) return json({ ok: false, error: 'LENGTH_REQUIRED' }, 411);
  if (length > 4 * 1024) return json({ ok: false, error: 'TOO_LARGE' }, 413);
  if (actor.kind !== 'user' || actor.secondFactor !== true) return deny(actor, 'SECOND_FACTOR');

  const parsed = fields.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return json({ ok: false, error: 'INVALID_INPUT' }, 400);
  const db = getPrisma();
  const organizationId = await findOrganizationIdBySlug(db, parsed.data.orgSlug);
  if (!organizationId) return deny(actor, 'UNKNOWN_ORGANIZATION');
  try {
    const grant = await startDirectUpload(db, getStorageProvider(), actor, { organizationId, ...parsed.data });
    return json({ ok: true, ...grant }, 200);
  } catch (error) {
    if (error instanceof TenantAccessError) return json({ ok: false, error: 'FORBIDDEN' }, 403);
    if (error instanceof ResourceNotFoundError) return json({ ok: false, error: 'NOT_FOUND' }, 404);
    if (error instanceof DirectUploadError) return json({ ok: false, error: error.reason }, error.reason === 'RATE_LIMITED' ? 429 : 422);
    if (error instanceof FileRejectedError) return json({ ok: false, error: `FILE_${error.reason}` }, 422);
    throw error;
  }
}
