'use client';

import { useEffect, useRef } from 'react';

/**
 * Abre su plegado (`PanelFold`) cuando se llega a un ancla que vive dentro (p. ej. `#modelo-182` desde el aviso de la baja; Sprint 5.28, entrega 4).
 * Un `<details>` cerrado esconde su contenido y el navegador no siempre lo abre solo: al cargar la página con esa almohadilla, al cambiarla y al
 * pulsar un enlace que lleva a ella en la misma página (la navegación de Next cambia la dirección sin avisar con `hashchange`), se abre y se lleva
 * la vista hasta el ancla.
 */
export function PanelFoldAnchor({ anchor }: { anchor: string }) {
  const marker = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const details = marker.current?.closest('details');
    if (!details) return;
    const reveal = () => {
      details.open = true;
      requestAnimationFrame(() => document.getElementById(anchor)?.scrollIntoView({ block: 'start' }));
    };
    if (window.location.hash === `#${anchor}`) reveal();
    const onHash = () => {
      if (window.location.hash === `#${anchor}`) reveal();
    };
    const onClick = (event: MouseEvent) => {
      const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
      if (!link) return;
      const url = new URL(link.getAttribute('href') ?? '', window.location.href);
      if (url.hash === `#${anchor}` && url.pathname === window.location.pathname) reveal();
    };
    window.addEventListener('hashchange', onHash);
    document.addEventListener('click', onClick, true);
    return () => {
      window.removeEventListener('hashchange', onHash);
      document.removeEventListener('click', onClick, true);
    };
  }, [anchor]);

  return <span ref={marker} hidden />;
}
