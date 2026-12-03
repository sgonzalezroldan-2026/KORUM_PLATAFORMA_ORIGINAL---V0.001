import { describe, expect, it } from 'vitest';
import { checkFiscalAddress, FISCAL_ADDRESS_MAX, fiscalAddressSchema, fiscalPlaceOf, optionalFiscalAddressSchema } from '@/core/onboarding/fiscal-address';

/** Decisión 183 · domicilio fiscal de la entidad: calle y número, de 5 a 200 caracteres, limpio y sin enlaces. */

describe('domicilio fiscal · validación', () => {
  it('acepta direcciones reales en castellano y catalán y reduce los espacios', () => {
    for (const address of ['Calle Mayor, 12', 'Carrer de la Concòrdia, 12, 2n 1a', 'Avda.Diagonal 123', 'C.Mayor 4', 'Pza. de España s/n', 'Camí de l’Horta, km 3', 'Plaça Catalunya 1 – Bajos', 'C/ Alcalá 120, 3º B']) {
      expect(checkFiscalAddress(address)).toEqual({ ok: true, value: address });
    }
    expect(checkFiscalAddress('  Calle   Mayor,\n 12\t')).toEqual({ ok: true, value: 'Calle Mayor, 12' });
  });

  it('de 5 a 200 caracteres contados por caracteres, no por unidades de UTF-16 (la base de datos cuenta caracteres)', () => {
    expect(checkFiscalAddress('C/ 1')).toEqual({ ok: false, problem: 'TOO_SHORT' });
    expect(checkFiscalAddress('C/ 12')).toMatchObject({ ok: true });
    // Cuatro caracteres con emoji (cada uno ocupa dos unidades): siguen siendo cuatro.
    expect(checkFiscalAddress('🏫🏫🏫🏫')).toEqual({ ok: false, problem: 'TOO_SHORT' });
    expect(checkFiscalAddress('a'.repeat(FISCAL_ADDRESS_MAX))).toMatchObject({ ok: true });
    expect(checkFiscalAddress('a'.repeat(FISCAL_ADDRESS_MAX + 1))).toEqual({ ok: false, problem: 'TOO_LONG' });
    expect(checkFiscalAddress('🏫'.repeat(FISCAL_ADDRESS_MAX))).toMatchObject({ ok: true });
  });

  it('rechaza caracteres de control o de dirección del texto y los enlaces o emails', () => {
    expect(checkFiscalAddress('Calle Mayor\u0000 12')).toEqual({ ok: false, problem: 'HIDDEN_CHARACTERS' });
    expect(checkFiscalAddress('Calle Mayor ‮gnp.12')).toEqual({ ok: false, problem: 'HIDDEN_CHARACTERS' });
    expect(checkFiscalAddress('Calle Mayor​ 12')).toEqual({ ok: false, problem: 'HIDDEN_CHARACTERS' });
    for (const address of ['Pagad en https://estafa.example', 'www.estafa.example 12', 'Escribid a afa@colegio.example', 'Calle Mayor 5 estafa.com']) {
      expect(checkFiscalAddress(address)).toEqual({ ok: false, problem: 'LINK_LIKE' });
    }
  });

  it('el esquema obligatorio devuelve el texto limpio o falla; el opcional del alta admite vacío o sin indicar', () => {
    expect(fiscalAddressSchema.parse(' Calle   Mayor, 12 ')).toBe('Calle Mayor, 12');
    expect(fiscalAddressSchema.safeParse('').success).toBe(false);
    expect(fiscalAddressSchema.safeParse(42).success).toBe(false);
    expect(optionalFiscalAddressSchema.parse(undefined)).toBe('');
    expect(optionalFiscalAddressSchema.parse('   ')).toBe('');
    expect(optionalFiscalAddressSchema.parse('Calle Mayor, 12')).toBe('Calle Mayor, 12');
    expect(optionalFiscalAddressSchema.safeParse('abc').success).toBe(false);
  });

  it('el resto de la dirección sale del alta: código postal, municipio y provincia', () => {
    expect(fiscalPlaceOf({ postalCode: '08201', city: 'Sabadell', province: 'Barcelona' })).toBe('08201 Sabadell, Barcelona');
    expect(fiscalPlaceOf({ postalCode: null, city: null, province: 'Madrid' })).toBe('Madrid');
    expect(fiscalPlaceOf({ postalCode: ' 28012 ', city: null, province: 'Madrid' })).toBe('28012, Madrid');
  });
});
