import { afterEach, describe, expect, it, vi } from 'vitest';
import { DIRECT_UPLOAD_RULES, directUploadRejection, fileExtension, stagingObjectKey } from '@/services/storage/direct-upload-rules';
import { MemoryStorage } from '@/services/storage/memory-storage';
import { PRIVATE_BUCKET } from '@/services/storage/storage-provider';
import { SupabaseStorage } from '@/services/storage/supabase-storage';

/** Subida directa al almacén (Sprint 5.11b, P18.4, QA-SEC17): reglas, almacén en memoria y adaptador de Supabase. El recorrido entero, en integración. */

const MB = 1024 * 1024;

describe('reglas de la subida directa', () => {
  it('las fotos admiten el original hasta 8 MB y el justificante hasta 10 MB', () => {
    expect(DIRECT_UPLOAD_RULES.INITIATIVE_BEFORE.maxBytes).toBe(8 * MB);
    expect(DIRECT_UPLOAD_RULES.INITIATIVE_AFTER.maxBytes).toBe(8 * MB);
    expect(DIRECT_UPLOAD_RULES.PROVIDER_INVOICE.maxBytes).toBe(10 * MB);
    expect(directUploadRejection('INITIATIVE_BEFORE', { sizeBytes: 8 * MB, mimeType: 'image/jpeg', fileName: 'obra.JPG' })).toBeNull();
    expect(directUploadRejection('INITIATIVE_BEFORE', { sizeBytes: 8 * MB + 1, mimeType: 'image/jpeg' })).toBe('TOO_LARGE');
    expect(directUploadRejection('PROVIDER_INVOICE', { sizeBytes: 10 * MB, mimeType: 'application/pdf', fileName: 'factura.pdf' })).toBeNull();
    expect(directUploadRejection('PROVIDER_INVOICE', { sizeBytes: 10 * MB + 1, mimeType: 'application/pdf' })).toBe('TOO_LARGE');
  });

  it('rechaza antes de dar permiso lo vacío, otro tipo o una extensión que no corresponde', () => {
    expect(directUploadRejection('INITIATIVE_AFTER', { sizeBytes: 0, mimeType: 'image/png' })).toBe('EMPTY');
    expect(directUploadRejection('INITIATIVE_AFTER', { sizeBytes: 1.5, mimeType: 'image/png' })).toBe('EMPTY');
    expect(directUploadRejection('INITIATIVE_AFTER', { sizeBytes: 10, mimeType: 'application/pdf' })).toBe('TYPE_NOT_ALLOWED');
    expect(directUploadRejection('PROVIDER_INVOICE', { sizeBytes: 10, mimeType: 'text/html' })).toBe('TYPE_NOT_ALLOWED');
    expect(directUploadRejection('PROVIDER_INVOICE', { sizeBytes: 10, mimeType: 'application/pdf', fileName: 'factura.exe' })).toBe('EXTENSION_MISMATCH');
    expect(directUploadRejection('PROVIDER_INVOICE', { sizeBytes: 10, mimeType: 'application/pdf; charset=binary', fileName: 'factura' })).toBeNull();
  });

  it('solo guarda la extensión del nombre, y la clave la fabrica el servidor', () => {
    expect(fileExtension('Factura de Ana García.PDF')).toBe('pdf');
    expect(fileExtension('sin-extension')).toBeNull();
    expect(fileExtension('raro.p d f')).toBeNull();
    expect(stagingObjectKey('org-1', 'PROVIDER_INVOICE', 'u-1')).toBe('staging/org-1/provider_invoice/u-1');
  });
});

describe('almacén en memoria: subida con permiso y lectura con tope', () => {
  it('acepta una vez la subida de un permiso vigente y la lee sin pasar del tope', async () => {
    let now = new Date('2026-12-13T10:00:00Z');
    const storage = new MemoryStorage(() => now);
    const grant = await storage.createSignedUploadUrl(PRIVATE_BUCKET, 'staging/o/a', 'image/png');
    expect(grant.headers).toEqual({ 'Content-Type': 'image/png' });
    const token = new URL(grant.url, 'http://localhost').searchParams.get('token') ?? '';
    expect(await storage.acceptSignedUpload(token, new Uint8Array([1, 2, 3]), 'image/png')).toBe(true);
    expect(await storage.acceptSignedUpload(token, new Uint8Array([4]), 'image/png')).toBe(false);
    expect(await storage.read(PRIVATE_BUCKET, 'staging/o/a', 3)).toEqual(new Uint8Array([1, 2, 3]));
    await expect(storage.read(PRIVATE_BUCKET, 'staging/o/a', 2)).rejects.toMatchObject({ code: 'TOO_LARGE' });
    expect(await storage.read(PRIVATE_BUCKET, 'staging/o/nada', 10)).toBeNull();

    const late = await storage.createSignedUploadUrl(PRIVATE_BUCKET, 'staging/o/b', 'image/png');
    now = new Date(now.getTime() + 3 * 60 * 60 * 1000);
    expect(await storage.acceptSignedUpload(new URL(late.url, 'http://localhost').searchParams.get('token') ?? '', new Uint8Array([1]), 'image/png')).toBe(false);
  });
});

describe('adaptador de Supabase Storage: subida directa', () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const respondWith = (response: () => Response) =>
    vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return response();
    }) as unknown as typeof fetch;

  afterEach(() => {
    calls.length = 0;
  });

  it('pide la URL firmada de subida y devuelve la dirección completa y las cabeceras del PUT', async () => {
    const storage = new SupabaseStorage('https://abc.supabase.co/', 'service-key', respondWith(() => Response.json({ url: '/object/upload/sign/korum-private/staging/o/a?token=xyz' })));
    const grant = await storage.createSignedUploadUrl(PRIVATE_BUCKET, 'staging/o/a', 'application/pdf');
    expect(calls[0]?.url).toBe('https://abc.supabase.co/storage/v1/object/upload/sign/korum-private/staging/o/a');
    expect(calls[0]?.init.method).toBe('POST');
    expect(calls[0]?.init.headers).toMatchObject({ Authorization: 'Bearer service-key', 'x-upsert': 'false' });
    expect(grant.url).toBe('https://abc.supabase.co/storage/v1/object/upload/sign/korum-private/staging/o/a?token=xyz');
    expect(grant.headers).toEqual({ 'Content-Type': 'application/pdf', 'x-upsert': 'false', 'Cache-Control': 'private, no-store' });
  });

  it('una respuesta de firma inesperada falla', async () => {
    await expect(new SupabaseStorage('https://abc.supabase.co', 'k', respondWith(() => Response.json({ url: 'https://otro.example/x?token=1' }))).createSignedUploadUrl('b', 'k', 'image/png')).rejects.toMatchObject({ code: 'UNEXPECTED_RESPONSE' });
    await expect(new SupabaseStorage('https://abc.supabase.co', 'k', respondWith(() => Response.json({ url: '/object/upload/sign/b/k' }))).createSignedUploadUrl('b', 'k', 'image/png')).rejects.toMatchObject({ code: 'UNEXPECTED_RESPONSE' });
  });

  it('lee un objeto con la clave del servicio; 404 es que no está y lo que pasa del tope se corta', async () => {
    const bytes = new Uint8Array([7, 8, 9]);
    const ok = new SupabaseStorage('https://abc.supabase.co', 'k', respondWith(() => new Response(bytes, { status: 200 })));
    expect(await ok.read(PRIVATE_BUCKET, 'staging/o/a', 3)).toEqual(bytes);
    expect(calls[0]?.url).toBe('https://abc.supabase.co/storage/v1/object/korum-private/staging/o/a');
    expect(calls[0]?.init.method).toBe('GET');
    await expect(ok.read(PRIVATE_BUCKET, 'staging/o/a', 2)).rejects.toMatchObject({ code: 'TOO_LARGE' });
    const declaredTooBig = new SupabaseStorage('https://abc.supabase.co', 'k', respondWith(() => new Response(bytes, { status: 200, headers: { 'Content-Length': String(20 * MB) } })));
    await expect(declaredTooBig.read(PRIVATE_BUCKET, 'staging/o/a', MB)).rejects.toMatchObject({ code: 'TOO_LARGE' });
    expect(await new SupabaseStorage('https://abc.supabase.co', 'k', respondWith(() => new Response('{}', { status: 404 }))).read('b', 'k', 10)).toBeNull();
    // Supabase responde 400 con «not_found» en el cuerpo a un objeto que no existe en algunas versiones: también es que no está.
    expect(await new SupabaseStorage('https://abc.supabase.co', 'k', respondWith(() => Response.json({ statusCode: '404', error: 'not_found' }, { status: 400 }))).read('b', 'k', 10)).toBeNull();
    await expect(new SupabaseStorage('https://abc.supabase.co', 'k', respondWith(() => new Response('{}', { status: 500 }))).read('b', 'k', 10)).rejects.toMatchObject({ code: '500' });
  });

  it('borrar un objeto que ya no existe no es un fallo (404, o 400 con «404» en el cuerpo): la purga de los permisos sin usar puede borrar su fila', async () => {
    const make = (response: () => Response) => new SupabaseStorage('https://abc.supabase.co', 'k', respondWith(response));
    await expect(make(() => new Response(null, { status: 200 })).remove(PRIVATE_BUCKET, 'staging/o/a')).resolves.toBeUndefined();
    expect(calls[0]?.init.method).toBe('DELETE');
    await expect(make(() => new Response('{}', { status: 404 })).remove('b', 'k')).resolves.toBeUndefined();
    await expect(make(() => Response.json({ statusCode: '404', error: 'not_found' }, { status: 400 })).remove('b', 'k')).resolves.toBeUndefined();
    await expect(make(() => Response.json({ statusCode: '403', error: 'denied' }, { status: 400 })).remove('b', 'k')).rejects.toMatchObject({ code: '400' });
    await expect(make(() => new Response('{}', { status: 500 })).remove('b', 'k')).rejects.toMatchObject({ code: '500' });
  });
});
