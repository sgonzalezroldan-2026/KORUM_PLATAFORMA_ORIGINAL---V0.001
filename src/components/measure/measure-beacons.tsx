'use client';

import { usePathname } from 'next/navigation';
import { useEffect, useRef } from 'react';
import type { ClientEvent } from '@/core/measure/funnel-rules';
import { plausibleConfiguredDomain, sendPlausible, type PlausibleEventName } from '@/lib/measure/plausible';
import { trackStep } from '@/lib/measure/track';

/**
 * Piezas invisibles de la medición (Sprint 5.26, decisión 263). No pintan nada, no ponen cookies y no guardan nada en el navegador: cada carga de página cuenta una vez
 * (recargar suma otra, porque recordar que ya se contó exigiría guardar algo en el dispositivo).
 */

/** Cuenta un paso del recorrido de una iniciativa al cargarse la página (la visita a su ficha). */
export function FunnelBeacon({ event, initiativeId, plausible = null }: { event: ClientEvent; initiativeId: number; plausible?: { name: PlausibleEventName; path: string } | null }) {
  const sent = useRef(false);
  useEffect(() => {
    // El modo estricto de React monta dos veces en desarrollo: un solo aviso por carga.
    if (sent.current) return;
    sent.current = true;
    trackStep(event, initiativeId, plausible);
  }, [event, initiativeId, plausible]);
  return null;
}

/** Cada página pública que se abre, a Plausible, con su ruta sin parámetros (`analyticsPath` deja fuera todo lo privado). Sin dominio configurado no hace nada. */
export function PlausiblePageviews() {
  const pathname = usePathname();
  const configured = plausibleConfiguredDomain() !== null;
  useEffect(() => {
    if (configured) sendPlausible('pageview', pathname);
  }, [configured, pathname]);
  return null;
}

/** Un solo evento a Plausible al cargarse (el pago confirmado, que se atribuye a la ficha y no a la vuelta con su enlace firmado). */
export function PlausibleEventBeacon({ name, path }: { name: PlausibleEventName; path: string }) {
  const sent = useRef(false);
  useEffect(() => {
    if (sent.current) return;
    sent.current = true;
    sendPlausible(name, path);
  }, [name, path]);
  return null;
}
