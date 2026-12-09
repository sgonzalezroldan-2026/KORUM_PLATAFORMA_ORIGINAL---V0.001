import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getSessionActor } from '@/lib/auth/session';
import { getPrisma } from '@/lib/prisma';
import { findOrganizationIdBySlug } from '@/repositories/organization.repository';
import { recordAudit, ResourceNotFoundError, TenantAccessError, type SessionActor } from '@/repositories/tenant-guard';
import { FileRejectedError } from '@/services/storage/file-asset.service';
import { getStorageProvider } from '@/services/storage/provider-factory';
import { authorizeSupportAttachmentUpload, MAX_SUPPORT_ATTACHMENT_BYTES, SupportAttachmentError, uploadSupportAttachment } from '@/services/support/support-attachments.service';

/**
 * Subir un adjunto del buzón prioritario (Sprint 5.20c3d, decisión 226): un PDF o una imagen que acredite un pago disputado o justifique pedir la revisión de un
 * contracargo. Ruta y no Server Action por el tope de 1 MB de las acciones, como el justificante de una campaña al 0 %: se comprueba que la petición viene de
 * la propia web (`Origin`), se corta por tamaño y se comprueba el cargo con el segundo factor y el tope de subidas **antes de leer el cuerpo**. La entidad sale
 * de su `orgSlug` y quien sube, de la sesión. No mira si la entidad está suspendida: escribir a KORUM es lo que tiene que poder hacer entonces.
 */

const fields = z.object({ orgSlug: z.string().min(1).max(80) });

const json = (body: Record<string, unknown>, status: number) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

async function deny(actor: SessionActor, reason: string) {
  if (actor.kind === 'user') await recordAudit(getPrisma(), actor, { action: 'api.panel_support_attachment_denied', organizationId: null, targetType: 'Route', targetId: 'api/panel/soporte-adjunto', metadata: { reason } });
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
  const parsed = fields.safeParse({ orgSlug: new URL(request.url).searchParams.get('orgSlug') });
  if (!parsed.success) return json({ ok: false, error: 'INVALID_INPUT' }, 400);
  const length = Number(request.headers.get('content-length'));
  if (!Number.isFinite(length) || length <= 0) return json({ ok: false, error: 'LENGTH_REQUIRED' }, 411);
  if (length > MAX_SUPPORT_ATTACHMENT_BYTES + 64 * 1024) return json({ ok: false, error: 'TOO_LARGE' }, 413);
  if (actor.kind !== 'user' || actor.secondFactor !== true) return deny(actor, 'SECOND_FACTOR');

  const db = getPrisma();
  const organizationId = await findOrganizationIdBySlug(db, parsed.data.orgSlug);
  if (!organizationId) return deny(actor, 'UNKNOWN_ORGANIZATION');
  try {
    // El cargo y el tope de subidas de la entidad, antes de leer el cuerpo: alguien sin cargo en ella no llega a subir nada.
    await authorizeSupportAttachmentUpload(db, actor, organizationId, new Date());
    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return json({ ok: false, error: 'INVALID_INPUT' }, 400);
    }
    const file = form.get('file');
    if (!(file instanceof File) || file.size === 0) return json({ ok: false, error: 'INVALID_INPUT' }, 400);
    if (file.size > MAX_SUPPORT_ATTACHMENT_BYTES) return json({ ok: false, error: 'TOO_LARGE' }, 413);
    const result = await uploadSupportAttachment(db, getStorageProvider(), actor, { organizationId, bytes: new Uint8Array(await file.arrayBuffer()), declaredMimeType: file.type, fileName: file.name });
    return json({ ok: true, ...result }, 200);
  } catch (error) {
    if (error instanceof TenantAccessError) return json({ ok: false, error: 'FORBIDDEN' }, 403);
    if (error instanceof ResourceNotFoundError) return json({ ok: false, error: 'NOT_FOUND' }, 404);
    if (error instanceof SupportAttachmentError) return json({ ok: false, error: error.reason }, error.reason === 'RATE_LIMITED' ? 429 : 422);
    if (error instanceof FileRejectedError) return json({ ok: false, error: `FILE_${error.reason}` }, 422);
    throw error;
  }
}
