/**
 * «Vuestro camino en KORUM» (Sprint 5.27a, decisión 268): los siete pasos, del alta a la primera liquidación, que ven quienes firman por la entidad en su cuadro de mandos.
 * Sustituye a los tres pasos que enseñaba el estado vacío (firmas, documentos y Estudio) sin perder ninguno.
 *
 * Cada paso se calcula **por separado** (no acumulado como el embudo de «Medición»: una entidad con la firma única puede tener las firmas listas sin los documentos) y con las
 * mismas definiciones que «Medición» (`ENTITY_PUBLISHED_STATUSES`, etc., de `metrics-rules.ts`), para que el panel y la consola no se contradigan. Nunca empieza en cero (el alta
 * ya está hecha) y, completado, no lleva barra ni cuenta atrás: queda un sello. Solo lo ve la entidad.
 */

export const ENTITY_PATH_STEPS = ['registered', 'documents', 'signers', 'published', 'firstContribution', 'goalReached', 'payout'] as const;
export type EntityPathStepKey = (typeof ENTITY_PATH_STEPS)[number];

/** `done` hecho; `review` enviado y en revisión (solo los documentos); `next` el primero que falta por hacer; `pending` los que vienen después. */
export type EntityPathState = 'done' | 'review' | 'next' | 'pending';

export interface EntityPathFacts {
  /** Estado de los documentos de la entidad (`PENDING`, `SUBMITTED`, `VERIFIED`, `REJECTED`). */
  kybStatus: string;
  readySigners: number;
  signatureMode: 'DOUBLE' | 'SINGLE';
  /** La entidad ya publicó alguna iniciativa (campaña, evento o venta de vales). */
  published: boolean;
  /** Ya recibió alguna aportación pagada. */
  paid: boolean;
  /** Alguna iniciativa suya llegó a su meta (o, en un evento o una venta de vales, se cerró con ventas). */
  goalReached: boolean;
  /** Ya se le hizo alguna liquidación. */
  paidOut: boolean;
}

export interface EntityPathStep {
  key: EntityPathStepKey;
  state: EntityPathState;
}

export interface EntityPath {
  steps: EntityPathStep[];
  /** Todos los pasos hechos: queda el sello «Camino completado». */
  complete: boolean;
  /** El primer paso que falta por hacer (no en revisión), o `null` si está todo hecho o solo queda esperar. */
  next: EntityPathStepKey | null;
}

/** Firmas listas: las dos con la firma doble y solo la de Dirección con la firma única (la misma regla que usaba el estado vacío). */
export function signersReady(readySigners: number, signatureMode: 'DOUBLE' | 'SINGLE'): boolean {
  return readySigners >= (signatureMode === 'SINGLE' ? 1 : 2);
}

export function buildEntityPath(facts: EntityPathFacts): EntityPath {
  const done: Record<EntityPathStepKey, boolean> = {
    registered: true,
    documents: facts.kybStatus === 'VERIFIED',
    signers: signersReady(facts.readySigners, facts.signatureMode),
    published: facts.published,
    firstContribution: facts.paid,
    goalReached: facts.goalReached,
    payout: facts.paidOut
  };
  const inReview = (key: EntityPathStepKey) => key === 'documents' && facts.kybStatus === 'SUBMITTED';
  const next = ENTITY_PATH_STEPS.find((key) => !done[key] && !inReview(key)) ?? null;
  const steps = ENTITY_PATH_STEPS.map((key): EntityPathStep => ({ key, state: done[key] ? 'done' : inReview(key) ? 'review' : key === next ? 'next' : 'pending' }));
  return { steps, complete: steps.every((step) => step.state === 'done'), next };
}
