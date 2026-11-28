import { describe, expect, it } from 'vitest';
import { validateJournal } from '@/core/finance/ledger-validation';
import { sponsorshipPayinLines } from '@/core/finance/payment-journals';
import { fundLevelCents, placeEntityVat, SponsorModeError, validateModeChange } from '@/core/sponsors/sponsor-mode-rules';
import { calculateSponsorCharge, ENTITY_VAT_BPS, sponsorFeeBpsFor, sponsorLevelOf } from '@/core/sponsors/sponsorship-rules';

/**
 * Comercios en dos modos: motor (Sprint 5.16a, decisión 23; QA-COM10 y QA-COM11). Funciones puras: cobro, categoría con ampliaciones, cambio de modo y dónde
 * está el IVA de la entidad al deshacer un cobro.
 */

const TIERS = [10_000, 25_000, 50_000];

describe('lo que paga el comercio en cada modo (decisión 23)', () => {
  it('en donación: el nivel íntegro, la gestión de donación y su IVA; sin IVA de la entidad', () => {
    expect(calculateSponsorCharge(25_000, 1_500, 'DONATION')).toEqual({ amountCents: 25_000, entityVatCents: 0, feeCents: 3_750, vatCents: 788, totalChargedCents: 29_538 });
  });

  it('en publicidad: además, el IVA de la entidad sobre el nivel (21 %), que no toca la gestión', () => {
    expect(ENTITY_VAT_BPS).toBe(2_100);
    expect(calculateSponsorCharge(25_000, 1_500, 'ADVERTISING')).toEqual({ amountCents: 25_000, entityVatCents: 5_250, feeCents: 3_750, vatCents: 788, totalChargedCents: 34_788 });
  });

  it('el proyecto ve siempre el nivel íntegro y el total cuadra al céntimo con cualquier gestión', () => {
    for (const amount of [100, 999, 10_000, 25_001, 50_000, 123_457]) {
      for (const bps of [0, 1, 1_500, 3_333, 10_000]) {
        for (const mode of ['DONATION', 'ADVERTISING'] as const) {
          const charge = calculateSponsorCharge(amount, bps, mode);
          expect(charge.amountCents).toBe(amount);
          expect(charge.amountCents + charge.entityVatCents + charge.feeCents + charge.vatCents).toBe(charge.totalChargedCents);
          expect(Number.isSafeInteger(charge.totalChargedCents)).toBe(true);
        }
      }
    }
  });

  it('cada modo usa su porcentaje de gestión', () => {
    const organization = { sponsorFeeBps: 1_500, sponsorDonationFeeBps: 800 };
    expect(sponsorFeeBpsFor(organization, 'ADVERTISING')).toBe(1_500);
    expect(sponsorFeeBpsFor(organization, 'DONATION')).toBe(800);
  });
});

describe('asiento del cobro en publicidad', () => {
  const scope = { organizationId: 'org-1', initiativeId: 9 };

  it('el IVA de la entidad espera a su nombre, con su comercio; el nivel va íntegro a la hucha; el asiento cuadra', () => {
    const charge = calculateSponsorCharge(25_000, 1_500, 'ADVERTISING');
    const lines = sponsorshipPayinLines(scope, { sponsorId: 4, ...charge, toMatchingPool: false });
    expect(lines.map((line) => [line.account, line.direction, line.amountCents])).toEqual([
      ['PSP_CLEARING', 'DEBIT', 34_788],
      ['INITIATIVE_ESCROW', 'CREDIT', 25_000],
      ['SPONSOR_ENTITY_VAT', 'CREDIT', 5_250],
      ['KORUM_REVENUE_SPONSOR_FEE', 'CREDIT', 3_750],
      ['TAX_PAYABLE_VAT', 'CREDIT', 788]
    ]);
    expect(lines.find((line) => line.account === 'SPONSOR_ENTITY_VAT')).toMatchObject({ organizationId: 'org-1', sponsorId: 4 });
    expect(() => validateJournal({ ...scope, idempotencyKey: 'test:sponsor:advertising', kind: 'PAYIN_SPONSOR', description: 'Cobro en publicidad', createdById: 'test', lines })).not.toThrow();
  });

  it('en donación no hay línea del IVA de la entidad', () => {
    const lines = sponsorshipPayinLines(scope, { sponsorId: 4, ...calculateSponsorCharge(25_000, 1_500, 'DONATION'), toMatchingPool: false });
    expect(lines.some((line) => line.account === 'SPONSOR_ENTITY_VAT')).toBe(false);
  });
});

describe('categoría con la suma del año (decisión 25)', () => {
  it('un solo pago: el nivel más alto es ORO, el del medio PLATA y el más bajo BRONCE, como siempre', () => {
    expect(sponsorLevelOf(50_000, TIERS).level).toBe('ORO');
    expect(sponsorLevelOf(25_000, TIERS).level).toBe('PLATA');
    expect(sponsorLevelOf(10_000, TIERS).level).toBe('BRONCE');
  });

  it('una ampliación suma: 250 € + 250 € llegan a ORO; 100 € + 100 € siguen en BRONCE hasta llegar al nivel de PLATA', () => {
    expect(sponsorLevelOf(25_000 + 25_000, TIERS)).toEqual({ level: 'ORO', rank: 3 });
    expect(sponsorLevelOf(10_000 + 10_000, TIERS)).toEqual({ level: 'BRONCE', rank: 1 });
    expect(sponsorLevelOf(10_000 + 10_000 + 10_000, TIERS)).toEqual({ level: 'PLATA', rank: 2 });
    expect(sponsorLevelOf(60_000, TIERS).level).toBe('ORO');
  });

  it('con menos de tres niveles, el mayor sigue siendo ORO y no hay PLATA', () => {
    expect(sponsorLevelOf(25_000, [10_000, 25_000]).level).toBe('ORO');
    expect(sponsorLevelOf(20_000, [10_000, 25_000]).level).toBe('BRONCE');
  });
});

describe('cambio de modo (una persona firmante, decisión 23)', () => {
  it('pasar a publicidad exige la declaración de que la entidad puede facturar con IVA', () => {
    expect(() => validateModeChange('DONATION', { mode: 'ADVERTISING', declaresVatInvoicing: false })).toThrow(SponsorModeError);
    expect(validateModeChange('DONATION', { mode: 'ADVERTISING', declaresVatInvoicing: true })).toEqual({ mode: 'ADVERTISING' });
  });

  it('volver a donación no pide nada; no se «cambia» al modo en el que ya se está; lo demás se rechaza', () => {
    expect(validateModeChange('ADVERTISING', { mode: 'DONATION', declaresVatInvoicing: false })).toEqual({ mode: 'DONATION' });
    const reason = (current: 'DONATION' | 'ADVERTISING', raw: unknown) => {
      try {
        validateModeChange(current, raw);
        return null;
      } catch (error) {
        return (error as SponsorModeError).reason;
      }
    };
    expect(reason('DONATION', { mode: 'DONATION', declaresVatInvoicing: false })).toBe('UNCHANGED');
    expect(reason('DONATION', { mode: 'ADVERTISING', declaresVatInvoicing: false })).toBe('DECLARATION_REQUIRED');
    expect(reason('DONATION', { mode: 'CONVENIO', declaresVatInvoicing: true })).toBe('INVALID_INPUT');
    expect(reason('DONATION', { mode: 'ADVERTISING', declaresVatInvoicing: true, extra: 1 })).toBe('INVALID_INPUT');
  });
});

describe('dónde está el IVA de la entidad al deshacer un cobro', () => {
  it('la parte del Fondo que es su nivel sale la última: el IVA se liquida antes', () => {
    expect(fundLevelCents(0, 25_000)).toBe(0);
    expect(fundLevelCents(30_250, 25_000)).toBe(25_000);
    expect(fundLevelCents(20_000, 25_000)).toBe(20_000);
    expect(fundLevelCents(5_250, 0)).toBe(0);
  });

  it('aún sin admitir: todo en la espera', () => {
    expect(placeEntityVat({ vatCents: 5_250, holdCents: 5_250, fundBalanceCents: 0, fundLevelDepositedCents: 0 })).toEqual({ fromHoldCents: 5_250, fromFundCents: 0, goneCents: 0 });
  });

  it('admitido y sin liquidar: todo en el Fondo, sin tocar su nivel vencido', () => {
    expect(placeEntityVat({ vatCents: 5_250, holdCents: 0, fundBalanceCents: 30_250, fundLevelDepositedCents: 25_000 })).toEqual({ fromHoldCents: 0, fromFundCents: 5_250, goneCents: 0 });
  });

  it('ya liquidado: salió hacia la entidad y lo asume KORUM; en parte, solo lo que falta', () => {
    expect(placeEntityVat({ vatCents: 5_250, holdCents: 0, fundBalanceCents: 0, fundLevelDepositedCents: 0 })).toEqual({ fromHoldCents: 0, fromFundCents: 0, goneCents: 5_250 });
    expect(placeEntityVat({ vatCents: 5_250, holdCents: 0, fundBalanceCents: 26_000, fundLevelDepositedCents: 25_000 })).toEqual({ fromHoldCents: 0, fromFundCents: 1_000, goneCents: 4_250 });
  });

  it('siempre cuadra con el IVA del cobro, también con saldos raros', () => {
    for (const holdCents of [-5, 0, 100, 5_250, 9_999]) {
      for (const fundBalanceCents of [-1, 0, 2_000, 30_250]) {
        const placement = placeEntityVat({ vatCents: 5_250, holdCents, fundBalanceCents, fundLevelDepositedCents: 25_000 });
        expect(placement.fromHoldCents + placement.fromFundCents + placement.goneCents).toBe(5_250);
        expect(Math.min(placement.fromHoldCents, placement.fromFundCents, placement.goneCents)).toBeGreaterThanOrEqual(0);
      }
    }
  });
});
