import clsx from 'clsx';
import { DelayedTooltip } from './delayed-tooltip';
import { Icon } from './icon';

export type StepState = 'done' | 'current' | 'pending';

export interface TrackStep {
  key: string;
  /** Nombre corto que se ve bajo o sobre el círculo («Recaudando»). */
  name: string;
  /** Lo que lee el lector de pantalla: número, nombre y estado («5. Recaudando (fase actual)»). */
  spoken: string;
  /** Ayuda del paso, con el retardo de la Regla 03 (también al enfocarlo con el teclado). */
  tip: string;
  state: StepState;
}

/**
 * Pista de pasos de la propuesta C (Sprint 5.28): círculos unidos por una línea, verdes los hechos, marino con anillo de oro el actual y blancos los
 * pendientes. Los nombres se ven siempre: en el móvil van alternos, uno debajo y otro encima de la pista, para que quepan también a 320 px (elección del
 * promotor, 2026-12-18); desde 640 px van todos debajo. El estado no depende del color: el actual lleva su número en negrita y `aria-current`, los
 * hechos una marca, y cada paso dice su estado al lector de pantalla. Sin hooks: sirve en servidor y en cliente.
 */
export function StepTrack({ steps, label, className }: { steps: readonly TrackStep[]; label: string; className?: string }) {
  return (
    <ol aria-label={label} className={clsx('korum-steps', className)} style={{ ['--steps' as string]: steps.length }}>
      {steps.map((step, index) => (
        <li key={step.key} data-state={step.state} aria-current={step.state === 'current' ? 'step' : undefined}>
          <DelayedTooltip content={step.tip}>
            <span tabIndex={0} className={clsx('korum-steps-dot', `korum-steps-dot-${step.state}`)}>
              <span className="sr-only">{step.spoken}</span>
              <span aria-hidden="true">{step.state === 'done' ? <Icon name="check" size={14} strokeWidth={3} /> : index + 1}</span>
            </span>
          </DelayedTooltip>
          <span aria-hidden="true" className="korum-steps-label">
            {step.name}
          </span>
        </li>
      ))}
    </ol>
  );
}
