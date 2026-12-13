import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { allowBurst, burstResponse, burstSubject, ENTITY_SEARCH_BURST, OG_CARD_BURST, rejectBurst, resetBurstCounters, SESSION_BURST } from '@/lib/burst-limit';
import { trustedClientIp, trustedIpHeaders } from '@/lib/trusted-ip';
import { GET as authGet, POST as authPost } from '@/app/api/auth/[...all]/route';

const authHandler = vi.hoisted(() => ({ GET: vi.fn(async () => new Response('ok')), POST: vi.fn(async () => new Response('ok')) }));
vi.mock('@/lib/auth/server', () => ({ getAuth: () => ({}) }));
vi.mock('better-auth/next-js', () => ({ toNextJsHandler: () => authHandler }));

/**
 * Sprint 5.11b (P18.5 y P18.6, QA-SEC17) · una sola IP de confianza en todo el código y el tope de ráfagas de las rutas públicas que se piden en cada visita.
 */

const SRC = join(process.cwd(), 'src');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (name === 'generated') return [];
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

describe('IP de confianza (P18.5)', () => {
  it('ningún archivo lee las cabeceras de la IP por su cuenta: todos pasan por trusted-ip.ts', () => {
    const offenders = sourceFiles(SRC).filter((file) => !file.endsWith('trusted-ip.ts') && /['"`]x-(forwarded-for|real-ip|vercel-forwarded-for)['"`]/.test(readFileSync(file, 'utf8')));
    expect(offenders.map((file) => file.slice(SRC.length + 1))).toEqual([]);
  });

  it('Better Auth recibe las mismas cabeceras y en el mismo orden que el resto', () => {
    expect(trustedIpHeaders({ vercel: true })).toEqual(['x-vercel-forwarded-for', 'x-real-ip', 'x-forwarded-for']);
    expect(trustedIpHeaders({ vercel: false })).toEqual(['x-real-ip', 'x-forwarded-for']);
  });

  it('en Vercel manda la cabecera de la plataforma aunque el cliente envíe otra; fuera, x-real-ip antes que x-forwarded-for', () => {
    const headers = new Map([['x-vercel-forwarded-for', '203.0.113.7'], ['x-real-ip', '198.51.100.1'], ['x-forwarded-for', '1.2.3.4, 10.0.0.1']]);
    expect(trustedClientIp((name) => headers.get(name), { vercel: true })).toBe('203.0.113.7');
    expect(trustedClientIp((name) => headers.get(name), { vercel: false })).toBe('198.51.100.1');
    expect(trustedClientIp((name) => (name === 'x-forwarded-for' ? 'no-es-una-ip' : null), { vercel: false })).toBeNull();
  });
});

describe('tope de ráfagas (P18.6)', () => {
  afterEach(() => resetBurstCounters());
  const minute = Date.parse('2026-12-13T10:00:00Z');

  it('cada IP tiene su tope por minuto y por ruta; al minuto siguiente vuelve a empezar', () => {
    for (let i = 0; i < ENTITY_SEARCH_BURST.perMinute; i += 1) expect(allowBurst(ENTITY_SEARCH_BURST, '203.0.113.7', minute + i)).toBe(true);
    expect(allowBurst(ENTITY_SEARCH_BURST, '203.0.113.7', minute + 500)).toBe(false);
    // Otra IP y otra ruta no se ven afectadas.
    expect(allowBurst(ENTITY_SEARCH_BURST, '203.0.113.8', minute + 500)).toBe(true);
    expect(allowBurst(OG_CARD_BURST, '203.0.113.7', minute + 500)).toBe(true);
    expect(allowBurst(ENTITY_SEARCH_BURST, '203.0.113.7', minute + 60_000)).toBe(true);
  });

  it('sin IP de confianza no se limita: todas las personas caerían en el mismo contador', () => {
    for (let i = 0; i < SESSION_BURST.perMinute * 2; i += 1) expect(allowBurst(SESSION_BURST, null, minute)).toBe(true);
  });

  it('la respuesta es un 429 sin caché, con lo que queda del minuto', () => {
    const response = burstResponse(minute + 45_000);
    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('15');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  it('una IPv6 cuenta por su /64: cambiar los últimos bits no estrena contador', () => {
    expect(burstSubject('2001:db8:1:2:aaaa::1')).toBe(burstSubject('2001:0DB8:0001:0002:ffff:ffff:ffff:ffff'));
    expect(burstSubject('2001:db8:1:2::1')).not.toBe(burstSubject('2001:db8:1:3::1'));
    expect(burstSubject('::ffff:192.0.2.1')).toBe('0000:0000:0000:0000::/64');
    expect(burstSubject('203.0.113.7')).toBe('203.0.113.7');
    for (let i = 0; i < SESSION_BURST.perMinute; i += 1) expect(allowBurst(SESSION_BURST, `2001:db8:1:2::${(i + 1).toString(16)}`, minute)).toBe(true);
    expect(allowBurst(SESSION_BURST, '2001:db8:1:2:dead:beef::1', minute)).toBe(false);
    expect(allowBurst(SESSION_BURST, '2001:db8:1:3::1', minute)).toBe(true);
  });

  it('/get-session lleva el tope con GET y con POST; las demás rutas de la sesión, no', async () => {
    // El reloj quieto: las 300 peticiones caen en el mismo minuto aunque la prueba vaya lenta.
    vi.useFakeTimers({ now: minute + 1_000, toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const request = (method: string, path = '/api/auth/get-session') => new Request(`https://korum.example${path}`, { method, headers: { 'x-real-ip': '198.51.100.20' } });
    for (let i = 0; i < SESSION_BURST.perMinute; i += 1) expect((await (i % 2 === 0 ? authGet(request('GET')) : authPost(request('POST')))).status).toBe(200);
    expect((await authGet(request('GET'))).status).toBe(429);
    expect((await authPost(request('POST'))).status).toBe(429);
    expect((await authPost(request('POST', '/api/auth/sign-in/email'))).status).toBe(200);
  });

  it('rejectBurst lee la IP de confianza de la petición', () => {
    const request = () => new Request('https://korum.example/api/og/entity/x', { headers: { 'x-real-ip': '198.51.100.9' } });
    for (let i = 0; i < OG_CARD_BURST.perMinute; i += 1) expect(rejectBurst(OG_CARD_BURST, request(), minute)).toBeNull();
    expect(rejectBurst(OG_CARD_BURST, request(), minute)?.status).toBe(429);
  });
});
