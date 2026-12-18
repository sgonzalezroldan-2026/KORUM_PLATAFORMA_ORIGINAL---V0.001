import { madridIsoDate } from '@/core/studio/madrid-dates';

/**
 * Antigüedad de un comercio con su entidad (Sprint 5.27b, decisiones 269 y 270). Cada año de un comercio es una fila nueva (una renovación apunta a la anterior con
 * `renewedFromId`), y el mismo comercio se reconoce por su NIF aunque cambie el email (decisión 110): de las dos cosas sale «Comercio amigo desde 2025 · 2.º curso» y la cuenta de
 * comercios amigos de un curso. Solo reglas puras; quien llama decide qué filas entran (modo, estado, ampliaciones y duplicados).
 */

export interface SponsorYearRow {
  id: number;
  /** Huella del NIF atada a la entidad: reconoce al mismo comercio. */
  cifHmac: string | null;
  renewedFromId: number | null;
  paidAt: Date | null;
  expiresAt: Date;
}

/**
 * Qué filas son el mismo comercio: se unen primero las de una misma cadena de renovaciones (cada una con la anterior) y después las que comparten NIF, así que un año sin NIF
 * y su renovación con NIF siguen siendo un solo comercio. Devuelve, por fila, la clave de su comercio.
 */
function merchantKeys(rows: readonly SponsorYearRow[]): Map<number, string> {
  const parent = new Map<number, number>(rows.map((row) => [row.id, row.id]));
  const find = (id: number): number => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root) ?? root;
    parent.set(id, root);
    return root;
  };
  const union = (a: number, b: number) => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA !== rootB) parent.set(Math.max(rootA, rootB), Math.min(rootA, rootB));
  };
  const byTaxId = new Map<string, number>();
  for (const row of rows) {
    if (row.renewedFromId !== null && parent.has(row.renewedFromId)) union(row.id, row.renewedFromId);
    if (row.cifHmac) {
      const known = byTaxId.get(row.cifHmac);
      if (known === undefined) byTaxId.set(row.cifHmac, row.id);
      else union(row.id, known);
    }
  }
  return new Map(rows.map((row) => [row.id, `merchant:${find(row.id)}`]));
}

/**
 * Los comercios que acompañaban a la entidad durante el curso `[start, end)`: los que tenían algún año pagado y vigente en él, una vez cada uno, con el momento en que
 * entraron en el curso (su primer cobro, o el principio del curso si ya venían de antes). Ordenados por ese momento.
 */
export function merchantsInCourse(rows: readonly SponsorYearRow[], start: Date, end: Date): Array<{ key: string; joinedAt: Date }> {
  const keys = merchantKeys(rows);
  const joined = new Map<string, Date>();
  for (const row of rows) {
    if (row.paidAt === null || row.paidAt >= end || row.expiresAt <= start) continue;
    const key = keys.get(row.id) ?? `merchant:${row.id}`;
    const since = row.paidAt > start ? row.paidAt : start;
    const known = joined.get(key);
    if (!known || since < known) joined.set(key, since);
  }
  return [...joined.entries()].map(([key, joinedAt]) => ({ key, joinedAt })).sort((a, b) => a.joinedAt.getTime() - b.joinedAt.getTime() || a.key.localeCompare(b.key));
}

export interface MerchantTenure {
  /** El año (en España) del primer cobro del comercio con la entidad. */
  sinceYear: number;
  /** Cuántos cursos lleva: los años pagados de su cadena, con el actual. */
  courses: number;
}

/**
 * «Comercio amigo desde {año} · {n}.º curso» (decisión 270) del año `current` de un comercio: el primer año pagado de todas sus filas (mismo NIF o misma cadena) y cuántas
 * lleva hasta esta inclusive. `null` si esa fila aún no tiene su cobro.
 */
export function merchantTenure(rows: readonly SponsorYearRow[], current: SponsorYearRow): MerchantTenure | null {
  if (current.paidAt === null) return null;
  const keys = merchantKeys(rows);
  const key = keys.get(current.id);
  const paid = rows.filter((row): row is SponsorYearRow & { paidAt: Date } => row.paidAt !== null && row.paidAt <= current.paidAt! && keys.get(row.id) === key);
  const earliest = paid.reduce((first, row) => (row.paidAt < first ? row.paidAt : first), current.paidAt);
  return { sinceYear: Number(madridIsoDate(earliest).slice(0, 4)), courses: Math.max(1, new Set(paid.map((row) => row.id)).size) };
}
