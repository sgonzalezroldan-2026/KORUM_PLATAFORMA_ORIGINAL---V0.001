import { MAX_RECORDS_PER_SUBMISSION } from './registro';

/**
 * Control de flujo de la remisión a la AEAT (Sprint 5.23, decisión 247; art. 16.2 de la Orden HAC/1177/2024): tras cada envío se espera el tiempo que dice
 * su respuesta (`TiempoEsperaEnvio`, 60 s al empezar) o hasta reunir 1.000 registros, lo que llegue antes. Si la AEAT no atiende (caída, error de red,
 * respuesta perdida o envío rechazado entero), se reintenta solo, cada vez más espaciado (1, 2, 4… minutos, hasta una hora), y a partir de
 * `FAILING_ALERT_AFTER` fallos seguidos la consola lo avisa. Funciones puras.
 */

export const DEFAULT_WAIT_SECONDS = 60;
export const MAX_BACKOFF_SECONDS = 3600;
/** Fallos seguidos a partir de los que la consola avisa de una caída persistente. Un envío rechazado entero avisa al primero: no se arregla solo. */
export const FAILING_ALERT_AFTER = 3;
/** Un envío sin respuesta más tiempo que esto se da por cortado (el proceso terminó en mitad de él): sus registros se consultan. */
export const IN_FLIGHT_MS = 10 * 60_000;

export type SubmissionOutcome = 'CORRECT' | 'PARTIALLY_CORRECT' | 'INCORRECT' | 'REJECTED_ENVELOPE' | 'UNAVAILABLE' | 'UNKNOWN';

export interface SubmissionSnapshot {
  sentAt: Date;
  respondedAt: Date | null;
  outcome: SubmissionOutcome | null;
  waitSeconds: number | null;
}

/** La AEAT atendió el envío (aunque rechazara algún registro): el servicio funciona. */
export const isServed = (outcome: SubmissionOutcome | null): boolean => outcome === 'CORRECT' || outcome === 'PARTIALLY_CORRECT' || outcome === 'INCORRECT';

/** Fallos seguidos al final de la lista (de la más reciente a la más antigua), hasta el último envío atendido. */
export function failureStreak(recentFirst: readonly SubmissionSnapshot[]): number {
  let streak = 0;
  for (const submission of recentFirst) {
    if (submission.respondedAt === null) continue;
    if (isServed(submission.outcome)) break;
    streak += 1;
  }
  return streak;
}

export const backoffSeconds = (failures: number): number => Math.min(DEFAULT_WAIT_SECONDS * 2 ** Math.max(0, failures - 1), MAX_BACKOFF_SECONDS);

/**
 * Cuándo puede salir el siguiente envío, o `null` si ya. `recentFirst` son los últimos envíos, del más reciente al más antiguo (con unos pocos basta para
 * contar los fallos seguidos). Un envío en curso cuenta como recién hecho.
 */
export function nextSubmissionAt(recentFirst: readonly SubmissionSnapshot[], pendingRecords: number, now: Date): Date | null {
  const last = recentFirst[0];
  if (!last) return null;
  if (last.respondedAt === null && now.getTime() - last.sentAt.getTime() < IN_FLIGHT_MS) return new Date(last.sentAt.getTime() + IN_FLIGHT_MS);
  const reference = last.respondedAt ?? new Date(last.sentAt.getTime() + IN_FLIGHT_MS);
  const failures = failureStreak(recentFirst);
  if (failures === 0) {
    // Con 1.000 registros esperando no hace falta esperar más (la otra mitad de la regla de la AEAT).
    if (pendingRecords >= MAX_RECORDS_PER_SUBMISSION) return null;
    const at = new Date(reference.getTime() + (last.waitSeconds ?? DEFAULT_WAIT_SECONDS) * 1000);
    return at > now ? at : null;
  }
  const at = new Date(reference.getTime() + Math.max(backoffSeconds(failures), last.waitSeconds ?? 0) * 1000);
  return at > now ? at : null;
}
