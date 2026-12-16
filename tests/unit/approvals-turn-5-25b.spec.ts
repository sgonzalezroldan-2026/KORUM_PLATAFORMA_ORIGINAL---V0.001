import { describe, expect, it } from 'vitest';
import { ideaNeedsMe, splitByTurn, sponsorNeedsMe, type TurnIdea, type TurnSponsor } from '@/core/panel/approvals-turn';

const idea = (overrides: Partial<TurnIdea> = {}): TurnIdea => ({ phase: 'PUBLIC_VOTING', verifiedVotes: 3, suspiciousVotes: 0, chatOpen: true, messages: [], doubleCheck: null, ...overrides });
const shop = (overrides: Partial<TurnSponsor> = {}): TurnSponsor => ({ needsDecision: false, money: { poolCents: 0 }, assignable: [], entityInvoice: null, ...overrides });

describe('Aprobaciones: «Te toca a ti» (Sprint 5.25b, R-13)', () => {
  it('una propuesta nueva y la firma que me falta me tocan; recoger firmas o esperar la de otra persona, no', () => {
    expect(ideaNeedsMe(idea({ phase: 'PHASE0_MOD' }), 10)).toBe(true);
    expect(ideaNeedsMe(idea({ phase: 'DOUBLE_CHECK', doubleCheck: { mySlotOpen: true } }), 10)).toBe(true);
    expect(ideaNeedsMe(idea({ phase: 'DOUBLE_CHECK', doubleCheck: { mySlotOpen: false } }), 10)).toBe(false);
    expect(ideaNeedsMe(idea(), 10)).toBe(false);
  });

  it('un mensaje de la familia sin contestar me toca; contestado o con el chat cerrado, no', () => {
    expect(ideaNeedsMe(idea({ messages: [{ role: 'FAMILY' }, { role: 'SYSTEM' }] }), 10)).toBe(true);
    expect(ideaNeedsMe(idea({ messages: [{ role: 'FAMILY' }, { role: 'ORGANIZATION' }] }), 10)).toBe(false);
    expect(ideaNeedsMe(idea({ chatOpen: false, messages: [{ role: 'FAMILY' }] }), 10)).toBe(false);
  });

  it('las firmas sospechosas solo me tocan si revisarlas completaría el quórum', () => {
    expect(ideaNeedsMe(idea({ verifiedVotes: 8, suspiciousVotes: 2 }), 10)).toBe(true);
    expect(ideaNeedsMe(idea({ verifiedVotes: 3, suspiciousVotes: 2 }), 10)).toBe(false);
  });

  it('en los comercios: decidir, colocar lo de la bolsa (solo con la regla manual) o subir la factura que se les debe', () => {
    expect(sponsorNeedsMe(shop({ needsDecision: true }), false)).toBe(true);
    const pooled = shop({ money: { poolCents: 5_000 }, assignable: [{}] });
    expect(sponsorNeedsMe(pooled, true)).toBe(true);
    expect(sponsorNeedsMe(pooled, false)).toBe(false);
    expect(sponsorNeedsMe(shop({ entityInvoice: { uploadedAt: null } }), false)).toBe(true);
    expect(sponsorNeedsMe(shop({ entityInvoice: { uploadedAt: '2026-12-01T00:00:00.000Z' } }), false)).toBe(false);
  });

  it('reparte sin perder ni repetir ninguna y respeta el orden', () => {
    expect(splitByTurn([1, 2, 3, 4], (value) => value % 2 === 0)).toEqual({ mine: [2, 4], running: [1, 3] });
  });
});
