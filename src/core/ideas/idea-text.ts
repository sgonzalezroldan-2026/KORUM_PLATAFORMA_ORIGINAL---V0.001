/**
 * Límites y limpieza del texto de una idea (Sprint 3.6), sin dependencias: los usan el formulario de proponer una idea (navegador) y el servidor.
 * Aparte de `idea-rules.ts`, que usa `zod` y `node:crypto`, para que el buzón de las familias no los descargue (SESIÓN Q1); `idea-rules.ts` lo reexporta.
 */

export const IDEA_TITLE_MAX = 90;
export const IDEA_DESCRIPTION_MAX = 600;
export const IDEA_TITLE_MIN = 8;
export const IDEA_DESCRIPTION_MIN = 20;
/** Una persona no puede inundar el buzón: ideas propuestas al día en una misma entidad, y a la vez pendientes de revisión o de firmas. */
export const IDEAS_PER_PERSON_PER_DAY = 3;
export const IDEAS_OPEN_PER_PERSON = 5;

/** Caracteres de control y de formato (invisibles, de dirección de texto) fuera: no hay texto oculto ni títulos que se lean al revés. */
const INVISIBLE = /[\p{Cc}\p{Cf}ᅟᅠㅤﾠ︀-️]/gu;
/** Marcas combinantes en cadena («zalgo»): más de dos seguidas no se escriben en ningún idioma. */
const STACKED_MARKS = /\p{M}{3,}/gu;

export function cleanIdeaText(raw: string): string {
  return raw
    .normalize('NFC')
    .replace(INVISIBLE, ' ')
    .replace(STACKED_MARKS, (run) => run.slice(0, 2))
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, ' ')
    .trim();
}
