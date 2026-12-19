'use client';

import { LoadingRegion, Skeleton, SkeletonText } from '@/components/ui/skeleton';

/**
 * Esqueleto con la forma de la ficha (propuesta C, Sprint 5.28): el bloque marino de arriba, con el título, el anillo y el botón, y las tarjetas blancas debajo.
 * Componente de cliente: no recibe `params`. Ocupa al menos el alto de la pantalla: más corto, el pie de página asomaba y bajaba de golpe al llegar la ficha
 * (CLS de 0,275 en la página del pago, SESIÓN Q1).
 */
export default function InitiativeLoading() {
  return (
    <LoadingRegion className="flex min-h-dvh flex-col gap-6">
      <div className="-mx-4 -mt-6 space-y-4 bg-varsity-navy px-4 pt-3 pb-6 md:mx-0 md:mt-0 md:rounded-[var(--radius-card)] md:px-8 md:py-6">
        <Skeleton className="h-11 w-56 bg-white/15!" />
        <Skeleton className="h-7 w-40 bg-white/15!" />
        <Skeleton className="h-16 w-full bg-white/15!" />
        <div className="flex items-center gap-5">
          <Skeleton className="size-[124px] rounded-full bg-white/15!" />
          <div className="flex-1 space-y-2">
            <Skeleton className="h-8 w-3/4 bg-white/15!" />
            <Skeleton className="h-4 w-1/2 bg-white/15!" />
          </div>
        </div>
        <Skeleton className="h-13 w-full bg-white/15!" />
      </div>
      <div className="mobile-stack grid gap-6 lg:grid-cols-12">
        <div className="korum-card space-y-4 lg:col-span-7">
          <Skeleton className="h-7 w-1/2" />
          <SkeletonText lines={4} />
        </div>
        <div className="korum-card space-y-3 lg:col-span-5">
          <Skeleton className="h-5 w-2/3" />
          <SkeletonText lines={3} />
        </div>
      </div>
    </LoadingRegion>
  );
}
