import type * as Sentry from '@sentry/node';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { errorTags, redactText, scrubEvent } from '@/lib/error-reporting';
import { currentRequestId, newRequestId, REQUEST_ID_PATTERN } from '@/lib/request-id';
import { logServerError, logServerNotice } from '@/lib/server-log';

/**
 * QA-SEC16 (Sprint 5.11a, P18): el identificador de la petición enlaza la auditoría, Sentry y el registro del servidor. Aquí, su forma y que sobrevive a la
 * limpieza de datos personales de Sentry; el enlace con la auditoría lo comprueba la integración.
 */

const WORK_UNIT_MODULE = 'next/dist/server/app-render/work-unit-async-storage.external';

describe('QA-SEC16 · identificador de la petición', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('son 20 letras minúsculas, sin repetirse', () => {
    const ids = new Set(Array.from({ length: 2_000 }, newRequestId));
    expect(ids.size).toBe(2_000);
    for (const id of ids) expect(id).toMatch(REQUEST_ID_PATTERN);
  });

  it('la limpieza de Sentry no lo confunde con un dato personal: llega igual en sus etiquetas', () => {
    const id = newRequestId();
    expect(redactText(id)).toBe(id);
    const event = scrubEvent({ type: undefined, tags: errorTags({ job: 'PSP_RECONCILIATION', attempt: 2 }, id) } as Sentry.ErrorEvent);
    expect(event.tags).toEqual({ job: 'PSP_RECONCILIATION', attempt: '2', requestId: id });
    expect(errorTags({ job: 'X' }, null)).toEqual({ job: 'X' });
  });

  it('fuera de una petición (scripts, pruebas, la compilación) no hay identificador y el registro va sin prefijo', async () => {
    expect(await currentRequestId()).toBeNull();
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    vi.stubEnv('NEXT_PHASE', 'phase-production-build');
    expect(await currentRequestId()).toBeNull();
    vi.unstubAllEnvs();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await logServerError('Fallo de prueba', { code: 'X' });
    await logServerNotice('Aviso de prueba');
    expect(error).toHaveBeenCalledWith('Fallo de prueba', { code: 'X' });
    expect(warn).toHaveBeenCalledWith('Aviso de prueba');
  });

  it('dentro de Next.js, sin una petición en curso, tampoco inventa uno', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    // `headers()` fuera de una petición lanza un error: el identificador es `null` y quien registra no se rompe.
    expect(await currentRequestId()).toBeNull();
  });

  it('dentro de una petición es siempre el mismo, y otra petición tiene el suyo; una cabecera de quien llama no cuenta', async () => {
    const first = new Headers({ 'x-request-id': 'puesto-por-quien-llama' });
    const second = new Headers();
    let current: Headers = first;
    let unitType = 'request';
    const readHeaders = vi.fn(async () => current);
    vi.doMock('next/headers', () => ({ headers: readHeaders }));
    vi.doMock(WORK_UNIT_MODULE, () => ({ workUnitAsyncStorage: { getStore: () => ({ type: unitType }) } }));
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    try {
      const a = await currentRequestId();
      expect(a).toMatch(REQUEST_ID_PATTERN);
      expect(await currentRequestId()).toBe(a);
      current = second;
      const b = await currentRequestId();
      expect(b).toMatch(REQUEST_ID_PATTERN);
      expect(b).not.toBe(a);
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await logServerError('Fallo');
      expect(error).toHaveBeenCalledWith(`[req ${b}] Fallo`);
      // Mientras Next.js genera o regenera una página estática, o dentro de una caché, no se leen las cabeceras: las volvería dinámicas.
      for (const type of ['prerender', 'prerender-legacy', 'cache', 'unstable-cache']) {
        unitType = type;
        readHeaders.mockClear();
        expect(await currentRequestId()).toBeNull();
        expect(readHeaders).not.toHaveBeenCalled();
      }
    } finally {
      vi.doUnmock('next/headers');
      vi.doUnmock(WORK_UNIT_MODULE);
    }
  });
});
