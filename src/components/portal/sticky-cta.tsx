'use client';

import type { ReactNode } from 'react';
import { useEffect, useState } from 'react';
import { Link } from '@/i18n/navigation';

/**
 * Botón «Aportar» fijo abajo en el móvil (Sprint 5.25a, R-01): aparece siempre que el botón principal de la ficha (`watchId`) no se ve, ya
 * sea porque se bajó más allá o porque aún queda por debajo de la pantalla (una portada con imagen o un móvil bajo), y desaparece en cuanto se ve, así que
 * nunca hay dos a la vez. No existe en escritorio (`lg`), ni en pantallas muy bajas, donde taparía lo que se está leyendo (la
 * barra del pago tiene la misma condición, SESIÓN Q1). Mientras se ve, la página deja sitio abajo para que nada enfocado quede debajo (WCAG 2.4.11).
 */
export function StickyCta({ watchId, href, children }: { watchId: string; href: string; children: ReactNode }) {
  const [shown, setShown] = useState(false);

  useEffect(() => {
    const target = document.getElementById(watchId);
    if (!target || typeof IntersectionObserver !== 'function') return;
    const observer = new IntersectionObserver(([entry]) => setShown(entry ? !entry.isIntersecting : false));
    observer.observe(target);
    return () => observer.disconnect();
  }, [watchId]);

  useEffect(() => {
    if (!shown) return;
    const root = document.documentElement;
    const previous = root.style.scrollPaddingBottom;
    root.style.scrollPaddingBottom = '6rem';
    return () => {
      root.style.scrollPaddingBottom = previous;
    };
  }, [shown]);

  return (
    <div
      className={
        shown
          ? 'fixed inset-x-0 bottom-0 z-30 hidden border-t border-patio-rule bg-white/95 px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3 shadow-[0_-10px_16px_-14px_rgb(16_31_56/0.45)] backdrop-blur-sm max-lg:[@media(min-height:520px)]:block'
          : 'hidden'
      }
      data-testid="detail-cta-sticky-bar"
    >
      <Link href={href} prefetch={false} className="tactile-btn w-full rounded-2xl! py-3.5! font-joy text-base" data-testid="detail-cta-sticky">
        {children}
      </Link>
    </div>
  );
}
