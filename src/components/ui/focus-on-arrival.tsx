'use client';

import { useEffect } from 'react';

/**
 * Da el foco a un título al llegar a una página de resultado, como la vuelta de un pago desde PAYCOMET (N109, WCAG 2.4.3): sin él, el foco se queda en la
 * página y el lector de pantalla no anuncia qué ha pasado. El destino lleva `tabIndex={-1}`. No pinta nada.
 */
export function FocusOnArrival({ targetId }: { targetId: string }) {
  useEffect(() => {
    document.getElementById(targetId)?.focus();
  }, [targetId]);
  return null;
}
