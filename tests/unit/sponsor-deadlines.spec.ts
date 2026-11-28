import { describe, expect, it } from 'vitest';
import { canStillReject, daysLeft, decisionDeadlineFrom, decisionReminderDue, duplicateRefundUntil, invoiceReminderDue, resumedDeadline, SPONSOR_DECISION_DAYS } from '@/core/sponsors/sponsor-deadline-rules';
import { maskTaxId, renewalDetailsSchema, renewalInvalidField, renewalOptions, sortedTiers, tierForLevel } from '@/core/sponsors/sponsor-renewal-rules';
import { readSponsorLink, signSponsorLink, signRenewalToken } from '@/core/sponsors/sponsor-renewal-token';

/** Sprint 5.16c · Plazos de los comercios en publicidad (decisiones 78, 119 a 122 y 25) y lo que el comercio elige y corrige al renovar. */

const DAY = 86_400_000;
const PAID = new Date('2026-11-01T10:00:00.000Z');
const at = (days: number, hours = 0) => new Date(PAID.getTime() + days * DAY + hours * 3_600_000);

describe('Admisión en 14 días (decisión 78)', () => {
  it('el plazo es de 14 días desde el cobro y es un valor único', () => {
    expect(SPONSOR_DECISION_DAYS).toBe(14);
    expect(decisionDeadlineFrom(PAID)).toEqual(at(14));
    expect(duplicateRefundUntil(PAID)).toEqual(at(14));
  });

  it('los avisos salen a 7, 3 y 1 días, uno cada vez y nunca dos a la vez si la tarea no corrió un día', () => {
    const deadline = decisionDeadlineFrom(PAID);
    expect(decisionReminderDue(deadline, at(6))).toBeNull();
    expect(decisionReminderDue(deadline, at(7, -1))).toBeNull();
    expect(decisionReminderDue(deadline, at(7))).toBe(7);
    expect(decisionReminderDue(deadline, at(8))).toBe(7);
    expect(decisionReminderDue(deadline, at(11))).toBe(3);
    expect(decisionReminderDue(deadline, at(12))).toBe(3);
    expect(decisionReminderDue(deadline, at(13))).toBe(1);
    expect(decisionReminderDue(deadline, at(13, 23))).toBe(1);
    // Vencido el plazo, ya no se avisa: toca admitirlo.
    expect(decisionReminderDue(deadline, at(14))).toBeNull();
    // Antes de la última semana, ninguno.
    expect(decisionReminderDue(deadline, at(2))).toBeNull();
    expect(daysLeft(deadline, at(7, 22))).toBe(7);
  });

  it('se puede rechazar dentro del plazo o con el plazo parado por una suspensión que empezó con él abierto', () => {
    const deadline = decisionDeadlineFrom(PAID);
    expect(canStillReject(deadline, at(13), null)).toBe(true);
    expect(canStillReject(deadline, at(14), null)).toBe(false);
    // Suspendida el día 5, con el plazo aún abierto: se para y se puede rechazar el día 30.
    expect(canStillReject(deadline, at(30), at(5))).toBe(true);
    // Suspendida el día 15, con el plazo ya vencido: ya estaba admitido (decisión 78).
    expect(canStillReject(deadline, at(30), at(15))).toBe(false);
    expect(canStillReject(null, at(30), null)).toBe(true);
  });

  it('al levantarse una suspensión el plazo nunca queda por debajo de 7 días (decisión 119)', () => {
    const deadline = decisionDeadlineFrom(PAID);
    // Pagó el día 1, suspendida del 5 al 20: el plazo (día 15) ya pasó y se alarga hasta el 27.
    expect(resumedDeadline(deadline, at(19))).toEqual(at(26));
    // Si quedan más de 7 días, no cambia.
    expect(resumedDeadline(deadline, at(3))).toEqual(deadline);
  });

  it('los recordatorios de la factura de la entidad, a los 3, 7 y 14 días de admitirlo, y solo una semana cada uno', () => {
    expect(invoiceReminderDue(PAID, at(2))).toBeNull();
    expect(invoiceReminderDue(PAID, at(3))).toBe(3);
    expect(invoiceReminderDue(PAID, at(6))).toBe(3);
    expect(invoiceReminderDue(PAID, at(7))).toBe(7);
    expect(invoiceReminderDue(PAID, at(14))).toBe(14);
    expect(invoiceReminderDue(PAID, at(20))).toBe(14);
    expect(invoiceReminderDue(PAID, at(21))).toBeNull();
  });
});

describe('Renovación: categoría actual marcada y datos de facturación (decisión 121, L-079)', () => {
  const tiers = [50_000, 10_000, 25_000, 25_000];

  it('ordena los niveles y da la categoría de cada uno con lo que se pagaría en publicidad', () => {
    expect(sortedTiers(tiers)).toEqual([10_000, 25_000, 50_000]);
    const options = renewalOptions(tiers, 1_500);
    expect(options.map((option) => option.level)).toEqual(['BRONCE', 'PLATA', 'ORO']);
    expect(options[1]).toMatchObject({ amountCents: 25_000, entityVatCents: 5_250, feeCents: 3_750, vatCents: 788, totalChargedCents: 34_788 });
  });

  it('propone el nivel de la categoría actual (la del año con sus ampliaciones)', () => {
    // 100 € de Bronce y 150 € de ampliación: el año es Plata y se propone la Plata.
    expect(tierForLevel(tiers, 'PLATA')).toBe(25_000);
    expect(tierForLevel(tiers, 'ORO')).toBe(50_000);
    expect(tierForLevel(tiers, 'BRONCE')).toBe(10_000);
    // Con dos niveles no hay Plata: se propone el más alto.
    expect(tierForLevel([10_000, 50_000], 'PLATA')).toBe(50_000);
    expect(tierForLevel([], 'ORO')).toBeNull();
  });

  it('enseña el NIF tapado y solo lo cambia si se escribe otro', () => {
    expect(maskTaxId('B-12345678')).toBe('••••••678');
    expect(maskTaxId('12')).toBe('•••');
    const base = { businessName: 'Ferretería Sol', contactPerson: 'Ana Soler', phone: '600 11 22 33', email: 'ana@sol.example', address: 'Calle Mayor 1, 28001 Madrid', website: '', billingName: '', billingAddress: '' };
    expect(renewalDetailsSchema.parse(base).taxId).toBe('');
    expect(renewalDetailsSchema.safeParse({ ...base, taxId: 'B12' }).success).toBe(false);
    expect(renewalInvalidField({ ...base, taxId: 'B12' })).toBe('taxId');
    expect(renewalInvalidField({ ...base, email: 'no-es-un-email' })).toBe('email');
    expect(renewalInvalidField({ ...base, website: 'javascript:alert(1)' })).toBe('website');
    expect(renewalDetailsSchema.parse({ ...base, website: 'ferreteriasol.es' }).website).toBe('https://ferreteriasol.es');
  });
});

describe('Enlaces del comercio (baja y pago doble)', () => {
  const secret = 'secreto-de-pruebas-de-al-menos-32-caracteres';

  it('cada enlace firma su comercio y su uso: uno no abre el otro ni la renovación', () => {
    const optOut = signSponsorLink(secret, 'optOut', 31);
    expect(readSponsorLink(secret, 'optOut', optOut)).toBe(31);
    expect(readSponsorLink(secret, 'duplicate', optOut)).toBeNull();
    expect(readSponsorLink(`${secret}x`, 'optOut', optOut)).toBeNull();
    expect(readSponsorLink(secret, 'optOut', optOut.replace(/^31\./, '32.'))).toBeNull();
    expect(readSponsorLink(secret, 'optOut', signRenewalToken(secret, 31, PAID))).toBeNull();
    expect(readSponsorLink(secret, 'duplicate', 'basura')).toBeNull();
  });
});
