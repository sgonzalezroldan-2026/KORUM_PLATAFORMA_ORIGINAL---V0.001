/**
 * Tramos de números de la cadena de la auditoría (Sprint 5.11a, P18): la lista de lo ya avisado se guarda por tramos para que un hueco enorme no sea una lista
 * enorme. Funciones puras.
 */

/** Tramos de números, `[desde, hasta]` incluidos, ordenados y sin solaparse. */
export type SeqRanges = Array<[number, number]>;

export function toRanges(seqs: Iterable<number>): SeqRanges {
  const ranges: SeqRanges = [];
  for (const seq of [...new Set(seqs)].sort((a, b) => a - b)) {
    const last = ranges.at(-1);
    if (last && seq === last[1] + 1) last[1] = seq;
    else ranges.push([seq, seq]);
  }
  return ranges;
}

/** Une dos listas de tramos en una sola, ordenada y sin tramos que se toquen. */
export function mergeRanges(a: SeqRanges, b: SeqRanges): SeqRanges {
  const merged: SeqRanges = [];
  for (const [from, to] of [...a, ...b].sort((x, y) => x[0] - y[0])) {
    const last = merged.at(-1);
    if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  return merged;
}

export function inRanges(ranges: SeqRanges, seq: number): boolean {
  return ranges.some(([from, to]) => seq >= from && seq <= to);
}

/** Lo de `[from, to]` que no está en `ranges`: un hueco que se amplía desde un número ya avisado deja solo sus números nuevos. */
export function subtractRanges([from, to]: [number, number], ranges: SeqRanges): SeqRanges {
  const left: SeqRanges = [];
  let start = from;
  for (const [a, b] of mergeRanges([], ranges)) {
    if (b < start) continue;
    if (a > to) break;
    if (a > start) left.push([start, a - 1]);
    start = Math.max(start, b + 1);
    if (start > to) return left;
  }
  if (start <= to) left.push([start, to]);
  return left;
}
