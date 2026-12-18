import { describe, expect, it } from 'vitest';
import { POST } from '@/app/api/medicion/route';

/** Sprint 5.26 (QA-MET01), auditoría de seguridad: el aviso público no lee un cuerpo enorme entero, venga con o sin `Content-Length`. Todo esto se corta antes de tocar la base. */

const BROWSER = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';

function chunked(totalBytes: number): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream({
    pull(controller) {
      if (sent >= totalBytes) return controller.close();
      controller.enqueue(new Uint8Array(256).fill(97));
      sent += 256;
    }
  });
}

describe('POST /api/medicion · cuerpo acotado', () => {
  it('un cuerpo por trozos que pasa del máximo se rechaza sin Content-Length', async () => {
    const request = new Request('http://localhost/api/medicion', { method: 'POST', headers: { 'user-agent': BROWSER }, body: chunked(100_000), duplex: 'half' } as RequestInit);
    expect((await POST(request)).status).toBe(413);
  });

  it('un Content-Length que no es un número o que pasa del máximo se rechaza', async () => {
    for (const length of ['abc', '513', '-1']) {
      const request = new Request('http://localhost/api/medicion', { method: 'POST', headers: { 'user-agent': BROWSER, 'content-length': length }, body: '{}' });
      expect((await POST(request)).status).toBe(413);
    }
  });

  it('un cuerpo que no es JSON es un 400', async () => {
    const request = new Request('http://localhost/api/medicion', { method: 'POST', headers: { 'user-agent': BROWSER }, body: 'no es json' });
    expect((await POST(request)).status).toBe(400);
  });
});
