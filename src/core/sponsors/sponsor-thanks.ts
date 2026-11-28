/**
 * Agradecimiento con el nombre a los comercios que donan (Sprint 5.16b, decisión 23; Regla 03 §2). Función pura: la página de comercios enseña cada comercio
 * **una sola vez** (el mismo comercio se reconoce por su NIF, decisión 110), con el nombre de su donación más reciente, y en **orden alfabético** en el idioma
 * del contenido de la entidad. Sin importes, fechas, categorías ni campañas: solo el nombre.
 */

export interface ThankedSponsorRow {
  id: number;
  name: string;
  /** Huella del NIF dentro de la entidad; `null` en pagos anteriores al Sprint 5.16a (entonces cuenta el nombre). */
  cifHmac: string | null;
  paidAt: Date | null;
}

const nameKey = (name: string) => name.trim().toLocaleLowerCase('es').replace(/\s+/g, ' ');

/** Un comercio cuyo nombre la entidad quitó del agradecimiento (Sprint 5.16b, auditoría de seguridad H3): no sale, tampoco con una donación nueva. */
export interface HiddenSponsorRow {
  name: string;
  cifHmac: string | null;
}

const keyOf = (row: { name: string; cifHmac: string | null }) => (row.cifHmac ? `nif:${row.cifHmac}` : `name:${nameKey(row.name)}`);

export function thankedSponsorNames(rows: readonly ThankedSponsorRow[], contentLocale: string, hidden: readonly HiddenSponsorRow[] = []): string[] {
  const hiddenKeys = new Set(hidden.map(keyOf));
  const latest = new Map<string, ThankedSponsorRow>();
  for (const row of rows) {
    const key = keyOf(row);
    if (hiddenKeys.has(key)) continue;
    const current = latest.get(key);
    const newer = !current || (row.paidAt?.getTime() ?? 0) > (current.paidAt?.getTime() ?? 0) || ((row.paidAt?.getTime() ?? 0) === (current.paidAt?.getTime() ?? 0) && row.id > current.id);
    if (newer) latest.set(key, row);
  }
  // Dos comercios distintos con el mismo nombre visible se dicen una vez: en público no se distinguen.
  const names = new Map<string, string>();
  for (const row of latest.values()) {
    const name = row.name.trim();
    if (name !== '' && !names.has(nameKey(name))) names.set(nameKey(name), name);
  }
  const collator = new Intl.Collator(contentLocale, { sensitivity: 'base' });
  return [...names.values()].sort(collator.compare);
}
