import clsx from 'clsx';
import { ICONS, type IconName } from './icon-paths';

/**
 * Icono de línea del juego único de KORUM (Sprint 5.28). Siempre decorativo (`aria-hidden`): el nombre lo da el texto que lo acompaña, que nunca
 * se quita. Hereda el color del texto (`currentColor`), así que en alto contraste (`forced-colors`) toma el color del sistema. Sin hooks: sirve en
 * componentes de servidor y de cliente sin añadir JavaScript.
 */
export function Icon({ name, size = 18, strokeWidth = 1.75, className }: { name: IconName; size?: number; strokeWidth?: number; className?: string }) {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={clsx('block flex-none', className)}
      data-icon={name}
    >
      {ICONS[name].map((shape, index) => {
        if (shape.kind === 'path') return <path key={index} d={shape.d} />;
        if (shape.kind === 'circle') return <circle key={index} cx={shape.cx} cy={shape.cy} r={shape.r} />;
        return <rect key={index} x={shape.x} y={shape.y} width={shape.width} height={shape.height} rx={shape.rx} />;
      })}
    </svg>
  );
}
