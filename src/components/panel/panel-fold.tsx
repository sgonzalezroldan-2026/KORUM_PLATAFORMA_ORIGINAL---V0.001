import type { ReactNode } from 'react';
import { Icon } from '@/components/ui/icon';
import { PanelFoldAnchor } from './panel-fold-anchor';

/**
 * Lo poco usado de «Hoy», plegado (propuesta C, Sprint 5.28, entrega 4; Regla 03 §0): cupos del curso, medallas y Modelo 182. Un `<details>` nativo
 * (abre y cierra sin JavaScript) en una tarjeta blanca con el filo marino a la izquierda, el título y, si lo hay, una línea que dice qué hay dentro. El
 * título del plegado es su `summary`; el contenido conserva su propio encabezado (oculto a la vista si repetiría el título). Con `anchor`, el plegado
 * se abre solo cuando se llega a esa ancla de dentro (`PanelFoldAnchor`).
 */
export function PanelFold({ testId, title, hint, anchor, children }: { testId: string; title: string; hint?: string; anchor?: string; children: ReactNode }) {
  return (
    <details className="korum-card group border-s-4 border-s-varsity-navy p-0" data-testid={testId}>
      <summary className="flex min-h-14 cursor-pointer list-none items-center justify-between gap-3 px-5 py-3 text-varsity-navy [&::-webkit-details-marker]:hidden">
        <span className="flex min-w-0 flex-col">
          <span className="font-corp font-extrabold">{title}</span>
          {hint ? <span className="text-sm text-ink-soft">{hint}</span> : null}
        </span>
        <Icon name="chevronDown" size={18} className="shrink-0 motion-safe:transition-transform group-open:rotate-180" />
      </summary>
      <div className="px-5 pb-5">{children}</div>
      {anchor ? <PanelFoldAnchor anchor={anchor} /> : null}
    </details>
  );
}
