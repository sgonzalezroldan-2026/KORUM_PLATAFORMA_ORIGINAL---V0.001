/**
 * Secretos de ejemplo (Sprint 5.11a, P18, `QA-SEC15`). El repositorio publica valores falsos pero válidos para que arranquen la integración continua
 * (`.github/workflows/ci.yml`), las pruebas del navegador (`tests/e2e/e2e-env.ts`) y las de integración. Cualquiera puede leerlos: con ellos se firmarían
 * sesiones, pases QR o tareas programadas y se descifrarían los datos. `env.ts` no deja arrancar con ninguno **fuera de local**, también en una demo.
 *
 * - **Qué cuenta como ejemplo:** los valores publicados de la lista, todo secreto que lleve la serie `0123456789` (la usan todos los de las pruebas; uno de
 *   `npm run setup:env` es aleatorio y no la lleva) y toda clave de cifrado con sus 32 bytes iguales (`Buffer.alloc(32, n)` de las pruebas).
 * - **Qué cuenta como local:** la URL pública y la base de datos en esta misma máquina (`localhost`, `127.0.0.1`, `::1`), fuera de Vercel y nunca con cobros
 *   reales (`PAYCOMET_MODE=live`: un servidor propio con la base en la misma máquina y sin la URL puesta no es «local»). Así arrancan la integración continua y
 *   las pruebas del navegador, que sirven la compilación de producción en `localhost`.
 */

/** Los de `ci.yml` y `e2e-env.ts`, y la clave de cifrado de cada uno. `tests/unit/example-secrets.spec.ts` comprueba que no falta ninguno. */
export const PUBLISHED_EXAMPLE_SECRETS: ReadonlySet<string> = new Set([
  'ci-better-auth-secret-0123456789abcdef',
  'BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=',
  'ci-data-hmac-secret-0123456789abcdef',
  'ci-qr-hmac-secret-0123456789abcdefgh',
  'ci-cron-secret-0123456789abcdefghij',
  'e2e-better-auth-secret-0123456789abcdef',
  'e2e-data-hmac-secret-0123456789abcdef',
  'e2e-qr-hmac-secret-0123456789abcdefgh',
  'e2e-cron-secret-0123456789abcdefghij'
]);

const TEST_SERIES = '0123456789';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** Una clave de 32 bytes en base64 con todos sus bytes iguales (`Buffer.alloc(32, n)`). */
function isFilledKey(value: string): boolean {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
  const bytes = Buffer.from(value, 'base64');
  return bytes.length === 32 && bytes.every((byte) => byte === bytes[0]);
}

export function isExampleSecret(value: string): boolean {
  return PUBLISHED_EXAMPLE_SECRETS.has(value) || value.includes(TEST_SERIES) || isFilledKey(value);
}

function isLoopbackUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return LOOPBACK_HOSTS.has(host) || host.endsWith('.localhost');
  } catch {
    return false;
  }
}

/** ¿Corre en esta máquina? URL pública y base de datos en local, fuera de Vercel (que marca sus despliegues con `VERCEL`) y sin cobros reales. */
export function isLocalRun(env: { NEXT_PUBLIC_APP_URL: string; DATABASE_URL: string; VERCEL?: string | undefined; PAYCOMET_MODE?: string | undefined }): boolean {
  return !env.VERCEL && env.PAYCOMET_MODE !== 'live' && isLoopbackUrl(env.NEXT_PUBLIC_APP_URL) && isLoopbackUrl(env.DATABASE_URL);
}

/** Variables que guardan un secreto y que no pueden llevar uno de ejemplo fuera de local. */
export const GUARDED_SECRET_NAMES = ['BETTER_AUTH_SECRET', 'ENCRYPTION_KEY', 'DATA_HMAC_SECRET', 'QR_HMAC_SECRET', 'CRON_SECRET', 'PAYCOMET_WEBHOOK_SECRET'] as const;
