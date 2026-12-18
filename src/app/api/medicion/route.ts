import { NextResponse } from 'next/server';
import { getEnv } from '@/config/env';
import { clientEventSchema, isAutomaticClient, MAX_EVENT_BODY_BYTES, storedEventOf } from '@/core/measure/funnel-rules';
import { hashAuditIp } from '@/services/audit/audit.service';
import { reserveAttempt } from '@/lib/rate-limit';
import { MEASURE_RULE } from '@/lib/rate-limit-rules';
import { getPrisma } from '@/lib/prisma';
import { trustedClientIp } from '@/lib/trusted-ip';
import { recordFunnelEvent } from '@/services/measure/funnel-counter.service';

/**
 * Recoge un paso del recorrido de una iniciativa (Sprint 5.26, decisión 263): `{ e, i, ms? }`. No lee ni pone cookies, no guarda la IP (solo la usa, ya mezclada con una clave, para
 * frenar a quien envíe miles por minuto) y suma 1 a un total por día e iniciativa. Siempre responde igual de vacío (204) cuando el aviso estaba bien formado, cuente o no: así no
 * sirve para averiguar qué iniciativas existen. Un navegador automático o una vista previa de enlace no cuenta.
 */

const reply = (status: number) => new NextResponse(null, { status, headers: { 'Cache-Control': 'no-store' } });

/** Si el aviso trae `Origin`, tiene que ser el de esta web (un `fetch` desde otra página no suma). Sin `Origin` (algunos navegadores no lo envían en el mismo sitio) se acepta. */
function foreignOrigin(request: Request): boolean {
  const origin = request.headers.get('origin');
  if (!origin) return false;
  try {
    return new URL(origin).host !== (request.headers.get('x-forwarded-host') ?? request.headers.get('host'));
  } catch {
    return true;
  }
}

/** Lee el cuerpo por trozos y lo corta al pasar del máximo, tenga o no `Content-Length`: un cuerpo enorme nunca llega entero a la memoria. `null` si se pasa. */
async function readBoundedBody(request: Request): Promise<string | null> {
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

export async function POST(request: Request) {
  if (foreignOrigin(request) || isAutomaticClient(request.headers.get('user-agent'))) return reply(204);
  const raw = await readBoundedBody(request);
  if (raw === null) return reply(413);
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return reply(400);
  }
  const parsed = clientEventSchema.safeParse(body);
  if (!parsed.success) return reply(400);
  const stored = storedEventOf(parsed.data);
  if (!stored) return reply(400);

  const db = getPrisma();
  const ip = trustedClientIp((name) => request.headers.get(name));
  const key = `${MEASURE_RULE.prefix}${ip ? hashAuditIp(getEnv().DATA_HMAC_SECRET, ip) : 'unknown'}`;
  if (!(await reserveAttempt(db, key, MEASURE_RULE))) return reply(429);
  await recordFunnelEvent(db, { initiativeId: parsed.data.i, event: stored.event, bucket: stored.bucket, now: new Date() });
  return reply(204);
}
