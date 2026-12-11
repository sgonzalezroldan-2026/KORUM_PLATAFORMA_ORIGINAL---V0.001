import { z } from 'zod';

/**
 * Domicilio fiscal de la entidad: la calle y el número que salen en la factura de KORUM a la entidad (decisión 183). El código postal, el municipio y la provincia ya
 * los tiene la entidad desde el alta; con estos datos forman la dirección completa. Funciones puras, para el formulario de alta, los ajustes del panel y el servidor:
 * el servidor siempre vuelve a aplicarlas.
 *
 * - De 5 a 200 caracteres (lo mismo que exige la base de datos), contados por caracteres y no por unidades de UTF-16.
 * - Los espacios y saltos de línea se reducen a un solo espacio; sin caracteres de control ni de dirección del texto, que sirven para disfrazar lo que se lee.
 * - Sin enlaces ni direcciones de email: el domicilio sale impreso en una factura firmada por KORUM (anti-suplantación). No se usa `LINK_LIKE` del alta, que
 *   también rechazaría «Avda.Diagonal 123»: aquí solo se vigilan los dominios habituales.
 */

export const FISCAL_ADDRESS_MIN = 5;
export const FISCAL_ADDRESS_MAX = 200;

const HIDDEN_CHARACTERS = /[\p{Cc}​-‏‪-‮⁦-⁩﻿]/u;
const LINK_OR_EMAIL = /https?:|www\.|@|\b[a-z0-9-]+\.(?:com|es|cat|org|net|eu|info|app|io|edu|gob|gal|eus)\b/i;

export type FiscalAddressProblem = 'TOO_SHORT' | 'TOO_LONG' | 'HIDDEN_CHARACTERS' | 'LINK_LIKE';

/** Normaliza lo escrito (espacios) y lo comprueba. Devuelve el domicilio limpio o el primer problema que tiene. */
export function checkFiscalAddress(raw: string): { ok: true; value: string } | { ok: false; problem: FiscalAddressProblem } {
  const value = raw.replace(/\s+/g, ' ').trim();
  if (HIDDEN_CHARACTERS.test(value)) return { ok: false, problem: 'HIDDEN_CHARACTERS' };
  const length = [...value].length;
  if (length < FISCAL_ADDRESS_MIN) return { ok: false, problem: 'TOO_SHORT' };
  if (length > FISCAL_ADDRESS_MAX) return { ok: false, problem: 'TOO_LONG' };
  if (LINK_OR_EMAIL.test(value)) return { ok: false, problem: 'LINK_LIKE' };
  return { ok: true, value };
}

/** Código postal, municipio y provincia de la entidad, como salen detrás de la calle en la factura: `08201 Sabadell, Barcelona`. */
export function fiscalPlaceOf(organization: { postalCode: string | null; city: string | null; province: string }): string {
  return [[organization.postalCode?.trim(), organization.city?.trim()].filter(Boolean).join(' '), organization.province.trim()].filter(Boolean).join(', ');
}

/** Domicilio fiscal completo de una entidad para su factura: calle y número, código postal, municipio y provincia. `null` sin calle. */
export function fiscalAddressOf(organization: { fiscalAddress: string | null; postalCode: string | null; city: string | null; province: string }): string | null {
  const street = organization.fiscalAddress?.trim();
  if (!street) return null;
  // El mismo formato que ven la entidad y el Super-Admin en pantalla.
  return [street, fiscalPlaceOf(organization)].filter(Boolean).join(', ');
}

/** Domicilio obligatorio (los ajustes y el envío del KYB): limpio y válido, o un error de Zod. */
export const fiscalAddressSchema = z.string().max(1000).transform((value, context) => {
  const result = checkFiscalAddress(value);
  if (!result.ok) {
    context.addIssue({ code: 'custom', message: result.problem });
    return z.NEVER;
  }
  return result.value;
});

/** Domicilio opcional (el alta): vacío o sin indicar es válido y se guarda sin domicilio; lo escrito se valida como el obligatorio. */
export const optionalFiscalAddressSchema = z
  .string()
  .max(1000)
  .optional()
  .transform((value, context) => {
    if (value === undefined || value.trim() === '') return '';
    const result = checkFiscalAddress(value);
    if (!result.ok) {
      context.addIssue({ code: 'custom', message: result.problem });
      return z.NEVER;
    }
    return result.value;
  });
