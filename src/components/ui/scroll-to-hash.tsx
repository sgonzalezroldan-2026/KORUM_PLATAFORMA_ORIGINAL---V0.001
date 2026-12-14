'use client';

import { useEffect } from 'react';

/**
 * Al abrir una dirección con ancla (`…#support`) con la página aún cargando, el navegador busca el elemento antes de que exista y se queda arriba (Sprint 5.24b,
 * N151). Puesto junto al bloque, baja hasta él en cuanto aparece.
 */
export function ScrollToHash({ targetId }: { targetId: string }) {
  useEffect(() => {
    if (window.location.hash !== `#${targetId}`) return;
    document.getElementById(targetId)?.scrollIntoView?.({ block: 'start' });
  }, [targetId]);
  return null;
}
