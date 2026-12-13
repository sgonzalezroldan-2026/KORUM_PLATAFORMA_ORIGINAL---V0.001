import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { trustedClientIp } from './trusted-ip';

/**
 * Tope de ráfagas para las rutas públicas que se piden en cada visita y no pueden escribir en la base por petición (Sprint 5.11b, P18.6): el buscador de entidades
 * de la portada, las tarjetas para WhatsApp y la consulta de la sesión. Cuenta en la memoria de cada instancia del servidor, por IP y en ventanas fijas de un minuto,
 * así que no cuesta una escritura por visita (la razón por la que `/get-session` no tiene tope en la base).
 *
 * Es la capa de la aplicación: con varias instancias, cada una cuenta lo suyo. El tope de verdad va en el borde, con la regla del cortafuegos de la plataforma que se
 * activa en el Sprint 6.1a (DECISIONES_TECNICAS §3). Sin una IP de confianza no se limita: en producción la plataforma siempre la da y, sin ella, todas las personas
 * caerían en el mismo contador y se bloquearían entre sí.
 */

export interface BurstRule {
  /** Nombre del contador (cada ruta, el suyo). */
  name: string;
  /** Peticiones por IP y minuto. */
  perMinute: number;
}

export const ENTITY_SEARCH_BURST: BurstRule = { name: 'entities', perMinute: 30 };
export const OG_CARD_BURST: BurstRule = { name: 'og', perMinute: 60 };
/** Más alto: cada página que se visita pregunta una vez y muchas familias de un colegio comparten la IP de su red. Rechazada, la cabecera se queda como estaba. */
export const SESSION_BURST: BurstRule = { name: 'get-session', perMinute: 300 };

const WINDOW_MS = 60_000;
/** Contadores vivos como mucho: pasado el tope se olvidan los más antiguos (una ráfaga de IPs distintas no llena la memoria). */
const MAX_KEYS = 20_000;

const counters = new Map<string, { windowStart: number; count: number }>();

/**
 * Lo que se cuenta de cada IP: una IPv4 entera y, de una IPv6, su /64, que es lo que suele tener una sola conexión (si no, bastaría cambiar los últimos bits para
 * estrenar contador en cada petición).
 */
export function burstSubject(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  const [head = '', tail = ''] = ip.toLowerCase().split('%')[0]!.split('::');
  const left = head ? head.split(':') : [];
  const right = ip.includes('::') ? (tail ? tail.split(':') : []) : [];
  // Una IPv4 incrustada al final (`::ffff:1.2.3.4`) ocupa dos grupos: no cambia los cuatro primeros.
  const rightGroups = right.flatMap((group) => (group.includes('.') ? ['0', '0'] : [group]));
  const groups = ip.includes('::') ? [...left, ...Array<string>(Math.max(0, 8 - left.length - rightGroups.length)).fill('0'), ...rightGroups] : left.flatMap((group) => (group.includes('.') ? ['0', '0'] : [group]));
  return `${groups.slice(0, 4).map((group) => group.padStart(4, '0')).join(':')}::/64`;
}

/** `true` si la petición cabe; `false` si la IP ya pasó su tope en este minuto. La IP no se guarda: solo su huella. */
export function allowBurst(rule: BurstRule, ip: string | null, now: number = Date.now()): boolean {
  if (!ip) return true;
  const key = `${rule.name}:${createHash('sha256').update(burstSubject(ip)).digest('base64url').slice(0, 22)}`;
  const windowStart = now - (now % WINDOW_MS);
  const current = counters.get(key);
  if (!current || current.windowStart !== windowStart) {
    counters.delete(key);
    if (counters.size >= MAX_KEYS) {
      const oldest = counters.keys().next().value;
      if (oldest !== undefined) counters.delete(oldest);
    }
    counters.set(key, { windowStart, count: 1 });
    return true;
  }
  current.count += 1;
  return current.count <= rule.perMinute;
}

/** La respuesta `429` de una ráfaga, con lo que queda para el minuto siguiente. Sin caché: no debe quedarse guardada en el borde. */
export function burstResponse(now: number = Date.now()): Response {
  const retryAfter = Math.max(1, Math.ceil((WINDOW_MS - (now % WINDOW_MS)) / 1000));
  return new Response(null, { status: 429, headers: { 'Retry-After': String(retryAfter), 'Cache-Control': 'no-store' } });
}

/** Atajo para un manejador de ruta: `null` si la petición sigue, o la respuesta `429`. */
export function rejectBurst(rule: BurstRule, request: Request, now: number = Date.now()): Response | null {
  return allowBurst(rule, trustedClientIp((name) => request.headers.get(name)), now) ? null : burstResponse(now);
}

/** Solo para las pruebas: vacía los contadores. */
export function resetBurstCounters(): void {
  counters.clear();
}
