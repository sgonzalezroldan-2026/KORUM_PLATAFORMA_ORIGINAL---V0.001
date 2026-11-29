/**
 * Formato de la fecha y hora de cierre de una iniciativa (Sprint 5.17b, decisión 79): la hora se enseña siempre junto a la fecha, con la hora de España y en el idioma
 * de cada persona (ficha, tarjeta, pago, Estudio y panel; los emails usan el mismo con `formatDateTime`).
 */
export const CLOSING_FORMAT = { dateStyle: 'long', timeStyle: 'short', timeZone: 'Europe/Madrid' } as const;

/** Solo la hora (p. ej., la de cierre de los pagos, 20 minutos antes). */
export const CLOSING_TIME_FORMAT = { timeStyle: 'short', timeZone: 'Europe/Madrid' } as const;
