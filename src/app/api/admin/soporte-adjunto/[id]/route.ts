import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getSessionActor } from '@/lib/auth/session';
import { requestIsFromOwnSite } from '@/lib/dossier/own-site';
import { getPrisma } from '@/lib/prisma';
import { recordAudit, ResourceNotFoundError, TenantAccessError, type SessionActor } from '@/repositories/tenant-guard';
import { getStorageProvider } from '@/services/storage/provider-factory';
import { openSupportAttachment } from '@/services/support/support-attachments.service';

/**
 * Abrir un adjunto del buzón prioritario desde la consola (Sprint 5.20c3d, decisión 226): solo el Super-Admin con el segundo factor de la sesión, con registro
 * de cada apertura. Redirige a una URL firmada del cubo privado que vive 5 minutos. Un enlace puesto en otra web no lo abre con las cookies de la persona; ni
 * la respuesta ni la redirección se guardan en caché, y la dirección firmada no viaja en el `Referer`.
 */

const params = z.string().regex(/^[a-z0-9]{20,40}$/);

const json = (body: Record<string, unknown>, status: number) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

/** Un acceso denegado queda en la auditoría (Regla 01 §4), con el adjunto pedido si la dirección lo trae bien escrito. */
async function deny(actor: SessionActor, reason: string, fileId: string | null) {
  if (actor.kind === 'user') await recordAudit(getPrisma(), actor, { action: 'api.admin_support_attachment_denied', organizationId: null, targetType: 'FileAsset', targetId: fileId ?? 'api/admin/soporte-adjunto', metadata: { reason } });
  return json({ ok: false, error: 'FORBIDDEN' }, 403);
}

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const actor = await getSessionActor();
  const fileId = params.safeParse((await context.params).id);
  const target = fileId.success ? fileId.data : null;
  if (!requestIsFromOwnSite(request.headers.get('sec-fetch-site'))) return deny(actor, 'ORIGIN', target);
  if (actor.kind !== 'user' || !actor.isSuperadmin || actor.secondFactor !== true) return deny(actor, actor.kind === 'user' && actor.isSuperadmin ? 'SECOND_FACTOR' : 'NOT_SUPERADMIN', target);
  if (!fileId.success) return json({ ok: false, error: 'INVALID_INPUT' }, 400);
  try {
    const url = await openSupportAttachment(getPrisma(), getStorageProvider(), actor, fileId.data);
    return new NextResponse(null, { status: 303, headers: { Location: url, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
  } catch (error) {
    // La guardia de la consola ya deja en la auditoría el acceso denegado.
    if (error instanceof TenantAccessError) return json({ ok: false, error: 'FORBIDDEN' }, 403);
    if (error instanceof ResourceNotFoundError) return json({ ok: false, error: 'NOT_FOUND' }, 404);
    throw error;
  }
}
