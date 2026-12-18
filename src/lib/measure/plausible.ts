import { analyticsPath } from './analytics-path';

/**
 * Plausible por su API de eventos (Sprint 5.26, decisión 263), **sin cargar su script**: el navegador no ejecuta nada de un tercero y lo que sale de él es solo lo que aquí se
 * escribe (el nombre del evento, la ruta sin parámetros de una página pública y de dónde se llegó, solo su dominio). Sin `NEXT_PUBLIC_PLAUSIBLE_DOMAIN` (todavía no hay dominio
 * propio) no se envía nada. No pone cookies ni guarda nada en el navegador: Plausible calcula un código diario con la IP y el navegador de la petición y no lo conserva.
 */

/** Los eventos de EXPERIENCIA §9 que se mandan a Plausible: sin propiedades, nunca con importes, emails ni nombres. */
export const PLAUSIBLE_EVENTS = ['checkout_open', 'payment_success', 'share_click', 'idea_signed'] as const;
export type PlausibleEventName = (typeof PLAUSIBLE_EVENTS)[number] | 'pageview';

export const PLAUSIBLE_ENDPOINT = 'https://plausible.io/api/event';

export interface PlausiblePayload {
  name: PlausibleEventName;
  url: string;
  domain: string;
  referrer?: string;
}

/** Lo que se envía de un evento, o `null` si la página no se puede contar o no hay dominio configurado. `referrer` se reduce a su origen: ningún parámetro de otra web llega a Plausible. */
export function plausiblePayload(domain: string | undefined, name: PlausibleEventName, pathname: string, origin: string, referrer = ''): PlausiblePayload | null {
  if (!domain || domain.trim() === '') return null;
  const path = analyticsPath(pathname);
  if (path === null) return null;
  let from: string | undefined;
  try {
    const parsed = referrer ? new URL(referrer) : null;
    if (parsed && parsed.origin !== origin && /^https?:$/.test(parsed.protocol)) from = parsed.origin;
  } catch {
    from = undefined;
  }
  return { name, url: `${origin}${path}`, domain: domain.trim(), ...(from ? { referrer: from } : {}) };
}

/** Envía un evento a Plausible desde el navegador. `path` es la página a la que se atribuye (no tiene por qué ser la actual: el pago se cuenta en la ficha, no en su vuelta con enlace firmado). */
export function sendPlausible(name: PlausibleEventName, path: string): void {
  const payload = plausiblePayload(process.env.NEXT_PUBLIC_PLAUSIBLE_DOMAIN, name, path, window.location.origin, document.referrer);
  if (!payload) return;
  // `text/plain` evita la comprobación previa del navegador entre dominios; Plausible lee el cuerpo igual. Un fallo de red no molesta a nadie.
  void fetch(PLAUSIBLE_ENDPOINT, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(payload), keepalive: true, credentials: 'omit', referrerPolicy: 'no-referrer' }).catch(() => undefined);
}

/** ¿Está Plausible conectado en esta compilación? (La consola lo enseña.) */
export const plausibleConfiguredDomain = (): string | null => {
  const value = process.env.NEXT_PUBLIC_PLAUSIBLE_DOMAIN?.trim();
  return value ? value : null;
};
