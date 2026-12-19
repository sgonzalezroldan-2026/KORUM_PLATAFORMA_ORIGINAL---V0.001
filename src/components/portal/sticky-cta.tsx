'use client';

import type { ReactNode } from 'react';
import { useEffect, useState } from 'react';
import { Link } from '@/i18n/navigation';

/**
 * Botón «Aportar» fijo abajo en el móvil (Sprint 5.25a, R-01; propuesta C del Sprint 5.28): una barra marino con el filo de oro, la cifra que importa a quien va a
 * pagar (`summary`: lo recaudado de la meta o el precio) y el mismo botón que el de la ficha. Aparece siempre que el botón principal (`watchId`) no se ve, ya sea
 * porque se bajó más allá o porque aún queda por debajo de la pantalla, y desaparece en cuanto se ve, así que nunca hay dos a la vez. No existe en escritorio (`lg`),
 * ni en pantallas muy bajas, donde taparía lo que se está leyendo (la barra del pago tiene la misma condición, SESIÓN Q1). Mientras se ve, la página deja sitio
 * abajo para que nada enfocado quede debajo (WCAG 2.4.11).
 */
export function StickyCta({ watchId, href, summary, children }: { watchId: string; href: string; summary?: ReactNode; children: ReactNode }) {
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
    root.style.scrollPaddingBottom = '7rem';
    return () => {
      root.style.scrollPaddingBottom = previous;
    };
  }, [shown]);

  return (
    <div
      className={
        shown
          ? 'fixed inset-x-0 bottom-0 z-30 hidden items-center gap-3 border-t-[3px] border-varsity-gold bg-varsity-navy px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-3 max-lg:[@media(min-height:520px)]:flex'
          : 'hidden'
      }
      data-testid="detail-cta-sticky-bar"
    >
      {/* La cifra solo cabe junto al botón desde 400 px: más estrecho, la barra lleva solo el botón, a todo el ancho. */}
      {summary ? <p className="hidden min-w-0 flex-1 text-sm leading-tight text-slate-300 tabular-nums min-[400px]:block">{summary}</p> : null}
      <Link href={href} prefetch={false} className={`tactile-btn flex-1 gap-2 py-3! text-base ${summary ? 'min-[400px]:flex-none' : ''}`} data-testid="detail-cta-sticky">
        {children}
      </Link>
    </div>
  );
}
