import { describe, expect, it } from 'vitest';
import { panelInvoiceHref, panelZeroBalanceHref } from '@/lib/panel/links';

describe('enlaces de descarga del panel', () => {
  it('la factura lleva la entidad codificada y el idioma; el certificado de saldo cero, igual con sus parámetros', () => {
    expect(panelInvoiceHref('ampa sol&luna', 42, 'ca')).toBe('/api/panel/facturas/42?org=ampa%20sol%26luna&lang=ca');
    expect(panelZeroBalanceHref('ampa sol&luna', 'es')).toBe('/api/panel/saldo-cero?org=ampa+sol%26luna&lang=es');
  });
});
