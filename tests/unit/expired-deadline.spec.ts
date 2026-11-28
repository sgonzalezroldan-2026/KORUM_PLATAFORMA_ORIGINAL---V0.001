import { describe, expect, it, vi } from 'vitest';
import { FOURTEEN_DAY_RULE_DAYS, fourteenDayReminderDue } from '@/core/finance/fourteen-day-rule';
import { expiredRefundAt, expiredReminderDue, expiryDay, isAutoRefundDue, lastDecisionDay, voteCutoffDayStart } from '@/core/resize/expired-deadline';
import { decisionReminderDue } from '@/core/sponsors/sponsor-deadline-rules';
import { renderEmail, type RenderEmailInput } from '@/services/email/render-email';

vi.mock('@/config/env', () => ({ getEnv: () => ({ PAYCOMET_MODE: 'mock' }) }));

/**
 * Sprint 5.17 · Campañas vencidas: devolución automática a los 14 días (decisiones 29, 125, 126 y 127; QA-PAY13). Las reglas puras del plazo, en la hora de España, y
 * los textos de los avisos (`R-27`: sin sonar a fracaso y con lo que se puede hacer).
 */

const DAY = 86_400_000;
const at = (iso: string) => new Date(iso);

describe('plazo de una campaña vencida (decisión 29)', () => {
  it('son 14 días naturales desde el día del vencimiento, en la hora de España: la devolución empieza al comenzar el día 15', () => {
    const refundAt = expiredRefundAt({ closesAt: at('2026-12-01T10:00:00Z'), firstPayinAt: at('2026-11-01T10:00:00Z'), canVote: true, now: at('2026-12-01T10:05:00Z') });
    // Medianoche del 16 de diciembre en Madrid (UTC+1).
    expect(refundAt.toISOString()).toBe('2026-12-15T23:00:00.000Z');
    expect(lastDecisionDay(refundAt)).toBe('2026-12-15');
    expect(FOURTEEN_DAY_RULE_DAYS).toBe(14);
  });

  it('una campaña que vence a las 23:30 de Madrid cuenta ese día como el del vencimiento, no el siguiente', () => {
    const refundAt = expiredRefundAt({ closesAt: at('2026-12-01T22:30:00Z'), firstPayinAt: at('2026-11-20T10:00:00Z'), canVote: true, now: at('2026-12-02T05:00:00Z') });
    expect(lastDecisionDay(refundAt)).toBe('2026-12-15');
  });

  it('una campaña que vence días después de su fecha (reabierta por un contracargo) cuenta desde el día en que vence de verdad', () => {
    const now = at('2026-12-20T05:00:00Z');
    expect(expiryDay(at('2026-12-01T10:00:00Z'), now)).toBe('2026-12-20');
    expect(expiryDay(at('2026-12-19T22:30:00Z'), now)).toBe('2026-12-19');
    const refundAt = expiredRefundAt({ closesAt: at('2026-12-01T10:00:00Z'), firstPayinAt: at('2026-11-25T10:00:00Z'), canVote: true, now });
    expect(lastDecisionDay(refundAt)).toBe('2027-01-03');
  });

  it('el cambio de hora no mueve el día: con el horario de verano, la medianoche de Madrid es a las 22:00 UTC', () => {
    const refundAt = expiredRefundAt({ closesAt: at('2027-03-20T12:00:00Z'), firstPayinAt: at('2027-03-01T10:00:00Z'), canVote: true, now: at('2027-03-20T12:10:00Z') });
    expect(refundAt.toISOString()).toBe('2027-04-03T22:00:00.000Z');
    expect(lastDecisionDay(refundAt)).toBe('2027-04-03');
  });

  it('antes, si deja de dar tiempo a votar: el día 72 desde el primer cobro ya no se puede lanzar la votación y ese día se devuelve', () => {
    const firstPayinAt = at('2026-10-01T10:00:00Z');
    expect(voteCutoffDayStart(firstPayinAt).toISOString()).toBe('2026-12-11T23:00:00.000Z');
    const refundAt = expiredRefundAt({ closesAt: at('2026-12-01T10:00:00Z'), firstPayinAt, canVote: true, now: at('2026-12-01T10:05:00Z') });
    expect(refundAt.toISOString()).toBe('2026-12-11T23:00:00.000Z');
    expect(lastDecisionDay(refundAt)).toBe('2026-12-11');
  });

  it('sin votación posible, la devolución empieza al vencer (decisión 125); y nunca antes del propio vencimiento', () => {
    const now = at('2026-12-12T08:00:00Z');
    expect(expiredRefundAt({ closesAt: at('2026-12-12T07:00:00Z'), firstPayinAt: at('2026-10-01T10:00:00Z'), canVote: false, now })).toEqual(now);
    // A las 08:00 del día 72 aún quedan 18 días de ventana (hasta las 10:00), pero ese día ya es el de la devolución: empieza ya.
    expect(expiredRefundAt({ closesAt: at('2026-12-12T07:00:00Z'), firstPayinAt: at('2026-10-01T10:00:00Z'), canVote: true, now })).toEqual(now);
  });

  it('toca devolver al llegar la fecha o en cuanto ya no se puede votar (p. ej. un contracargo se llevó la última donación)', () => {
    const refundAt = at('2026-12-15T23:00:00Z');
    expect(isAutoRefundDue(refundAt, at('2026-12-15T22:59:59Z'), true)).toBe(false);
    expect(isAutoRefundDue(refundAt, at('2026-12-15T23:00:00Z'), true)).toBe(true);
    expect(isAutoRefundDue(refundAt, at('2026-12-03T10:00:00Z'), false)).toBe(true);
  });

  it('avisa a quienes firman 7, 3 y 1 días antes, una sola vez cada uno aunque la tarea corra cada hora o se salte un día', () => {
    const refundAt = at('2026-12-15T23:00:00Z');
    expect(expiredReminderDue(refundAt, at('2026-12-08T05:00:00Z'))).toBeNull();
    expect(expiredReminderDue(refundAt, at('2026-12-09T05:00:00Z'))).toBe(7);
    expect(expiredReminderDue(refundAt, at('2026-12-12T05:00:00Z'))).toBe(7);
    expect(expiredReminderDue(refundAt, at('2026-12-13T05:00:00Z'))).toBe(3);
    expect(expiredReminderDue(refundAt, at('2026-12-15T05:00:00Z'))).toBe(1);
    expect(expiredReminderDue(refundAt, at('2026-12-15T23:00:00Z'))).toBeNull();
  });

  it('los comercios siguen con los mismos avisos de la regla de los 14 días', () => {
    const deadline = new Date(Date.UTC(2026, 11, 20));
    for (let offset = 0; offset < 10; offset += 1) {
      const now = new Date(deadline.getTime() - offset * DAY - 3_600_000);
      expect(decisionReminderDue(deadline, now)).toBe(fourteenDayReminderDue(deadline, now));
    }
  });
});

const ORGANIZATION = { name: 'AMPA Colegio Sol', legalName: 'AMPA del Colegio Sol', slug: 'colegio-sol' };
const INITIATIVE = { id: 7, title: 'Pizarras para ESO', closesAt: new Date('2026-12-01T10:00:00.000Z'), goalCents: 1_200_000, raisedCents: 840_000, totalContributions: 90, ticketSubtype: null, ticketVenue: null, voucherValidUntil: null };
const REFUND_AT = '2026-12-15T23:00:00.000Z';
const render = (templateKey: string, locale: 'es' | 'ca' | 'en', payload: unknown, overrides: Partial<RenderEmailInput> = {}) =>
  renderEmail({ templateKey, locale, payload, createdAt: new Date('2026-12-01T11:00:00.000Z'), appUrl: 'https://korum.test', organization: ORGANIZATION, initiative: INITIATIVE, qrSecret: 'unit-qr-hmac-secret-0123456789-abcdefghij', ...overrides });

describe('avisos de una campaña vencida (R-27, decisiones 29, 125 y 127)', () => {
  it('a quien donó, el día del vencimiento: hasta cuándo puede proponer la entidad un proyecto más pequeño y qué día se le devuelve todo, sin importes', async () => {
    const email = await render('initiative.expiredSupporter', 'es', { initiativeId: 7, walletEscrowId: 'WLT-ESC-007', refundAt: REFUND_AT });
    expect(email.subject).toBe('«Pizarras para ESO» no ha llegado a su meta: qué pasa con tu aportación');
    expect(email.text).toContain('Hasta el 15 de diciembre de 2026, la entidad puede proponer un proyecto más pequeño con lo recaudado, y podrías votarlo con el resto de quienes donaron.');
    expect(email.text).not.toMatch(/vosotros|proponeros/);
    expect(email.text).toContain('Si no, el 16 de diciembre de 2026 te devolvemos todo lo que aportaste a tu tarjeta o Bizum, sin que tengas que hacer nada');
    expect(email.text).toContain('Gracias por intentarlo con nosotros.');
    expect(email.text).toContain('/colegio-sol/ayuda');
    expect(email.text).not.toMatch(/8\.400|12\.000/);
    for (const locale of ['ca', 'en'] as const) {
      const other = await render('initiative.expiredSupporter', locale, { initiativeId: 7, refundAt: REFUND_AT });
      expect(other.text).toMatch(/16 de desembre|16 December 2026/);
    }
  });

  it('a quienes firman, el día del vencimiento: lo reunido, los dos caminos y el plazo, sin sonar a fracaso', async () => {
    const email = await render('initiative.expired', 'es', { initiativeId: 7, walletEscrowId: 'WLT-ESC-007', raisedCents: 840_000, goalCents: 1_200_000, refundAt: REFUND_AT, refundingNow: false });
    expect(email.subject).toMatch(/^«Pizarras para ESO» ha reunido 8\.400,00\s€: decidid qué hacer$/);
    expect(email.text).toContain('Las familias ya han dicho cuánto quieren esto. Tenéis dos caminos');
    expect(email.text).toContain('Tenéis hasta el 15 de diciembre de 2026 para decidir. Si no decidís, el 16 de diciembre de 2026 devolveremos el 100 %');
    expect(email.text).not.toMatch(/fracas|ha terminado sin llegar/i);
  });

  it('sin votación posible, dice que la devolución ya ha empezado; sin nada aportado, que se cierra y los cupos vuelven', async () => {
    const refunding = await render('initiative.expired', 'es', { initiativeId: 7, raisedCents: 20_000, goalCents: 1_200_000, refundAt: REFUND_AT, refundingNow: true });
    expect(refunding.text).toContain('Hemos empezado a devolver el 100 %');
    expect(refunding.text).toContain('Esta vez no se puede proponer un proyecto más pequeño');
    expect(refunding.text).not.toContain('Tenéis hasta el');
    const empty = await render('initiative.expired', 'es', { initiativeId: 7, raisedCents: 0, goalCents: 1_200_000, refundAt: REFUND_AT, refundingNow: true });
    expect(empty.text).toContain('ha terminado sin aportaciones');
  });

  it('un aviso de antes del Sprint 5.17, sin fecha, se sigue enviando con el texto de los dos caminos', async () => {
    const legacy = await render('initiative.expired', 'en', { initiativeId: 7, raisedCents: 840_000, goalCents: 1_200_000 });
    expect(legacy.text).toContain('You have two options');
    expect(legacy.text).not.toContain('You have until');
  });

  it('la devolución automática se avisa a quienes firman con el motivo: sin decisión en el plazo o ya sin votación posible', async () => {
    const noDecision = await render('initiative.expiredDecided', 'es', { initiativeId: 7, decision: 'AUTO_REFUND', refundAt: REFUND_AT, reason: 'NO_DECISION' });
    expect(noDecision.text).toContain('terminó el 15 de diciembre de 2026 sin decisión');
    const noVote = await render('initiative.expiredDecided', 'es', { initiativeId: 7, decision: 'AUTO_REFUND', refundAt: REFUND_AT, reason: 'NO_VOTE' });
    expect(noVote.text).toContain('Ya no se puede proponer un proyecto más pequeño');
    expect(noVote.text).toContain('/panel/colegio-sol/vencidas');
  });

  it('el aviso de la devolución a quien donó no suena a fracaso y agradece el intento', async () => {
    const email = await render('initiative.refundingSupporter', 'es', { initiativeId: 7, walletEscrowId: 'WLT-ESC-007' });
    expect(email.text).toContain('no tienes que hacer nada');
    expect(email.text).toContain('Gracias por intentarlo con nosotros y por apoyar a AMPA Colegio Sol.');
  });
});
