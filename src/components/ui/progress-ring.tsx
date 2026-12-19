import clsx from 'clsx';

export interface ProgressRingProps {
  /** Entero de 0 a 100. */
  pct: number;
  /** Nombre accesible: qué progreso es (el valor lo anuncia el propio `progressbar`). */
  label: string;
  /** El porcentaje como se escribe en el idioma de la página («97 %», «97%»). */
  valueText: string;
  /** Diámetro en píxeles. */
  size?: number;
  className?: string;
}

/**
 * Anillo de progreso de la ficha (propuesta C, Sprint 5.28): la misma semántica que la barra (`progressbar` con su valor), oro sobre un carril claro y
 * pensado para ir sobre el bloque marino. El porcentaje va escrito en el centro y lo conseguido, en texto al lado. SVG de servidor, sin JavaScript. En alto
 * contraste el carril toma el color del texto y el arco el de resalte del sistema.
 */
export function ProgressRing({ pct, label, valueText, size = 124, className }: ProgressRingProps) {
  const value = Math.min(100, Math.max(0, Math.round(pct)));
  const stroke = Math.round(size * 0.1);
  const radius = (size - stroke) / 2;
  const circumference = 2 * Math.PI * radius;
  const center = size / 2;

  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={value}
      aria-valuetext={valueText}
      className={clsx('relative flex-none', className)}
      style={{ width: size, height: size }}
    >
      <svg aria-hidden="true" focusable="false" width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="block">
        <circle cx={center} cy={center} r={radius} fill="none" strokeWidth={stroke} className="stroke-white/15 forced-colors:stroke-[CanvasText]" />
        {value > 0 ? (
          <circle
            cx={center}
            cy={center}
            r={radius}
            fill="none"
            strokeWidth={stroke}
            strokeDasharray={`${((circumference * value) / 100).toFixed(1)} ${circumference.toFixed(1)}`}
            transform={`rotate(-90 ${center} ${center})`}
            className="stroke-varsity-gold forced-colors:stroke-[Highlight]"
          />
        ) : null}
      </svg>
      <span aria-hidden="true" className="absolute inset-0 flex items-center justify-center font-corp text-[1.75rem] font-extrabold text-white tabular-nums forced-colors:text-[CanvasText]">
        {valueText}
      </span>
    </div>
  );
}
