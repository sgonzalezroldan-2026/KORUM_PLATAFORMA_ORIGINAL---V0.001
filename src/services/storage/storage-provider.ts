/**
 * Contrato con el almacén de ficheros (Regla 01, DECISIONES_TECNICAS §3). Dos cubos: el público (logos, portadas, fotos Antes/Después ya
 * publicadas) y el privado (KYB, facturas, certificados, Modelo 182), este último solo accesible con una URL firmada de corta duración.
 */

export const PUBLIC_BUCKET = 'korum-public';
export const PRIVATE_BUCKET = 'korum-private';

export interface StoragePutInput {
  bucket: string;
  objectKey: string;
  body: Uint8Array;
  contentType: string;
}

export interface StorageProvider {
  readonly name: string;
  /** Guarda un objeto nuevo. Falla si la clave ya existe: nunca se pisa un fichero. */
  put(input: StoragePutInput): Promise<void>;
  remove(bucket: string, objectKey: string): Promise<void>;
  /** URL permanente de un objeto del cubo público. */
  publicUrl(bucket: string, objectKey: string): string;
  /** URL temporal de un objeto del cubo privado. */
  createSignedUrl(bucket: string, objectKey: string, expiresInSeconds: number): Promise<string>;
  /**
   * Permiso para que el navegador suba él mismo un objeto nuevo a esa clave, sin pasar por el servidor (subida directa, Sprint 5.11b): la URL y las
   * cabeceras de un `PUT`. No limita el tamaño: quien lo confirma lo lee con `read` y su tope.
   */
  createSignedUploadUrl(bucket: string, objectKey: string, contentType: string): Promise<SignedUpload>;
  /** Lee un objeto entero: `null` si no existe, y `StorageError` con código `TOO_LARGE` si pasa de `maxBytes` (sin llegar a leerlo todo). */
  read(bucket: string, objectKey: string, maxBytes: number): Promise<Uint8Array | null>;
}

export interface SignedUpload {
  url: string;
  headers: Record<string, string>;
}

export class StorageError extends Error {
  readonly code: string;

  constructor(message: string, code: string) {
    super(message);
    this.name = 'StorageError';
    this.code = code;
  }
}
