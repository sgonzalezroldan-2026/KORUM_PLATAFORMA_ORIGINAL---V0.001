/**
 * Error del Estudio de edición (Sprint 4.3): el motivo cerrado que la pantalla traduce, el detalle y la campaña si el borrador ya se guardó. Separado de
 * `studio.service.ts` para que cada módulo quede por debajo de las 300 líneas (Regla 04 §3); el servicio lo vuelve a exportar.
 */

export type StudioErrorReason = 'INVALID_INPUT' | 'PROBLEMS' | 'BLOCKED' | 'NOT_EDITABLE' | 'STALE_BOARD' | 'QUOTA' | 'NOT_PUBLISHABLE' | 'TOO_MANY_DRAFTS' | 'SEMANTIC_LOCK' | 'IN_REVIEW' | 'TARIFF_CHANGED';

export class StudioError extends Error {
  constructor(
    readonly reason: StudioErrorReason,
    /** Los motivos concretos (`SaveProblem` o `PublishBlocker`) o los campos no válidos. */
    readonly detail: readonly string[] = [],
    /** Identificador de la campaña si el borrador se guardó antes de fallar la publicación. */
    readonly initiativeId?: number
  ) {
    super(`Estudio: ${reason}${detail.length ? ` (${detail.join(', ')})` : ''}.`);
    this.name = 'StudioError';
  }
}
