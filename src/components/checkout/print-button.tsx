'use client';

import { Icon } from '@/components/ui/icon';

/** Botón «Imprimir o guardar en PDF» de un documento. No sale al imprimir. */
export function PrintButton({ label }: { label: string }) {
  return (
    <button type="button" onClick={() => window.print()} className="korum-btn-navy w-full print:hidden">
      <Icon name="printer" />
      {label}
    </button>
  );
}
