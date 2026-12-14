'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';

/** Varias conversaciones en la misma página piden los datos una sola vez por cada vuelta. */
let lastRefresh = 0;

/** Vuelve a pedir los datos de la página al volver a esta pestaña: en una conversación, así se ven las respuestas sin recargar (Sprint 5.24b, P26). */
export function RefreshOnReturn() {
  const router = useRouter();
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState !== 'visible' || Date.now() - lastRefresh < 1_000) return;
      lastRefresh = Date.now();
      router.refresh();
    };
    document.addEventListener('visibilitychange', refresh);
    return () => document.removeEventListener('visibilitychange', refresh);
  }, [router]);
  return null;
}
