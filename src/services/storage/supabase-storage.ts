import { PRIVATE_BUCKET, StorageError, type SignedUpload, type StoragePutInput, type StorageProvider } from './storage-provider';

/**
 * Adaptador de Supabase Storage por su API REST (sin SDK, igual que el de Paycomet). Usa la clave `service_role`, que solo vive en el
 * servidor: ningún navegador llega a hablar con el almacén, todo pasa por URL firmadas o por el cubo público. Aún no se ha ejecutado
 * contra un proyecto real (sin credenciales); cualquier respuesta inesperada falla de forma explícita.
 */

const REQUEST_TIMEOUT_MS = 30_000;

const encodePath = (objectKey: string) => objectKey.split('/').map(encodeURIComponent).join('/');

export class SupabaseStorage implements StorageProvider {
  readonly name = 'supabase';
  private readonly baseUrl: string;

  constructor(
    projectUrl: string,
    private readonly serviceRoleKey: string,
    private readonly fetchImpl: typeof fetch = fetch
  ) {
    this.baseUrl = `${projectUrl.replace(/\/+$/, '')}/storage/v1`;
  }

  /** La llamada tal cual, con la clave del servicio; quien la usa decide qué hacer con una respuesta de error. */
  private async send(path: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetchImpl(`${this.baseUrl}${path}`, {
        ...init,
        headers: { ...init.headers, Authorization: `Bearer ${this.serviceRoleKey}`, apikey: this.serviceRoleKey },
        // Una redirección llevaría la clave del servicio a otro host.
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      });
    } catch {
      throw new StorageError('No se pudo completar la llamada al almacén de ficheros', 'NETWORK');
    }
  }

  private async request(path: string, init: RequestInit): Promise<Response> {
    const response = await this.send(path, init);
    if (!response.ok) throw new StorageError(`El almacén de ficheros respondió ${response.status}`, String(response.status));
    return response;
  }

  async put({ bucket, objectKey, body, contentType }: StoragePutInput): Promise<void> {
    await this.request(`/object/${encodeURIComponent(bucket)}/${encodePath(objectKey)}`, {
      method: 'POST',
      // Un documento privado no se queda en la caché del navegador ni de una CDN aunque su URL firmada caduque: hay ordenadores compartidos.
      headers: { 'Content-Type': contentType, 'x-upsert': 'false', 'Cache-Control': bucket === PRIVATE_BUCKET ? 'private, no-store' : 'max-age=3600' },
      body: Buffer.from(body)
    });
  }

  async remove(bucket: string, objectKey: string): Promise<void> {
    const response = await this.send(`/object/${encodeURIComponent(bucket)}/${encodePath(objectKey)}`, { method: 'DELETE' });
    if (response.ok) return;
    // Un objeto que ya no existe ya está borrado (la purga que lo borró sin llegar a confirmar su marca lo vuelve a pedir, y un permiso de subida directa que nunca
    // se usó no tiene objeto): no cuenta como fallo. Supabase responde 404 o, en algunas versiones, 400 con `statusCode: "404"` en el cuerpo, como al leer.
    if (await isNotFound(response)) return;
    throw new StorageError(`El almacén de ficheros respondió ${response.status}`, String(response.status));
  }

  publicUrl(bucket: string, objectKey: string): string {
    return `${this.baseUrl}/object/public/${encodeURIComponent(bucket)}/${encodePath(objectKey)}`;
  }

  async createSignedUrl(bucket: string, objectKey: string, expiresInSeconds: number): Promise<string> {
    const response = await this.request(`/object/sign/${encodeURIComponent(bucket)}/${encodePath(objectKey)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expiresIn: expiresInSeconds })
    });
    const body = (await response.json().catch(() => null)) as { signedURL?: unknown } | null;
    if (typeof body?.signedURL !== 'string' || !body.signedURL.startsWith('/')) throw new StorageError('Respuesta inesperada del almacén al firmar una URL', 'UNEXPECTED_RESPONSE');
    return `${this.baseUrl}${body.signedURL}`;
  }

  /**
   * Subida directa (Sprint 5.11b): Supabase firma una URL de subida para esa clave, que vale dos horas y no pisa nada (`x-upsert: false`). El navegador sube
   * con un `PUT` a esa URL, sin la clave del servicio. Aún sin probar contra un proyecto real (6.1a): si la respuesta no es la esperada, falla.
   */
  async createSignedUploadUrl(bucket: string, objectKey: string, contentType: string): Promise<SignedUpload> {
    const response = await this.request(`/object/upload/sign/${encodeURIComponent(bucket)}/${encodePath(objectKey)}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-upsert': 'false' }, body: '{}' });
    const body = (await response.json().catch(() => null)) as { url?: unknown } | null;
    if (typeof body?.url !== 'string' || !body.url.startsWith('/object/upload/sign/')) throw new StorageError('Respuesta inesperada del almacén al firmar una subida', 'UNEXPECTED_RESPONSE');
    const url = new URL(`${this.baseUrl}${body.url}`);
    if (!url.searchParams.get('token')) throw new StorageError('Respuesta inesperada del almacén al firmar una subida', 'UNEXPECTED_RESPONSE');
    return { url: url.toString(), headers: { 'Content-Type': contentType, 'x-upsert': 'false', 'Cache-Control': bucket === PRIVATE_BUCKET ? 'private, no-store' : 'max-age=3600' } };
  }

  async read(bucket: string, objectKey: string, maxBytes: number): Promise<Uint8Array | null> {
    const response = await this.send(`/object/${encodeURIComponent(bucket)}/${encodePath(objectKey)}`, { method: 'GET' });
    if (!response.ok) {
      if (await isNotFound(response)) return null;
      throw new StorageError(`El almacén de ficheros respondió ${response.status}`, String(response.status));
    }
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new StorageError('El objeto pasa del tope', 'TOO_LARGE');
    }
    if (!response.body) return new Uint8Array(0);
    // Se lee por partes y se corta al pasar del tope: la cabecera puede faltar o no decir la verdad.
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new StorageError('El objeto pasa del tope', 'TOO_LARGE');
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return bytes;
  }
}

/** Un objeto que no existe responde 404 o, en algunas versiones de Supabase, 400 con `statusCode: "404"` en el cuerpo. */
async function isNotFound(response: Response): Promise<boolean> {
  if (response.status === 404) return true;
  if (response.status !== 400) return false;
  const body = (await response.json().catch(() => null)) as { statusCode?: unknown } | null;
  return String(body?.statusCode) === '404';
}
