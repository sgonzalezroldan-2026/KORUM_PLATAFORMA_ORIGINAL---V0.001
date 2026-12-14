'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';

/** Cuánto se espera sin cambios antes de leer el resumen: así no se anuncia con cada tecla (Sprint 5.24b, P26). */
const QUIET_MS = 900;
const SHOWN_MS = 5_000;

/**
 * Lee a quien usa un lector de pantalla el contenido que acaba de cambiar (un total, un resumen) **cuando se deja de teclear**, en lugar de con cada cambio.
 * El contenido visible no lleva `aria-live`; el aviso sale en una región aparte, que se vacía después para que no quede repetido en la página.
 */
export function DebouncedStatus({ children }: { children: ReactNode }) {
  const content = useRef<HTMLDivElement>(null);
  const previous = useRef<string | null>(null);
  const [announced, setAnnounced] = useState('');

  useEffect(() => {
    const text = Array.from(content.current?.querySelectorAll('p') ?? [], (node) => node.textContent ?? '').join(' ').trim();
    // La primera vez no se anuncia nada: solo lo que cambia mientras se rellena.
    if (previous.current === null) {
      previous.current = text;
      return;
    }
    if (text === previous.current) return;
    const timer = window.setTimeout(() => {
      previous.current = text;
      setAnnounced(text);
    }, QUIET_MS);
    return () => window.clearTimeout(timer);
  });

  useEffect(() => {
    if (announced === '') return;
    const timer = window.setTimeout(() => setAnnounced(''), SHOWN_MS);
    return () => window.clearTimeout(timer);
  }, [announced]);

  // Una sola caja por fuera: así el margen que le ponga su contenedor (`space-y-*`) se aplica.
  return (
    <div>
      <div ref={content}>{children}</div>
      <p role="status" className="sr-only">
        {announced}
      </p>
    </div>
  );
}
