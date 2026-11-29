/**
 * Último día en que vale algo (`AAAA-MM-DD`, en España) con la fecha larga del idioma: «1 de diciembre de 2026». Se formatea a mediodía UTC, que cae en el mismo día
 * en España con cualquier horario (Sprint 5.18a2: la fecha de cada parte de la exención en el panel y en el Estudio).
 */
const DATE_LOCALE: Record<'es' | 'ca' | 'en', string> = { es: 'es', ca: 'ca', en: 'en-GB' };

export function formatLastDay(lastDay: string, locale: 'es' | 'ca' | 'en'): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(lastDay)) return lastDay;
  return new Intl.DateTimeFormat(DATE_LOCALE[locale], { dateStyle: 'long', timeZone: 'Europe/Madrid' }).format(new Date(`${lastDay}T12:00:00Z`));
}
