/**
 * Fecha y hora cortas (p. ej., «14 dic 2026, 10:30») en el idioma de cada persona, siempre en la hora de España: el servidor puede estar en UTC y una hora de
 * diferencia en un plazo o en una alerta confunde. La usan el panel, la consola y *Mi cuenta*.
 */
export const MADRID_DATE_TIME = { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Madrid' } as const;
