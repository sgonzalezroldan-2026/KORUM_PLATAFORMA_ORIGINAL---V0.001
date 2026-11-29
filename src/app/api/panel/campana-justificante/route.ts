import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getSessionActor } from '@/lib/auth/session';
import { getPrisma } from '@/lib/prisma';
import { findOrganizationIdBySlug } from '@/repositories/organization.repository';
import { recordAudit, ResourceNotFoundError, TenantAccessError, type SessionActor } from '@/repositories/tenant-guard';
import { authorizeEntityImageUpload, EntityBrandingError } from '@/services/panel/entity-branding.service';
import { ExemptEvidenceError, MAX_EVIDENCE_BYTES, uploadExemptEvidence } from '@/services/panel/exempt-evidence.service';
import { FileRejectedError } from '@/services/storage/file-asset.service';
import { getStorageProvider } from '@/services/storage/provider-factory';

/**
 * Subir el justificante opcional del destino de una campaña al 0 % (Sprint 5.18a3, decisión 140): presupuesto, reserva o carta de la ONG, en PDF o foto.
 * Ruta y no Server Action por el tope de 1 MB de las acciones, como la factura del proveedor: se comprueba que la petición viene de la propia web (`Origin`),
 * se corta por tamaño y se comprueba el cargo con el segundo factor y el tope de subidas **antes de leer el cuerpo**. La entidad sale de su `orgSlug` y quien
 * sube, de la sesión; una campaña de otra entidad responde como una que no existe. Quitarlo es una Server Action (`removeExemptEvidenceAction`).
 */

const fields = z.object({ orgSlug: z.string().min(1).max(80), initiativeId: z.coerce.number().int().positive().max(2_147_483_647) });

const json = (body: Record<string, unknown>, status: number) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

async function deny(actor: SessionActor, reason: string) {
  if (actor.kind === 'user') await recordAudit(getPrisma(), actor, { action: 'api.panel_exempt_evidence_denied', organizationId: null, targetType: 'Route', targetId: 'api/panel/campana-justificante', metadata: { reason } });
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
  const query = new URL(request.url).searchParams;
  const parsed = fields.safeParse({ orgSlug: query.get('orgSlug'), initiativeId: query.get('initiativeId') });
  if (!parsed.success) return json({ ok: false, error: 'INVALID_INPUT' }, 400);
  const length = Number(request.headers.get('content-length'));
  if (!Number.isFinite(length) || length <= 0) return json({ ok: false, error: 'LENGTH_REQUIRED' }, 411);
  if (length > MAX_EVIDENCE_BYTES + 64 * 1024) return json({ ok: false, error: 'TOO_LARGE' }, 413);
  if (actor.kind !== 'user' || actor.secondFactor !== true) return deny(actor, 'SECOND_FACTOR');

  const db = getPrisma();
  const organizationId = await findOrganizationIdBySlug(db, parsed.data.orgSlug);
  if (!organizationId) return deny(actor, 'UNKNOWN_ORGANIZATION');
  try {
    // El cargo y el tope de subidas de la entidad, antes de leer el cuerpo: alguien sin cargo en ella no llega a subir nada.
    await authorizeEntityImageUpload(db, actor, organizationId, new Date(), 'exempt_review.evidence_upload');
    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return json({ ok: false, error: 'INVALID_INPUT' }, 400);
    }
    const file = form.get('file');
    if (!(file instanceof File) || file.size === 0) return json({ ok: false, error: 'INVALID_INPUT' }, 400);
    if (file.size > MAX_EVIDENCE_BYTES) return json({ ok: false, error: 'TOO_LARGE' }, 413);
    const result = await uploadExemptEvidence(db, getStorageProvider(), actor, {
      organizationId,
      initiativeId: parsed.data.initiativeId,
      bytes: new Uint8Array(await file.arrayBuffer()),
      declaredMimeType: file.type,
      fileName: file.name
    });
    return json({ ok: true, fileId: result.fileId }, 200);
  } catch (error) {
    if (error instanceof TenantAccessError) return json({ ok: false, error: 'FORBIDDEN' }, 403);
    if (error instanceof ResourceNotFoundError) return json({ ok: false, error: 'NOT_FOUND' }, 404);
    if (error instanceof EntityBrandingError) return json({ ok: false, error: error.reason }, error.reason === 'RATE_LIMITED' ? 429 : 422);
    if (error instanceof ExemptEvidenceError) return json({ ok: false, error: error.reason }, 422);
    if (error instanceof FileRejectedError) return json({ ok: false, error: `FILE_${error.reason}` }, 422);
    throw error;
  }
}
