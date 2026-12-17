/**
 * Código de recomendación entre entidades (Sprint 5.25c, R-25): `REC-XXXXXX`, sin letras ni cifras que se confundan al dictarlos (0/O, 1/I). Lo genera la base de datos
 * (`korum_new_referral_code`). No es un secreto: quien lo comparte quiere que se use. Aquí solo hay reglas puras, que comparten el alta, los Ajustes y la portada.
 */

export const REFERRAL_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const BODY_LENGTH = 6;
const CODE = new RegExp(`^REC-[${REFERRAL_ALPHABET}]{${BODY_LENGTH}}$`);
/** Tope de lo que se admite escribir antes de normalizar: sobra para un código con espacios. */
export const REFERRAL_INPUT_MAX = 24;
/** Parámetro del enlace al alta. No es `ref`: una analítica futura no debe leerlo como el origen de la visita (lección del Sprint 5.25a). */
export const REFERRAL_PARAM = 'recomienda';

/**
 * Lo que escribe una persona, pasado a la forma del código: mayúsculas, sin espacios ni guiones de más, y con `REC-` aunque se escriba solo la parte final. `null` si
 * no puede ser un código.
 */
export function normalizeReferralCode(raw: string): string | null {
  const compact = raw.toUpperCase().replace(/[\s-]+/g, '');
  const body = compact.length === BODY_LENGTH ? compact : compact.startsWith('REC') ? compact.slice(3) : '';
  const code = `REC-${body}`;
  return CODE.test(code) ? code : null;
}

/** Ruta del alta con el código puesto; sin código, el alta sin más. */
export function referralSignupPath(code: string | null): string {
  return code ? `/registro-comunidad?${REFERRAL_PARAM}=${encodeURIComponent(code)}` : '/registro-comunidad';
}

/**
 * Campañas, eventos y ventas que se publicaron alguna vez: con una, la entidad ya no puede escribir quién la recomendó (R-25). La publicación marca
 * `quotaReservedAt`, que queda aunque después se cancele; un borrador, uno en revisión o uno descartado no cuentan.
 */
export const PUBLISHED_INITIATIVE_WHERE = { quotaReservedAt: { not: null } };
