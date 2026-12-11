/**
 * Fechas en la hora de España (`Europe/Madrid`), sin dependencias: las usan el Estudio y, en el navegador, la calculadora de la portada (a través de las
 * reglas de exención). Viven aparte de `studio-draft.ts` para que la portada no descargue el validador de los borradores (`zod`, ~30 KB comprimidos;
 * SESIÓN Q1).
 */

const MADRID = 'Europe/Madrid';

/** Minutos que Madrid adelanta a UTC en un instante (60 en invierno, 120 en verano). */
function madridOffsetMinutes(at: Date): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: MADRID, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }).formatToParts(at);
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return (Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute')) - at.getTime()) / 60_000;
}

/** Instante en que acaba el día `AAAA-MM-DD` en España (23:59): una campaña cierra al final del día elegido, no a medianoche UTC. Devuelve `null` si la fecha no existe. */
export function endOfDayInMadrid(isoDate: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const guess = new Date(Date.UTC(year, month - 1, day, 23, 59, 0));
  if (guess.getUTCFullYear() !== year || guess.getUTCMonth() !== month - 1 || guess.getUTCDate() !== day) return null;
  return new Date(guess.getTime() - madridOffsetMinutes(guess) * 60_000);
}

/** Instante en que empieza el día `AAAA-MM-DD` en España (00:00, con el horario de ese momento: un día de cambio de hora no se desplaza). `null` si la fecha no existe. */
export function startOfDayInMadrid(isoDate: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const guess = new Date(Date.UTC(year, month - 1, day, 0, 0, 0));
  if (guess.getUTCFullYear() !== year || guess.getUTCMonth() !== month - 1 || guess.getUTCDate() !== day) return null;
  // El desfase se mide en un instante cercano al de la hora local buscada (medianoche local = UTC − desfase): se prueba con el de la víspera y el del propio día.
  const offsetBefore = madridOffsetMinutes(new Date(guess.getTime() - 3 * 3_600_000));
  const candidate = new Date(guess.getTime() - offsetBefore * 60_000);
  return madridOffsetMinutes(candidate) === offsetBefore ? candidate : new Date(guess.getTime() - madridOffsetMinutes(candidate) * 60_000);
}

/** Día `AAAA-MM-DD` de un instante según la hora de España (el campo de fecha del Estudio). */
export function madridIsoDate(at: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: MADRID, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(at);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** Cierre por defecto de una campaña nueva: `days` días después de hoy, en hora de España. */
export function defaultCloseOn(now: Date, days: number): string {
  return madridIsoDate(new Date(now.getTime() + days * 86_400_000));
}
