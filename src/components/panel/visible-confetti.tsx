'use client';

import { useEffect, useRef, useState } from 'react';
import { Confetti } from '@/components/checkout/checkout-celebration';

/**
 * Confeti que cae cuando el momento de celebración entra en pantalla (Sprint 5.18a, revisión de experiencia): en el panel la celebración de una medalla va
 * debajo de la cabecera de gestión y, en móvil, a un par de pantallas; con el confeti al cargar caería sobre la cabecera mientras el mensaje sigue fuera de la
 * vista. Cae una sola vez y, como siempre, solo con movimiento permitido. Sin `IntersectionObserver` (navegadores muy antiguos), cae al cargar.
 */
export function VisibleConfetti() {
  const marker = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const node = marker.current;
    if (!node) return;
    if (typeof IntersectionObserver === 'undefined') {
      const frame = window.requestAnimationFrame(() => setVisible(true));
      return () => window.cancelAnimationFrame(frame);
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        setVisible(true);
        observer.disconnect();
      },
      { threshold: 0.5 }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  return (
    <>
      <span ref={marker} aria-hidden="true" className="block h-px w-px" data-testid="medal-confetti-marker" />
      {visible ? <Confetti /> : null}
    </>
  );
}
