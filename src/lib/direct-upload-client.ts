import type { DirectUploadPurpose } from '@/services/storage/direct-upload-rules';

/**
 * Lado del navegador de la subida directa (Sprint 5.11b, P18.4): pide el permiso a `/api/panel/subida`, sube el fichero con la URL firmada que recibe y
 * devuelve el identificador del permiso, que el formulario envía después a su ruta de siempre en lugar del fichero. Cualquier fallo vuelve como un código
 * para que el formulario lo enseñe con sus textos.
 */

export type DirectUploadResult = { ok: true; uploadId: string } | { ok: false; error: string };

interface GrantResponse {
  ok?: boolean;
  error?: string;
  uploadId?: string;
  url?: string;
  headers?: Record<string, string>;
}

export async function uploadDirect(input: { orgSlug: string; purpose: DirectUploadPurpose; initiativeId: number; file: File }): Promise<DirectUploadResult> {
  const response = await fetch('/api/panel/subida', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orgSlug: input.orgSlug, purpose: input.purpose, initiativeId: input.initiativeId, sizeBytes: input.file.size, mimeType: input.file.type, fileName: input.file.name })
  });
  const grant = (await response.json().catch(() => ({}))) as GrantResponse;
  if (!grant.ok || !grant.uploadId || !grant.url) return { ok: false, error: grant.error ?? 'UPLOAD_FAILED' };
  try {
    const put = await fetch(grant.url, { method: 'PUT', headers: grant.headers ?? {}, body: input.file });
    if (!put.ok) return { ok: false, error: 'UPLOAD_FAILED' };
  } catch {
    return { ok: false, error: 'UPLOAD_FAILED' };
  }
  return { ok: true, uploadId: grant.uploadId };
}
