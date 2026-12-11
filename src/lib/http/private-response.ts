import { NextResponse } from 'next/server';

/**
 * Las respuestas privadas de las descargas del panel y de la consola: un JSON que nada guarda en caché y un PDF descargable que solo guarda el navegador de
 * quien lo pide, sin adivinar su tipo ni enviar de dónde viene.
 */

export const noStoreJson = (body: Record<string, unknown>, status: number) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

/** `fileName` va tal cual en `Content-Disposition`: cada ruta lo calcula y lo limpia si hace falta. `extraHeaders`, p. ej. `X-Robots-Tag` en las facturas. */
export function privatePdfResponse(bytes: Uint8Array, fileName: string, extraHeaders: Record<string, string> = {}): NextResponse {
  return new NextResponse(Buffer.from(bytes), {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${fileName}"`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
      'Referrer-Policy': 'no-referrer'
    }
  });
}
