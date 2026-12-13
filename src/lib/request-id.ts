import { randomBytes } from 'node:crypto';

/**
 * Identificador de cada petición (Sprint 5.11a, P18): enlaza la auditoría (`AuditLog.requestId`), Sentry (etiqueta `requestId`) y el registro del servidor
 * (`logServerError`). No llega de fuera: el servidor lo crea la primera vez que se pide dentro de una petición y lo recuerda para esa petición, así que una
 * cabecera escrita por quien llama nunca acaba en la auditoría.
 *
 * - **Formato:** 20 letras minúsculas, sin cifras ni guiones. Así no lo confunde con un dato personal el limpiador de Sentry (`redactText` borra las cadenas
 *   de 32 o más caracteres, los números largos y los NIF) y cabe en `VarChar(32)`. 26^20 posibilidades: no se repite.
 * - **Por petición:** Next.js da el mismo objeto de cabeceras a todo lo que corre dentro de una petición (página, acción, `after()` de una acción, ruta de la
 *   API); el identificador se guarda junto a ese objeto en un `WeakMap`, que lo suelta cuando la petición termina.
 * - **Fuera de una petición** (semilla, scripts, pruebas, la compilación) no hay identificador: `null`. `next/headers` se carga solo dentro del servidor de
 *   Next.js, para que los módulos que lo usan se puedan importar desde Node sin Next (las pruebas del navegador cargan el cliente de la base).
 */

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz';
export const REQUEST_ID_LENGTH = 20;
export const REQUEST_ID_PATTERN = /^[a-z]{20}$/;

export function newRequestId(): string {
  // 252 es el mayor múltiplo de 26 que cabe en un byte: descartar lo que pasa de ahí evita que unas letras salgan más que otras.
  let id = '';
  while (id.length < REQUEST_ID_LENGTH) {
    for (const byte of randomBytes(REQUEST_ID_LENGTH * 2)) {
      if (byte < 252 && id.length < REQUEST_ID_LENGTH) id += ALPHABET[byte % 26];
    }
  }
  return id;
}

const byRequest = new WeakMap<object, string>();

type HeadersModule = { headers: () => Promise<object> };
/** El almacén interno con el que Next.js sabe qué está haciendo (el mismo que consulta `headers()`): solo se mira su tipo. */
type WorkUnitModule = { workUnitAsyncStorage: { getStore: () => { type: string } | undefined } };

/**
 * El objeto de cabeceras de la petición en curso, o `null` fuera de una (o donde Next.js no deja leerlas, como un `after()` durante el renderizado). Solo se
 * piden dentro de una petición de verdad (`request`): mientras Next.js genera o regenera una página estática, `headers()` la volvería dinámica (o, con la
 * generación nueva, no respondería nunca), y dentro de una caché no se pueden leer.
 */
async function currentRequestHeaders(): Promise<object | null> {
  if (process.env.NEXT_RUNTIME !== 'nodejs' || process.env.NEXT_PHASE === 'phase-production-build') return null;
  try {
    const workUnit = (await import('next/dist/server/app-render/work-unit-async-storage.external')) as unknown as WorkUnitModule;
    if (workUnit.workUnitAsyncStorage.getStore()?.type !== 'request') return null;
    const nextHeaders = (await import('next/headers')) as unknown as HeadersModule;
    return await nextHeaders.headers();
  } catch {
    return null;
  }
}

/** Identificador de la petición en curso (el mismo en cada llamada dentro de ella), o `null` fuera de una petición. */
export async function currentRequestId(): Promise<string | null> {
  const headers = await currentRequestHeaders();
  if (!headers) return null;
  let id = byRequest.get(headers);
  if (!id) {
    id = newRequestId();
    byRequest.set(headers, id);
  }
  return id;
}
