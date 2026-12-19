'use client';

import { LoadingRegion, Skeleton, SkeletonText } from '@/components/ui/skeleton';

/** Esqueleto de Mi Hucha: título, formulario de alta y tarjetas de las aportaciones. Componente de cliente: no recibe `params`. */
export default function HuchaLoading() {
  return (
    <LoadingRegion className="flex flex-col gap-6">
      <div className="-mx-4 -mt-6 space-y-3 bg-varsity-navy px-4 pt-6 pb-5 md:mx-0 md:mt-0 md:rounded-[var(--radius-card)] md:px-8">
        <Skeleton className="h-3 w-32 bg-white/15!" />
        <Skeleton className="h-8 w-56 bg-white/15!" />
        <Skeleton className="h-4 w-3/4 bg-white/15!" />
      </div>
      {[0, 1].map((item) => (
        <div key={item} className="space-y-3 korum-card p-5">
          <Skeleton className="h-6 w-1/2" />
          <SkeletonText lines={4} />
        </div>
      ))}
    </LoadingRegion>
  );
}
