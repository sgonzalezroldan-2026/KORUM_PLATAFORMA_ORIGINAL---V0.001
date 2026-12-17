import { isAPIError } from 'better-auth/api';
import type { AppCodeCheck } from '@/core/security/panel-idea-signature.service';
import type { KorumAuth } from './auth-config';

/**
 * Comprueba el código de la aplicación de verificación de la persona de la sesión (Sprint 5.25f, firmar una idea en el panel) con Better Auth, sin
 * reimplementar el TOTP: pasa por los mismos ganchos que el formulario del segundo factor (`buildSecondFactorGuard` y `buildIdentityProofHook`), con sus
 * límites por persona (10 cada 15 minutos; 8 fallos seguidos, 24 horas de bloqueo) y, si acierta, deja la prueba del segundo factor en la sesión. Con
 * la sesión ya abierta no crea otra ni toca la cookie. Solo códigos de la aplicación: un código de respaldo no firma.
 *
 * **El código es de quien firma** (revisión de seguridad del 5.25f): Better Auth, si no encuentra la sesión, comprobaría el código contra la cookie de un
 * inicio de sesión a medias (`two_factor`) de otra cuenta. Por eso esa cookie no se le pasa y, además, la persona que Better Auth dio por comprobada
 * tiene que ser la de la sesión que firma; si no, es como no tener el segundo factor.
 *
 * Cada respuesta de Better Auth se traduce a lo que significa para quien firma; un error que no es de estos (la base de datos, el cifrado) no se disfraza de
 * «código incorrecto»: se lanza y lo recoge el manejo de errores de la acción.
 */

const INVALID_CODES = new Set(['INVALID_CODE']);
const LIMIT_CODES = new Set(['KORUM_SECOND_FACTOR_LIMIT']);
const LOCK_CODES = new Set(['KORUM_SECOND_FACTOR_LOCKED', 'ACCOUNT_TEMPORARILY_LOCKED']);
/** La cuenta o la sesión no tienen el segundo factor con el que comprobarlo. */
const NO_SECOND_FACTOR_CODES = new Set(['TOTP_NOT_ENABLED', 'TWO_FACTOR_NOT_ENABLED', 'INVALID_TWO_FACTOR_COOKIE', 'KORUM_SECOND_FACTOR_REQUIRED']);

function classify(error: { status?: unknown; statusCode?: unknown; body?: unknown }): AppCodeCheck | null {
  const code = (error.body as { code?: unknown } | undefined)?.code;
  if (typeof code === 'string') {
    if (INVALID_CODES.has(code)) return 'INVALID';
    if (LOCK_CODES.has(code)) return 'LOCKED';
    if (LIMIT_CODES.has(code)) return 'LIMITED';
    if (NO_SECOND_FACTOR_CODES.has(code)) return 'NO_SECOND_FACTOR';
  }
  // El limitador general de Better Auth responde 429 sin código propio; sin sesión, 401.
  if (error.status === 'TOO_MANY_REQUESTS' || error.statusCode === 429) return 'LIMITED';
  if (error.status === 'UNAUTHORIZED' || error.statusCode === 401) return 'NO_SECOND_FACTOR';
  return null;
}

/** Las cabeceras de la petición sin la cookie de un inicio de sesión a medias (`two_factor`, con o sin prefijo). */
export function withoutPendingSignIn(headers: Headers): Headers {
  const copy = new Headers(headers);
  const cookie = copy.get('cookie');
  if (cookie === null) return copy;
  const kept = cookie
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part !== '' && !(part.split('=')[0] ?? '').trim().endsWith('two_factor'));
  if (kept.length === 0) copy.delete('cookie');
  else copy.set('cookie', kept.join('; '));
  return copy;
}

export function buildAppCodeVerifier(auth: Pick<KorumAuth, 'api'>, headers: Headers, signerUserId: string): (code: string) => Promise<AppCodeCheck> {
  const forwarded = withoutPendingSignIn(headers);
  return async (code) => {
    try {
      const result = (await auth.api.verifyTOTP({ body: { code }, headers: forwarded })) as { user?: { id?: unknown } } | null;
      return result?.user?.id === signerUserId ? 'VALID' : 'NO_SECOND_FACTOR';
    } catch (error) {
      const check = isAPIError(error) ? classify(error) : null;
      if (check === null) throw error;
      return check;
    }
  };
}
