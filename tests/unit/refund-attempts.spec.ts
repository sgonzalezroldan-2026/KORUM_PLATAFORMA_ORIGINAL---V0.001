import { describe, expect, it } from 'vitest';
import { MAX_REFUND_ATTEMPTS, REFUND_RETRY_BASE_MS, refundRetryExhausted, refundRetryWaiting } from '@/core/jobs/refund-attempts';

/**
 * Reintentos de las devoluciones rechazadas por PAYCOMET (`MASS_REFUND` y lo que sobró de un pago de deuda desde el panel): la misma espera creciente desde los
 * 10 minutos de la tarea y el mismo número de intentos en los dos caminos.
 */

const at = new Date('2026-12-10T10:00:00.000Z');
const minutesAfter = (minutes: number) => new Date(at.getTime() + minutes * 60_000);

describe('reintentos de una devolución rechazada', () => {
  it('se agota al llegar al número máximo de intentos, no antes', () => {
    expect(refundRetryExhausted({ occurrences: MAX_REFUND_ATTEMPTS - 1 })).toBe(false);
    expect(refundRetryExhausted({ occurrences: MAX_REFUND_ATTEMPTS })).toBe(true);
  });

  it('tras el primer rechazo espera la base de 10 minutos', () => {
    expect(REFUND_RETRY_BASE_MS).toBe(10 * 60_000);
    expect(refundRetryWaiting({ occurrences: 1, lastSeenAt: at }, minutesAfter(9))).toBe(true);
    expect(refundRetryWaiting({ occurrences: 1, lastSeenAt: at }, minutesAfter(10))).toBe(false);
  });

  it('la espera se dobla con cada rechazo', () => {
    expect(refundRetryWaiting({ occurrences: 2, lastSeenAt: at }, minutesAfter(19))).toBe(true);
    expect(refundRetryWaiting({ occurrences: 2, lastSeenAt: at }, minutesAfter(20))).toBe(false);
  });

  it('una alerta sin rechazos contados espera como la de uno', () => {
    expect(refundRetryWaiting({ occurrences: 0, lastSeenAt: at }, minutesAfter(9))).toBe(true);
  });
});
