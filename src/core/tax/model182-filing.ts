import { z } from 'zod';
import type { Db } from '@/lib/db';
import type { Model182Kind } from './model182-format';

/**
 * Declaraciones del Modelo 182 que ha generado una entidad (Sprint 5.22a, QA-FIS14). Cada fichero lleva su propio número de justificante y guarda,
 * por donante, el HMAC de su NIF y el importe declarado (`Model182Filing`). Con eso se prepara una **complementaria**: solo los donantes que faltaban
 * en la declaración anterior y en todo lo que esta complementaba. Si un donante ya declarado cambió de importe o ya no se declara, la complementaria
 * no sirve (el diseño de registro solo admite en ella registros omitidos por completo) y hay que presentar una **sustitutiva**, que lleva todos.
 *
 * Lo guardado es lo que se descargó, no lo que se presentó: si la entidad presentó otra cosa, lo sabe ella y lo sabe la AEAT.
 */

export type Model182FilingRejection = 'PREVIOUS_UNKNOWN' | 'PREVIOUS_SUPERSEDED' | 'DECLARED_CHANGED' | 'NOTHING_TO_ADD' | 'NUMBER_USED';

export class Model182FilingError extends Error {
  constructor(readonly reason: Model182FilingRejection) {
    super(`No se puede preparar esta declaración del Modelo 182: ${reason}.`);
    this.name = 'Model182FilingError';
  }
}

const filedDonorsSchema = z.array(z.object({ h: z.string().min(1).max(128), c: z.number().int().positive() }));

/** Lo declarado en un fichero: HMAC del NIF → importe. Un JSON que no encaja no se da por bueno: no sabemos qué llevaba (`PREVIOUS_UNKNOWN`, toca una sustitutiva). */
export function parseFiledDonors(value: unknown): Map<string, number> {
  const parsed = filedDonorsSchema.safeParse(value);
  if (!parsed.success) throw new Model182FilingError('PREVIOUS_UNKNOWN');
  return new Map(parsed.data.map((donor) => [donor.h, donor.c]));
}

/** Para guardar: ordenado por HMAC, así el mismo contenido da siempre el mismo JSON. */
export function filedDonorsJson(donors: ReadonlyMap<string, number>): Array<{ h: string; c: number }> {
  return [...donors.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([h, c]) => ({ h, c }));
}

/**
 * Qué donantes lleva una complementaria: los de ahora que no están en lo ya declarado. Si alguno ya declarado ahora tiene otro importe o no está, se rechaza
 * (`DECLARED_CHANGED`: toca una sustitutiva); si no falta nadie, también (`NOTHING_TO_ADD`).
 */
export function complementaryDonors(current: ReadonlyMap<string, number>, declared: ReadonlyMap<string, number>): string[] {
  for (const [hmac, amountCents] of declared) if (current.get(hmac) !== amountCents) throw new Model182FilingError('DECLARED_CHANGED');
  const missing = [...current.keys()].filter((hmac) => !declared.has(hmac));
  if (missing.length === 0) throw new Model182FilingError('NOTHING_TO_ADD');
  return missing;
}

export interface FilingRow {
  declarationNumber: string;
  kind: Model182Kind;
  previousDeclarationNumber: string | null;
  donorsJson: unknown;
}

/**
 * Lo ya declarado al complementar `previousNumber`. Primero se busca la declaración de la que cuelga (subiendo por las complementarias hasta una normal o
 * una sustitutiva) y después se suma todo lo de esa familia: la de partida y **todas** las complementarias que cuelgan de ella, también las que no están
 * en el camino del número escrito. Así una segunda complementaria que cita la normal no vuelve a declarar a quien ya llevaba la primera. Si un donante
 * sale en varias, vale la más reciente (`filings` viene de la más nueva a la más antigua). Si alguna de la familia ya se sustituyó, se rechaza
 * (`PREVIOUS_SUPERSEDED`): hay que complementar la sustitutiva. Solo las de esta entidad y este ejercicio.
 */
export function declaredThrough(filings: readonly FilingRow[], previousNumber: string): Map<string, number> {
  const byNumber = new Map(filings.map((filing) => [filing.declarationNumber, filing]));
  let root = byNumber.get(previousNumber);
  if (!root) throw new Model182FilingError('PREVIOUS_UNKNOWN');
  const climbed = new Set<string>([root.declarationNumber]);
  while (root.kind === 'COMPLEMENTARY' && root.previousDeclarationNumber) {
    const parent = byNumber.get(root.previousDeclarationNumber);
    if (!parent || climbed.has(parent.declarationNumber)) break;
    climbed.add(parent.declarationNumber);
    root = parent;
  }
  const family = new Set<string>([root.declarationNumber]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const filing of filings) {
      if (filing.kind === 'COMPLEMENTARY' && filing.previousDeclarationNumber && family.has(filing.previousDeclarationNumber) && !family.has(filing.declarationNumber)) {
        family.add(filing.declarationNumber);
        grew = true;
      }
    }
  }
  if (filings.some((filing) => filing.kind === 'SUBSTITUTE' && filing.previousDeclarationNumber !== null && family.has(filing.previousDeclarationNumber))) {
    throw new Model182FilingError('PREVIOUS_SUPERSEDED');
  }
  const declared = new Map<string, number>();
  for (const filing of filings) {
    if (!family.has(filing.declarationNumber)) continue;
    for (const [hmac, amountCents] of parseFiledDonors(filing.donorsJson)) if (!declared.has(hmac)) declared.set(hmac, amountCents);
  }
  return declared;
}

/** Siguiente número libre de la entidad en el ejercicio: `182` + ejercicio + 6 cifras. */
export function nextDeclarationNumber(fiscalYear: number, used: ReadonlySet<string>): string {
  // `used` lleva los números de todos los ejercicios: se empieza tras los que ya tiene este.
  const prefix = `182${fiscalYear}`;
  for (let sequence = [...used].filter((number) => number.startsWith(prefix)).length + 1; ; sequence += 1) {
    const candidate = `${prefix}${String(sequence).padStart(6, '0')}`;
    if (!used.has(candidate)) return candidate;
  }
}

export async function loadFilings(tx: Db, organizationId: string, fiscalYear: number): Promise<FilingRow[]> {
  return tx.model182Filing.findMany({ where: { organizationId, fiscalYear }, orderBy: { id: 'desc' }, select: { declarationNumber: true, kind: true, previousDeclarationNumber: true, donorsJson: true } });
}
