/**
 * Compromiso de confidencialidad y revisión de accesos de la consola del Super-Admin (decisión 94, `L-059`).
 *
 * - **Compromiso:** quien entra en la consola lo acepta antes de ver nada (la primera vez, nada más aceptar su invitación; quien ya tenía acceso, al entrar después
 *   de este sprint). Se guarda la versión y la fecha en su cuenta. Una versión nueva del texto se vuelve a pedir a todo el equipo.
 * - **Revisión:** cada 6 meses alguien del equipo revisa la lista de personas con acceso (con su último acceso y si han aceptado el compromiso) y lo deja anotado;
 *   mientras toca, la consola lo recuerda arriba.
 *
 * El texto vive en los catálogos de idiomas (`admin.confidentiality`); si cambia su contenido, se sube aquí la versión.
 */

export const CONSOLE_CONFIDENTIALITY_VERSION = '2026-11-21';

/** Cada cuánto se revisa quién tiene acceso: 6 meses (182 días). */
export const ACCESS_REVIEW_INTERVAL_DAYS = 182;

const DAY_MS = 86_400_000;

export function hasAcceptedConfidentiality(user: { consoleConfidentialityVersion: string | null }): boolean {
  return user.consoleConfidentialityVersion === CONSOLE_CONFIDENTIALITY_VERSION;
}

/** Cuándo toca la próxima revisión: 6 meses después de la última; si nunca se ha hecho, ya. */
export function nextAccessReviewAt(lastReviewedAt: Date | null): Date | null {
  return lastReviewedAt ? new Date(lastReviewedAt.getTime() + ACCESS_REVIEW_INTERVAL_DAYS * DAY_MS) : null;
}

export function accessReviewDue(lastReviewedAt: Date | null, now: Date): boolean {
  const next = nextAccessReviewAt(lastReviewedAt);
  return next === null || next.getTime() <= now.getTime();
}
