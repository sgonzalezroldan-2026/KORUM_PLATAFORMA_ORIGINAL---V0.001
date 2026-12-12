import { describe, expect, it } from 'vitest';
import { canPublishBudgetCampaign, canReceivePledges, canReceiveSponsorDonations, entitySponsorshipBlock, isForProfitSchool } from '@/core/onboarding/for-profit-school';
import { SponsorModeError, validateModeChange } from '@/core/sponsors/sponsor-mode-rules';
import { certificateNoticeMessages } from '@/core/tax/certificate-notice';
import { certificateState } from '@/core/tax/donation-consolidation';

/**
 * Sprint 5.22b. Colegios con ánimo de lucro (decisiones 42, 51 y 242 a 245): solo entradas, vales y patrocinio con publicidad, que llega a su Fondo de
 * actividades; el patrocinio sin campaña solo cuando hay un evento o una venta de vales en la que apoyar el cobro. Y los arreglos fiscales N130 (3) y N131 (4).
 */

const SECRET = 's'.repeat(32);

/** El motivo del rechazo de un cambio de modo. */
function rejection(run: () => unknown): string | null {
  try {
    run();
    return null;
  } catch (error) {
    return error instanceof SponsorModeError ? error.reason : 'OTHER';
  }
}

describe('Colegio con ánimo de lucro: qué puede hacer', () => {
  it('se reconoce por la forma jurídica del alta, sin dato nuevo (decisión 242)', () => {
    expect(isForProfitSchool('SCHOOL_OWNER')).toBe(true);
    for (const form of ['PARENTS_ASSOCIATION', 'FOUNDATION', 'SPORTS_ENTITY', 'CULTURAL_ASSOCIATION', 'OTHER_NONPROFIT']) {
      expect(isForProfitSchool(form)).toBe(false);
      expect(canPublishBudgetCampaign(form)).toBe(true);
      expect(canReceiveSponsorDonations(form)).toBe(true);
      expect(canReceivePledges(form)).toBe(true);
    }
    expect(canPublishBudgetCampaign('SCHOOL_OWNER')).toBe(false);
    expect(canReceiveSponsorDonations('SCHOOL_OWNER')).toBe(false);
    expect(canReceivePledges('SCHOOL_OWNER')).toBe(false);
  });

  it('«Patrocinar el colegio» solo con publicidad, un evento o una venta de vales publicados y niveles (decisiones 243 y 244)', () => {
    const ready = { legalForm: 'SCHOOL_OWNER', sponsorMode: 'ADVERTISING', anchorId: 7, tiersCount: 3 };
    expect(entitySponsorshipBlock(ready)).toBeNull();
    expect(entitySponsorshipBlock({ ...ready, legalForm: 'PARENTS_ASSOCIATION' })).toBe('NOT_FOR_PROFIT');
    expect(entitySponsorshipBlock({ ...ready, sponsorMode: 'DONATION' })).toBe('NOT_ADVERTISING');
    expect(entitySponsorshipBlock({ ...ready, anchorId: null })).toBe('NO_ANCHOR');
    expect(entitySponsorshipBlock({ ...ready, tiersCount: 0 })).toBe('NO_TIERS');
  });

  it('no vuelve al modo donación, pero pasa a publicidad con la declaración (decisión 243)', () => {
    expect(rejection(() => validateModeChange('ADVERTISING', { mode: 'DONATION', declaresVatInvoicing: false }, true))).toBe('FOR_PROFIT_SCHOOL');
    expect(validateModeChange('DONATION', { mode: 'ADVERTISING', declaresVatInvoicing: true }, true)).toEqual({ mode: 'ADVERTISING' });
    expect(rejection(() => validateModeChange('DONATION', { mode: 'ADVERTISING', declaresVatInvoicing: false }, true))).toBe('DECLARATION_REQUIRED');
    // Una entidad sin ánimo de lucro sigue pudiendo volver a donación.
    expect(validateModeChange('ADVERTISING', { mode: 'DONATION', declaresVatInvoicing: false })).toEqual({ mode: 'DONATION' });
  });
});

describe('Certificado de una campaña reabierta (N131 (4))', () => {
  const consolidatedAt = new Date('2026-05-01T10:00:00Z');
  const reopened = { consolidatedAt, status: 'FUNDRAISING' };

  it('lo que ya contaba queda en suspenso; lo donado después de reabrirse está pendiente', () => {
    expect(certificateState(reopened, new Date('2026-04-20T10:00:00Z'))).toBe('SUSPENDED');
    expect(certificateState(reopened, new Date('2026-05-03T10:00:00Z'))).toBe('PENDING');
    // Sin la fecha de la donación (el Modelo 182 solo distingue «no entra todavía»), en suspenso como antes.
    expect(certificateState(reopened)).toBe('SUSPENDED');
    expect(certificateState({ consolidatedAt, status: 'GOAL_REACHED' }, new Date('2026-05-03T10:00:00Z'))).toBe('AVAILABLE');
    expect(certificateState({ consolidatedAt, status: 'REFUNDING' }, new Date('2026-05-03T10:00:00Z'))).toBe('RETURNED');
  });
});

describe('Aviso del certificado fiscal (N130 (3))', () => {
  const row = (id: number, overrides: Partial<Parameters<typeof certificateNoticeMessages>[0][number]> = {}) => ({
    id,
    canonicalEmail: `persona${id}@example.org`,
    guestEmail: `persona${id}@example.org`,
    locale: 'es' as const,
    user: null,
    ...overrides
  });

  it('un email por persona y ejercicio, con la misma clave que la tarea del 2 de enero', () => {
    const messages = certificateNoticeMessages([row(1), row(2), row(3, { canonicalEmail: 'persona1@example.org' })], SECRET, 2026);
    expect(messages).toHaveLength(3);
    expect(new Set(messages.map((message) => message.idempotencyKey)).size).toBe(2);
    expect(messages[0]).toMatchObject({ templateKey: 'tax.certificateReady', toAddress: 'persona1@example.org', payloadJson: { fiscalYear: 2026 } });
    expect(messages[0]!.idempotencyKey).not.toContain('persona1');
  });

  it('una cuenta suprimida no recibe nada y una cuenta va a su propio email e idioma', () => {
    const gone = row(4, { user: { id: 'u4', email: 'otra@example.org', locale: 'ca', gdprAnonymizedAt: new Date('2026-06-01') } });
    const account = row(5, { user: { id: 'u5', email: 'cuenta@example.org', locale: 'en', gdprAnonymizedAt: null } });
    const messages = certificateNoticeMessages([gone, account], SECRET, 2026);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ toAddress: 'cuenta@example.org', locale: 'en', userId: 'u5' });
  });
});
