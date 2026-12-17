/**
 * Qué se enseña abierto en Aprobaciones y qué plegado (Sprint 5.25b, R-13): «Te toca a ti» es lo que espera algo de la persona que mira; «En marcha», lo que
 * sigue su curso solo. Funciones puras sobre lo que ya lleva cada tarjeta.
 */

export interface TurnIdea {
  phase: string;
  verifiedVotes: number;
  suspiciousVotes: number;
  chatOpen: boolean;
  messages: ReadonlyArray<{ role: 'FAMILY' | 'ORGANIZATION' | 'SYSTEM' }>;
  doubleCheck: { mySlotOpen: boolean } | null;
}

export function ideaNeedsMe(idea: TurnIdea, minVotes: number): boolean {
  if (idea.phase === 'PHASE0_MOD') return true;
  if (idea.doubleCheck?.mySlotOpen) return true;
  // Una familia escribió y nadie de la entidad ha contestado.
  if (idea.chatOpen && idea.messages.filter((message) => message.role !== 'SYSTEM').at(-1)?.role === 'FAMILY') return true;
  // Revisar las firmas sospechosas completaría el quórum: sin esa revisión, la idea no avanza.
  return idea.phase === 'PUBLIC_VOTING' && idea.suspiciousVotes > 0 && idea.verifiedVotes + idea.suspiciousVotes >= minVotes;
}

export interface TurnSponsor {
  needsDecision: boolean;
  money: { poolCents: number };
  assignable: ReadonlyArray<unknown>;
  entityInvoice: { uploadedAt: string | null } | null;
}

/** `manualPlacement`: la entidad decide ella adónde va lo que espera en la bolsa (regla `MANUAL`). */
export function sponsorNeedsMe(sponsor: TurnSponsor, manualPlacement: boolean): boolean {
  if (sponsor.needsDecision) return true;
  if (manualPlacement && sponsor.money.poolCents > 0 && sponsor.assignable.length > 0) return true;
  // La factura que la entidad le debe a un comercio ya admitido (decisión 120).
  return sponsor.entityInvoice !== null && sponsor.entityInvoice.uploadedAt === null;
}

export function splitByTurn<T>(items: readonly T[], needsMe: (item: T) => boolean): { mine: T[]; running: T[] } {
  const split: { mine: T[]; running: T[] } = { mine: [], running: [] };
  for (const item of items) (needsMe(item) ? split.mine : split.running).push(item);
  return split;
}
