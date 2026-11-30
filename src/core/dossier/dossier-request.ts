import { DOSSIER_KINDS, type DossierKind } from './dossier-model';

/**
 * Qué expediente se pide y cómo viaja en la dirección web (separado de `dossier-model.ts` en el Sprint 5.19a2, Regla 04 §3). Funciones puras, sin base de datos.
 */

/** Nombres de los tipos en la dirección (en castellano, como el resto de los filtros del visor). */
export const DOSSIER_KIND_SLUGS: Record<DossierKind, string> = { contribution: 'aportacion', initiative: 'campana', payout: 'liquidacion' };
export const DOSSIER_QUERY_KEYS = { kind: 'expediente', ref: 'ref' } as const;

const KIND_BY_SLUG = new Map<string, DossierKind>(DOSSIER_KINDS.map((kind) => [DOSSIER_KIND_SLUGS[kind], kind]));
const MAX_INT = 2_147_483_647;
/** Pedido de Paycomet tal como lo genera la aplicación: letras, números y guiones. */
const ORDER_PATTERN = /^[A-Za-z0-9_-]{6,40}$/;

export type DossierRef = { by: 'id'; id: number } | { by: 'order'; order: string };
export interface DossierRequest {
  kind: DossierKind;
  ref: DossierRef;
}

const positiveInt = (text: string): number | null => {
  if (!/^[1-9]\d{0,9}$/.test(text)) return null;
  const value = Number(text);
  return value <= MAX_INT ? value : null;
};

type Raw = Record<string, string | string[] | undefined>;
const first = (raw: Raw, key: string): string => {
  const value = raw[key];
  return (Array.isArray(value) ? value[0] : value)?.trim() ?? '';
};

/** Lo que la persona escribió en el selector, para devolvérselo si no se encuentra: no tiene que reescribirlo. Solo texto corto y sin caracteres raros. */
export function dossierTyped(raw: Raw): { kindSlug: string | null; ref: string } {
  const [slug = ''] = first(raw, DOSSIER_QUERY_KEYS.kind).split(':', 2);
  const ref = first(raw, DOSSIER_QUERY_KEYS.ref);
  return { kindSlug: KIND_BY_SLUG.has(slug) ? slug : null, ref: /^[\p{L}\p{N} ._-]{1,40}$/u.test(ref) ? ref : '' };
}

/**
 * Lee qué expediente se pide: `expediente=campana&ref=12` (la consola escribe el número) o `expediente=campana:12` (el panel lo elige de una lista). Una
 * aportación también se puede pedir por su pedido de Paycomet, que es lo que trae un contracargo. `null` si no se pide ninguno; `'invalid'` si se pide mal.
 */
export function parseDossierRequest(raw: Raw): DossierRequest | 'invalid' | null {
  const value = first(raw, DOSSIER_QUERY_KEYS.kind);
  if (!value) return null;
  const [slug = '', inline] = value.split(':', 2);
  const kind = KIND_BY_SLUG.get(slug);
  const refText = inline ?? first(raw, DOSSIER_QUERY_KEYS.ref);
  if (!kind || !refText || refText.length > 40) return 'invalid';
  const id = positiveInt(refText);
  if (id !== null) return { kind, ref: { by: 'id', id } };
  return kind === 'contribution' && ORDER_PATTERN.test(refText) ? { kind, ref: { by: 'order', order: refText } } : 'invalid';
}
