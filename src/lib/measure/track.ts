import type { ClientEvent } from '@/core/measure/funnel-rules';
import { sendPlausible, type PlausibleEventName } from './plausible';

/**
 * Aviso de un paso del recorrido al contador propio de KORUM (`POST /api/medicion`, Sprint 5.26, decisión 263). `sendBeacon` sobrevive a que la página se cierre justo
 * después (pagar, compartir) y no pone ni lee cookies. Lo recoge el servidor sin cookie ni identificador: solo suma 1 al total del día y de la iniciativa. Un fallo no
 * se nota ni se reintenta: es una medida, no una operación.
 */
export const MEASURE_ENDPOINT = '/api/medicion';

/** Envía el aviso con `sendBeacon` y, si no se puede, con `fetch`; nunca lanza ni espera. */
function sendMeasure(endpoint: string, body: string): void {
  try {
    if (typeof navigator.sendBeacon === 'function' && navigator.sendBeacon(endpoint, new Blob([body], { type: 'text/plain' }))) return;
  } catch {
    // Sin `sendBeacon` (o con la cola llena) se prueba con `fetch`.
  }
  void fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body, keepalive: true, credentials: 'omit' }).catch(() => undefined);
}

export function trackFunnel(event: ClientEvent, initiativeId: number, elapsedMs?: number): void {
  sendMeasure(MEASURE_ENDPOINT, JSON.stringify({ e: event, i: initiativeId, ...(elapsedMs === undefined ? {} : { ms: Math.round(elapsedMs) }) }));
}

/** Aviso de una pulsación de «Compartir este logro» en la portada de una entidad (Sprint 5.27b, decisión 269): solo su `slug`, sin decir qué hito. */
export const MILESTONE_SHARE_ENDPOINT = '/api/medicion/hito';

export function trackMilestoneShare(orgSlug: string): void {
  sendMeasure(MILESTONE_SHARE_ENDPOINT, JSON.stringify({ o: orgSlug }));
}

/** Cuenta en el contador propio y, si Plausible está conectado, también allí (ficha de la iniciativa a la que se atribuye). */
export function trackStep(event: ClientEvent, initiativeId: number, plausible: { name: PlausibleEventName; path: string } | null, elapsedMs?: number): void {
  trackFunnel(event, initiativeId, elapsedMs);
  if (plausible) sendPlausible(plausible.name, plausible.path);
}
