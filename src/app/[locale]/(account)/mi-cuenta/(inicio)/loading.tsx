'use client';

import { LoadingRegion, Skeleton, SkeletonText } from '@/components/ui/skeleton';

/** Esqueleto de *Mi cuenta*: título y bloques apilados. Componente de cliente: no recibe `params`. En el grupo `(inicio)` para que las hojas de los certificados no lo hereden (su 404 debe salir antes de enviar nada). */
export default function AccountLoading() {
  return (
    <LoadingRegion className="flex flex-col gap-6">
      <div className="-mx-4 -mt-6 space-y-3 bg-varsity-navy px-4 pt-6 pb-5 md:mx-0 md:mt-0 md:rounded-[var(--radius-card)] md:px-8">
        <Skeleton className="h-3 w-32 bg-white/15!" />
        <Skeleton className="h-8 w-56 bg-white/15!" />
        <Skeleton className="h-4 w-3/4 bg-white/15!" />
      </div>
      <Skeleton className="h-11 w-full rounded-[var(--radius-control)]" />
      {[0, 1, 2].map((item) => (
        <div key={item} className="space-y-3 korum-card p-5">
          <Skeleton className="h-6 w-1/2" />
          <SkeletonText lines={3} />
        </div>
      ))}
    </LoadingRegion>
  );
}
