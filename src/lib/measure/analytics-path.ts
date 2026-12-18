/**
 * Qué páginas puede contar la herramienta externa de estadísticas (Plausible, Sprint 5.26, decisión 263) y con qué ruta. El script estándar enviaría la dirección entera de
 * cada página, con su `?pedido=&sig=` o el código de un pase de entrada: aquí solo se envía la **ruta sin parámetros** y solo de las páginas públicas que no son de nadie.
 * Todo lo demás (el panel, la consola, *Mi cuenta*, el pago y su vuelta, los pases, los enlaces firmados de comercios y de votación, el acceso) devuelve `null`: ni se envía.
 *
 * Es una lista de formas permitidas, no de prohibidas: una página nueva que no encaje aquí no se cuenta hasta que se añada. Archivo sin dependencias, porque va al navegador.
 */

/** Primeros tramos de ruta que son de KORUM y no de una entidad (los de `RESERVED_SLUGS` que son privados; una prueba comprueba que ninguno falte). */
export const PRIVATE_FIRST_SEGMENTS: ReadonlySet<string> = new Set(['api', 'admin', 'panel', 'login', 'registro-comunidad', 'acceso', 'invitacion', 'dev', 'cuenta', 'mi-cuenta', 'mi-hucha', 'recordatorios', 'soporte']);

const LOCALE_PREFIX = /^\/(?:ca|en)(?=\/|$)/;
const SLUG = '[a-z0-9][a-z0-9-]{0,38}';
/** `/{entidad}`, su ficha, sus ideas, logros, comercios y ayuda: todo lo que ve cualquiera sin enlace personal. */
const PUBLIC_SHAPES: readonly RegExp[] = [
  new RegExp(`^/${SLUG}$`),
  new RegExp(`^/${SLUG}/iniciativas/[1-9]\\d{0,8}$`),
  new RegExp(`^/${SLUG}/(?:ideas|logros|comercios|ayuda)$`),
  new RegExp(`^/${SLUG}/logros/[1-9]\\d{0,8}$`)
];

/** La ruta que se puede enviar (con su prefijo de idioma, sin parámetros ni ancla), o `null` si esta página no se cuenta. */
export function analyticsPath(pathname: string): string | null {
  const path = pathname.split(/[?#]/)[0] ?? '';
  const withoutLocale = path.replace(LOCALE_PREFIX, '') || '/';
  const clean = withoutLocale.length > 1 ? withoutLocale.replace(/\/+$/, '') : withoutLocale;
  if (clean === '/') return path.match(LOCALE_PREFIX)?.[0] ?? '/';
  const first = clean.split('/')[1] ?? '';
  if (PRIVATE_FIRST_SEGMENTS.has(first)) return null;
  return PUBLIC_SHAPES.some((shape) => shape.test(clean)) ? `${path.match(LOCALE_PREFIX)?.[0] ?? ''}${clean}` : null;
}
