/**
 * Cierre de los pagos de toda iniciativa (Sprint 5.17b, decisión 79): campaña, evento con entradas y venta de vales dejan de abrir pagos **20 minutos antes** de su
 * fecha y hora de cierre (`closesAt`). Así, la página de pago que se abre en el último momento caduca antes del cierre y ningún cobro llega con la iniciativa ya
 * cerrada. El plazo es un valor único: cambiarlo aquí lo cambia en el pago, las reservas, la ficha y los textos.
 *
 * Una campaña que la entidad cierra antes de tiempo (decisión 68) se cierra en el acto: su cierre efectivo es ese instante, sin los 20 minutos (no hay ningún pago
 * que esperar, y los que estaban en curso se devuelven enteros si se confirman después).
 */

export const PAYMENTS_CLOSE_MINUTES_BEFORE = 20;
const MINUTE_MS = 60_000;

/** Instante desde el que ya no se abre ningún pago nuevo. */
export function paymentsCloseAt(closesAt: Date): Date {
  return new Date(closesAt.getTime() - PAYMENTS_CLOSE_MINUTES_BEFORE * MINUTE_MS);
}

/** ¿Se puede empezar un pago ahora? Solo antes de los 20 minutos previos al cierre. */
export function paymentsOpen(closesAt: Date, now: Date): boolean {
  return now.getTime() < paymentsCloseAt(closesAt).getTime();
}

/** Para filtrar en la base: una iniciativa admite pagos ahora si su cierre es posterior a este instante (`closesAt > ahora + 20 min`). */
export function paymentsCloseAtFor(now: Date): Date {
  return new Date(now.getTime() + PAYMENTS_CLOSE_MINUTES_BEFORE * MINUTE_MS);
}

/** Cierre efectivo de una iniciativa: su fecha y hora o, si la entidad la cerró antes, ese instante. */
export function effectiveCloseAt(initiative: { closesAt: Date; closedEarlyAt?: Date | null }): Date {
  const early = initiative.closedEarlyAt ?? null;
  return early !== null && early.getTime() < initiative.closesAt.getTime() ? early : initiative.closesAt;
}

/**
 * ¿Llegó la confirmación del cobro después del cierre? Se mide con la hora del banco (la del aviso firmado): un aviso que tarda en llegar no castiga a quien pagó a
 * tiempo. El cobro confirmado tras el cierre se devuelve entero (decisión 68).
 */
export function confirmedAfterClose(initiative: { closesAt: Date; closedEarlyAt?: Date | null }, confirmedAt: Date): boolean {
  return confirmedAt.getTime() >= effectiveCloseAt(initiative).getTime();
}
