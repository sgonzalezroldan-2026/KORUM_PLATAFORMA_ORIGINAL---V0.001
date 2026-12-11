import { describe, expect, it } from 'vitest';
import { firstParam, pageParam } from '@/lib/search-params';
import { hasOlderResolved, RESOLVED_MAX_PAGE, RESOLVED_PAGE_SIZE } from '@/services/admin/chargeback-cases.service';

describe('firstParam · el primer valor de un parámetro de la URL', () => {
  it('el valor tal cual, el primero si se repite y vacío si no viene', () => {
    expect(firstParam('KE0001')).toBe('KE0001');
    expect(firstParam(['a', 'b'])).toBe('a');
    expect(firstParam([])).toBe('');
    expect(firstParam(undefined)).toBe('');
  });
});

describe('pageParam · el número de página de un listado (N106)', () => {
  it('de 1 a 999, también de dos y tres cifras; lo demás, la 1', () => {
    expect(pageParam('2')).toBe(2);
    expect(pageParam('10')).toBe(10);
    expect(pageParam('12')).toBe(12);
    expect(pageParam('999')).toBe(999);
    expect(pageParam(['10', '3'])).toBe(10);
    for (const bad of [undefined, '', '0', '1000', '2d', '-1', '1.5', '01', ' 3']) expect(pageParam(bad)).toBe(1);
  });

  it('«más antiguos» solo si se leyó uno más que la página y no es la última que se enseña (la 100)', () => {
    expect(hasOlderResolved(0, RESOLVED_PAGE_SIZE + 1)).toBe(true);
    expect(hasOlderResolved(0, RESOLVED_PAGE_SIZE)).toBe(false);
    expect(hasOlderResolved(RESOLVED_MAX_PAGE - 1, RESOLVED_PAGE_SIZE + 1)).toBe(true);
    expect(hasOlderResolved(RESOLVED_MAX_PAGE, RESOLVED_PAGE_SIZE + 1)).toBe(false);
  });
});
