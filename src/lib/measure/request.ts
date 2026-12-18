import { NextResponse } from 'next/server';
import { MAX_EVENT_BODY_BYTES } from '@/core/measure/funnel-rules';

/**
 * Piezas comunes de los avisos de medición (`/api/medicion` y `/api/medicion/hito`, Sprint 5.26 y 5.27b): una respuesta siempre igual de vacía, la comprobación de que el aviso viene de
 * esta misma web y la lectura acotada del cuerpo. Un `route.ts` no puede exportar nada que Next no reconozca, por eso viven aquí.
 */

export const emptyReply = (status: number) => new NextResponse(null, { status, headers: { 'Cache-Control': 'no-store' } });

/** Si el aviso trae `Origin`, tiene que ser el de esta web (un `fetch` desde otra página no suma). Sin `Origin` (algunos navegadores no lo envían en el mismo sitio) se acepta. */
export function foreignOrigin(request: Request): boolean {
  const origin = request.headers.get('origin');
  if (!origin) return false;
  try {
    return new URL(origin).host !== (request.headers.get('x-forwarded-host') ?? request.headers.get('host'));
  } catch {
    return true;
  }
}

/** Lee el cuerpo por trozos y lo corta al pasar del máximo, tenga o no `Content-Length`: un cuerpo enorme nunca llega entero a la memoria. `null` si se pasa. */
export async function readBoundedBody(request: Request): Promise<string | null> {
  const declared = request.headers.get('content-length');
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > MAX_EVENT_BODY_BYTES)) return null;
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_EVENT_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}
