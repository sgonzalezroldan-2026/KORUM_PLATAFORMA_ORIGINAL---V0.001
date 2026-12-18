import { describe, expect, it } from 'vitest';
import { buildEntityPath, ENTITY_PATH_STEPS, signersReady, type EntityPathFacts } from '@/core/panel/entity-path';

const FACTS: EntityPathFacts = { kybStatus: 'PENDING', readySigners: 0, signatureMode: 'DOUBLE', published: false, paid: false, goalReached: false, paidOut: false };
const states = (facts: Partial<EntityPathFacts>) => buildEntityPath({ ...FACTS, ...facts }).steps.map((step) => `${step.key}:${step.state}`);

describe('«Vuestro camino en KORUM» · reglas puras (Sprint 5.27a, decisión 268)', () => {
  it('son siete pasos y nunca empieza en cero: el alta ya está hecha', () => {
    expect(ENTITY_PATH_STEPS).toHaveLength(7);
    const path = buildEntityPath(FACTS);
    expect(path.steps[0]).toEqual({ key: 'registered', state: 'done' });
    expect(path.complete).toBe(false);
    expect(path.next).toBe('documents');
  });

  it('el siguiente es el primero que falta y los demás quedan «más adelante»', () => {
    expect(states({})).toEqual(['registered:done', 'documents:next', 'signers:pending', 'published:pending', 'firstContribution:pending', 'goalReached:pending', 'payout:pending']);
  });

  it('cada paso se calcula por separado: con la firma única pueden estar las firmas sin los documentos', () => {
    const path = buildEntityPath({ ...FACTS, readySigners: 1, signatureMode: 'SINGLE' });
    expect(path.steps.find((step) => step.key === 'signers')?.state).toBe('done');
    expect(path.next).toBe('documents');
  });

  it('documentos enviados: «en revisión», sin ser el siguiente; el siguiente pasa a lo que se puede hacer', () => {
    const path = buildEntityPath({ ...FACTS, kybStatus: 'SUBMITTED' });
    expect(path.steps[1]?.state).toBe('review');
    expect(path.next).toBe('signers');
  });

  it('documentos rechazados vuelven a ser el siguiente paso', () => {
    expect(buildEntityPath({ ...FACTS, kybStatus: 'REJECTED' }).next).toBe('documents');
  });

  it('completo solo con los siete hechos; con los documentos aún en revisión no está completo ni tiene siguiente', () => {
    const all: EntityPathFacts = { kybStatus: 'VERIFIED', readySigners: 2, signatureMode: 'DOUBLE', published: true, paid: true, goalReached: true, paidOut: true };
    expect(buildEntityPath(all)).toMatchObject({ complete: true, next: null });
    const waiting = buildEntityPath({ ...all, kybStatus: 'SUBMITTED' });
    expect(waiting).toMatchObject({ complete: false, next: null });
  });

  it('las firmas listas son dos con la firma doble y una con la firma única', () => {
    expect(signersReady(1, 'DOUBLE')).toBe(false);
    expect(signersReady(2, 'DOUBLE')).toBe(true);
    expect(signersReady(0, 'SINGLE')).toBe(false);
    expect(signersReady(1, 'SINGLE')).toBe(true);
  });
});
