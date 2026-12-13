import { currentRequestId } from './request-id';

/**
 * Registro del servidor (Sprint 5.11a, P18): cada línea lleva delante el identificador de la petición (`[req …]`), el mismo de la auditoría y de Sentry, para
 * seguir una operación de punta a punta. Fuera de una petición (tareas lanzadas desde un script, semilla) va sin él. Como hasta ahora, nunca datos de
 * personas: solo claves técnicas y el error.
 */
export async function logServerError(message: string, ...details: unknown[]): Promise<void> {
  const requestId = await currentRequestId();
  console.error(requestId ? `[req ${requestId}] ${message}` : message, ...details);
}

/**
 * Aviso con el mismo prefijo, para lo que una persona debe poder encontrar después en el registro aunque no sea un fallo (p. ej. la cabeza de la cadena de la
 * auditoría tras la conciliación: queda fuera de la base de datos). Va por `console.warn`, el único nivel además del error que admite el código del servidor.
 */
export async function logServerNotice(message: string): Promise<void> {
  const requestId = await currentRequestId();
  console.warn(requestId ? `[req ${requestId}] ${message}` : message);
}
