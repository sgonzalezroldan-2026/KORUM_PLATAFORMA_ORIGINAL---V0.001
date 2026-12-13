import { NextResponse } from 'next/server';
import { z } from 'zod';
import { isMemoryStorage } from '@/services/storage/memory-storage';
import { getStorageProvider } from '@/services/storage/provider-factory';

/**
 * Destino de la subida directa cuando no hay almacén real (Sprint 5.11b, P18.4): en desarrollo, en las pruebas y en la demostración con cobros simulados, el
 * almacén vive en memoria y su URL firmada de subida apunta aquí. Con Supabase el navegador sube a Supabase y esta ruta responde 404 a todo. Solo admite el
 * `PUT` de un permiso vigente (`token`), una vez, y no más que el mayor tope de la subida directa.
 */

const MAX_STAGED_BYTES = 10 * 1024 * 1024;
const tokenSchema = z.string().regex(/^[a-f0-9]{32}$/);

const reply = (status: number) => new NextResponse(null, { status, headers: { 'Cache-Control': 'no-store' } });

export async function PUT(request: Request) {
  let storage;
  try {
    storage = getStorageProvider();
  } catch {
    return reply(404);
  }
  if (!isMemoryStorage(storage)) return reply(404);
  const token = tokenSchema.safeParse(new URL(request.url).searchParams.get('token')).data;
  if (!token) return reply(404);
  const length = Number(request.headers.get('content-length'));
  if (!Number.isFinite(length) || length <= 0) return reply(411);
  if (length > MAX_STAGED_BYTES) return reply(413);
  const body = new Uint8Array(await request.arrayBuffer());
  if (body.length > MAX_STAGED_BYTES) return reply(413);
  const accepted = await storage.acceptSignedUpload(token, body, request.headers.get('content-type') ?? 'application/octet-stream');
  return reply(accepted ? 200 : 404);
}
