import { getEnv } from '@/config/env';
import { isAutomaticClient, milestoneShareSchema } from '@/core/measure/funnel-rules';
import { emptyReply, foreignOrigin, readBoundedBody } from '@/lib/measure/request';
import { reserveAttempt } from '@/lib/rate-limit';
import { MEASURE_RULE } from '@/lib/rate-limit-rules';
import { getPrisma } from '@/lib/prisma';
import { trustedClientIp } from '@/lib/trusted-ip';
import { hashAuditIp } from '@/services/audit/audit.service';
import { recordMilestoneShare } from '@/services/measure/milestone-share.service';

/**
 * Recoge una pulsación de «Compartir este logro» (Sprint 5.27b, decisión 269): `{ o }` con el `slug` de la entidad. Igual que `/api/medicion`: sin cookies, sin guardar la IP (solo la usa,
 * mezclada con una clave, para frenar a quien envíe miles por minuto) y con la misma respuesta vacía (204) cuente o no, para que no sirva para averiguar qué entidades tienen sellos.
 * Un navegador automático o una vista previa de enlace no cuenta.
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
  const parsed = milestoneShareSchema.safeParse(body);
  if (!parsed.success) return emptyReply(400);

  const db = getPrisma();
  const ip = trustedClientIp((name) => request.headers.get(name));
  const key = `${MEASURE_RULE.prefix}${ip ? hashAuditIp(getEnv().DATA_HMAC_SECRET, ip) : 'unknown'}`;
  if (!(await reserveAttempt(db, key, MEASURE_RULE))) return emptyReply(429);
  await recordMilestoneShare(db, parsed.data.o, new Date());
  return emptyReply(204);
}
