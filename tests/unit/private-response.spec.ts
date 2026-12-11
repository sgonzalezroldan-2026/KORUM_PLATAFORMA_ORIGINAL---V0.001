import { describe, expect, it } from 'vitest';
import { noStoreJson, privatePdfResponse } from '@/lib/http/private-response';

describe('respuestas privadas de las descargas', () => {
  it('el PDF va como adjunto, solo en el navegador de quien lo pide, sin adivinar su tipo ni decir de dónde viene', async () => {
    const response = privatePdfResponse(new Uint8Array([37, 80, 68, 70]), 'justificante-fondo-FA-3.pdf');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/pdf');
    expect(response.headers.get('content-disposition')).toBe('attachment; filename="justificante-fondo-FA-3.pdf"');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('x-robots-tag')).toBeNull();
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([37, 80, 68, 70]));
  });

  it('las cabeceras de más (las facturas no se indexan) y el JSON sin caché', async () => {
    expect(privatePdfResponse(new Uint8Array([1]), 'KORUM-F1.pdf', { 'X-Robots-Tag': 'noindex' }).headers.get('x-robots-tag')).toBe('noindex');
    const json = noStoreJson({ ok: false, error: 'FORBIDDEN' }, 403);
    expect(json.status).toBe(403);
    expect(json.headers.get('cache-control')).toBe('no-store');
    expect(await json.json()).toEqual({ ok: false, error: 'FORBIDDEN' });
  });
});
