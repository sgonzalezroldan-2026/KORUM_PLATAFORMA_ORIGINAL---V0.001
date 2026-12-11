import { describe, expect, it } from 'vitest';
import { complementaryDonors, declaredThrough, filedDonorsJson, Model182FilingError, nextDeclarationNumber, parseFiledDonors, type FilingRow } from '@/core/tax/model182-filing';

/** QA-FIS14 (Sprint 5.22a): qué lleva una complementaria y qué número toca. */
const reason = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    if (error instanceof Model182FilingError) return error.reason;
    throw error;
  }
  return null;
};

const filing = (declarationNumber: string, kind: FilingRow['kind'], donors: Record<string, number>, previousDeclarationNumber: string | null = null): FilingRow => ({
  declarationNumber,
  kind,
  previousDeclarationNumber,
  donorsJson: filedDonorsJson(new Map(Object.entries(donors)))
});

describe('Modelo 182 · declaraciones guardadas (QA-FIS14)', () => {
  it('lo guardado se lee igual y en el mismo orden; un JSON que no encaja no se da por bueno', () => {
    const json = filedDonorsJson(new Map([['b', 200], ['a', 100]]));
    expect(json).toEqual([{ h: 'a', c: 100 }, { h: 'b', c: 200 }]);
    expect(parseFiledDonors(json)).toEqual(new Map([['a', 100], ['b', 200]]));
    // Sin saber qué llevaba, toca una sustitutiva.
    expect(reason(() => parseFiledDonors([{ h: 'a', c: 1.5 }]))).toBe('PREVIOUS_UNKNOWN');
    expect(reason(() => parseFiledDonors({ a: 1 }))).toBe('PREVIOUS_UNKNOWN');
  });

  it('la complementaria lleva solo a quien faltaba', () => {
    expect(complementaryDonors(new Map([['a', 100], ['b', 200], ['c', 300]]), new Map([['a', 100]]))).toEqual(['b', 'c']);
  });

  it('si alguien ya declarado cambió de importe o ya no está, toca una sustitutiva; sin nadie que añadir, no hay complementaria', () => {
    expect(reason(() => complementaryDonors(new Map([['a', 150], ['b', 200]]), new Map([['a', 100]])))).toBe('DECLARED_CHANGED');
    expect(reason(() => complementaryDonors(new Map([['b', 200]]), new Map([['a', 100]])))).toBe('DECLARED_CHANGED');
    expect(reason(() => complementaryDonors(new Map([['a', 100]]), new Map([['a', 100]])))).toBe('NOTHING_TO_ADD');
  });

  // Como `loadFilings`: de la más nueva a la más antigua.
  it('lo ya declarado sube por las complementarias hasta la normal o la sustitutiva y no pasa de ella', () => {
    const filings = [
      filing('1822025000004', 'COMPLEMENTARY', { d: 400 }, '1822025000003'),
      filing('1822025000003', 'COMPLEMENTARY', { c: 300 }, '1822025000002'),
      filing('1822025000002', 'SUBSTITUTE', { a: 120, b: 200 }, '1822025000001'),
      filing('1822025000001', 'NORMAL', { a: 100 })
    ];
    expect(declaredThrough(filings, '1822025000004')).toEqual(new Map([['d', 400], ['c', 300], ['a', 120], ['b', 200]]));
    expect(reason(() => declaredThrough(filings, '1822025000009'))).toBe('PREVIOUS_UNKNOWN');
  });

  it('cuenta todas las complementarias de la misma declaración, también las que no están en el camino del número escrito', () => {
    const filings = [
      filing('1822025000003', 'COMPLEMENTARY', { c: 300 }, '1822025000001'),
      filing('1822025000002', 'COMPLEMENTARY', { b: 200 }, '1822025000001'),
      filing('1822025000001', 'NORMAL', { a: 100 })
    ];
    const all = new Map([['c', 300], ['b', 200], ['a', 100]]);
    for (const cited of ['1822025000001', '1822025000002', '1822025000003']) expect(declaredThrough(filings, cited)).toEqual(all);
    // Con una persona nueva, la complementaria lleva solo a esa.
    expect(complementaryDonors(new Map([['a', 100], ['b', 200], ['c', 300], ['d', 400]]), declaredThrough(filings, '1822025000001'))).toEqual(['d']);
  });

  it('una declaración ya sustituida no se complementa: se complementa la sustitutiva', () => {
    const filings = [
      filing('1822025000003', 'SUBSTITUTE', { a: 120, b: 200 }, '1822025000002'),
      filing('1822025000002', 'COMPLEMENTARY', { b: 200 }, '1822025000001'),
      filing('1822025000001', 'NORMAL', { a: 100 })
    ];
    expect(reason(() => declaredThrough(filings, '1822025000001'))).toBe('PREVIOUS_SUPERSEDED');
    expect(reason(() => declaredThrough(filings, '1822025000002'))).toBe('PREVIOUS_SUPERSEDED');
    expect(declaredThrough(filings, '1822025000003')).toEqual(new Map([['a', 120], ['b', 200]]));
  });

  it('una cadena que se cierra sobre sí misma no se recorre sin fin', () => {
    const loop = [filing('1822025000001', 'COMPLEMENTARY', { a: 1 }, '1822025000002'), filing('1822025000002', 'COMPLEMENTARY', { b: 2 }, '1822025000001')];
    expect(declaredThrough(loop, '1822025000001')).toEqual(new Map([['a', 1], ['b', 2]]));
  });

  it('el siguiente número del ejercicio salta los ya usados', () => {
    expect(nextDeclarationNumber(2025, new Set())).toBe('1822025000001');
    expect(nextDeclarationNumber(2025, new Set(['1822025000001']))).toBe('1822025000002');
    expect(nextDeclarationNumber(2025, new Set(['1822025000002']))).toBe('1822025000003');
    // Los números de otros ejercicios no adelantan la secuencia de este.
    expect(nextDeclarationNumber(2026, new Set(['1822025000001', '1822025000002', '1822026000001']))).toBe('1822026000002');
  });
});
