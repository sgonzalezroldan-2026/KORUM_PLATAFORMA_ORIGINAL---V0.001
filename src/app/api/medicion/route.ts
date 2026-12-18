import { getEnv } from '@/config/env';
import { clientEventSchema, isAutomaticClient, storedEventOf } from '@/core/measure/funnel-rules';
import { hashAuditIp } from '@/services/audit/audit.service';
import { reserveAttempt } from '@/lib/rate-limit';
import { MEASURE_RULE } from '@/lib/rate-limit-rules';
import { getPrisma } from '@/lib/prisma';
import { emptyReply, foreignOrigin, readBoundedBody } from '@/lib/measure/request';
import { trustedClientIp } from '@/lib/trusted-ip';
import { recordFunnelEvent } from '@/services/measure/funnel-counter.service';

/**
 * Recoge un paso del recorrido de una iniciativa (Sprint 5.26, decisión 263): `{ e, i, ms? }`. No lee ni pone cookies, no guarda la IP (solo la usa, ya mezclada con una clave, para
 * frenar a quien envíe miles por minuto) y suma 1 a un total por día e iniciativa. Siempre responde igual de vacío (204) cuando el aviso estaba bien formado, cuente o no: así no
 * sirve para averiguar qué iniciativas existen. Un navegador automático o una vista previa de enlace no cuenta.
 */

export async function POST(request: Request) {
  if (foreignOrigin(request) || isAutomaticClient(request.headers.get('user-agent'))) return emptyReply(204);
  const raw = await readBoundedBody(request);
  if (raw === null) return emptyReply(413);
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return emptyReply(400);
  }
  const parsed = clientEventSchema.safeParse(body);
  if (!parsed.success) return emptyReply(400);
  const stored = storedEventOf(parsed.data);
  if (!stored) return emptyReply(400);

  const db = getPrisma();
  const ip = trustedClientIp((name) => request.headers.get(name));
  const key = `${MEASURE_RULE.prefix}${ip ? hashAuditIp(getEnv().DATA_HMAC_SECRET, ip) : 'unknown'}`;
  if (!(await reserveAttempt(db, key, MEASURE_RULE))) return emptyReply(429);
  await recordFunnelEvent(db, { initiativeId: parsed.data.i, event: stored.event, bucket: stored.bucket, now: new Date() });
  return emptyReply(204);
}
