'use client';

import { LoadingRegion, Skeleton, SkeletonText } from '@/components/ui/skeleton';

/** Esqueleto de la bandeja de campañas al 0 % por revisar: titular y tarjetas. Componente de cliente: no recibe `params`. */
export default function AdminExemptReviewsLoading() {
  return (
    <LoadingRegion className="mx-auto flex max-w-5xl flex-col gap-6 px-4 py-8">
      <Skeleton className="h-9 w-1/2" />
      <SkeletonText lines={2} />
      {Array.from({ length: 3 }, (_, index) => (
        <Skeleton key={index} className="h-48 w-full rounded-2xl" />
      ))}
    </LoadingRegion>
  );
}
