import clsx from 'clsx';

export interface ProgressBarProps {
  /** Entero de 0 a 100. */
  pct: number;
  /** El valor que se anuncia, si el relleno todavía va por detrás (la barra que sube al volver del pago). */
  ariaPct?: number;
  /** Nombre accesible: qué progreso es (el valor lo anuncia el propio `progressbar`). */
  label: string;
  size?: 'md' | 'lg';
  className?: string;
}

/**
 * Barra de progreso con semántica de `progressbar`. Un solo color en toda la aplicación (Sprint 5.28, elección del promotor del 2026-12-18): oro
 * sobre un carril arena; el verde queda para «hecho» y «verificado». El relleno es decorativo: el porcentaje y lo conseguido van siempre también en
 * texto a su lado. En alto contraste el carril lleva borde y el relleno toma el color del sistema.
 */
export function ProgressBar({ pct, ariaPct, label, size = 'md', className }: ProgressBarProps) {
  const clamp = (number: number) => Math.min(100, Math.max(0, Math.round(number)));
  const value = clamp(pct);
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={clamp(ariaPct ?? pct)}
      className={clsx('w-full overflow-hidden rounded-full bg-varsity-track forced-colors:border forced-colors:border-[CanvasText]', size === 'lg' ? 'h-3.5' : 'h-2.5', className)}
    >
      <div className="h-full rounded-full bg-varsity-gold motion-safe:transition-[width] motion-safe:duration-300 forced-colors:bg-[Highlight]" style={{ width: `${value}%` }} />
    </div>
  );
}
