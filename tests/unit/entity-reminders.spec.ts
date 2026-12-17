import { describe, expect, it } from 'vitest';
import { readReminderLink, reminderOptOutPath, signReminderLink } from '@/core/entity/reminder-link';
import { campaignReminderStage, noCampaignStage, sortByUrgency, weeklyGapPassed } from '@/core/entity/reminder-rules';
import { todayTaskHref, sortTodayTasks } from '@/core/panel/today-tasks';
import { renderEmail } from '@/services/email/render-email';

/** Sprint 5.25d · reglas de los recordatorios a la entidad (R-26), su enlace de baja y las dos tareas nuevas de «Hoy toca» (N158). */

const DAY = 86_400_000;
const NOW = new Date('2026-11-04T10:00:00Z');
const at = (days: number) => new Date(NOW.getTime() + days * DAY);
const campaign = (publishedDays: number, closesDays: number, raisedCents: number) => ({ publishedAt: at(publishedDays), closesAt: at(closesDays), raisedCents, goalCents: 100_000 });

describe('cuándo toca escribir', () => {
  it('a mitad de plazo solo por debajo del 40 %; en la última semana, si no llegó a la meta', () => {
    expect(campaignReminderStage(campaign(-20, 15, 39_999), NOW)).toBe('CAMPAIGN_MIDPOINT');
    expect(campaignReminderStage(campaign(-20, 15, 40_000), NOW)).toBeNull();
    // Aún no ha pasado la mitad.
    expect(campaignReminderStage(campaign(-5, 30, 0), NOW)).toBeNull();
    expect(campaignReminderStage(campaign(-30, 7, 99_999), NOW)).toBe('CAMPAIGN_CLOSING');
    expect(campaignReminderStage(campaign(-30, 1, 0), NOW)).toBe('CAMPAIGN_CLOSING');
    expect(campaignReminderStage(campaign(-30, 7, 100_000), NOW)).toBeNull();
    // El último día ya no da tiempo.
    expect(campaignReminderStage(campaign(-30, 0, 0), NOW)).toBeNull();
  });

  it('sin primera campaña: del día 7 al 13 y del 21 al 27', () => {
    expect([6, 7, 13, 14, 20, 21, 27, 28].map((days) => noCampaignStage(at(-days), NOW))).toEqual([null, 'NO_CAMPAIGN_FIRST', 'NO_CAMPAIGN_FIRST', null, null, 'NO_CAMPAIGN_SECOND', 'NO_CAMPAIGN_SECOND', null]);
  });

  it('como mucho uno por semana, contada en días de calendario de España', () => {
    expect(weeklyGapPassed(null, NOW)).toBe(true);
    expect(weeklyGapPassed(at(-6), NOW)).toBe(false);
    expect(weeklyGapPassed(at(-7), NOW)).toBe(true);
    // Un envío de las 23:00 y otro a las 7:30 siete días después: siete días de calendario.
    expect(weeklyGapPassed(new Date('2026-10-28T22:00:00Z'), new Date('2026-11-04T06:30:00Z'))).toBe(true);
  });

  it('varias campañas: primero la que antes se cierra', () => {
    const rows = [
      { kind: 'CAMPAIGN_MIDPOINT' as const, closesAt: at(3), initiativeId: 1 },
      { kind: 'CAMPAIGN_CLOSING' as const, closesAt: at(6), initiativeId: 2 },
      { kind: 'CAMPAIGN_CLOSING' as const, closesAt: at(2), initiativeId: 3 }
    ];
    expect(sortByUrgency(rows).map((row) => row.initiativeId)).toEqual([3, 2, 1]);
  });
});

describe('enlace de baja', () => {
  const SECRET = 'clave-de-prueba-de-enlaces-de-los-recordatorios';

  it('solo vale el firmado, para su persona', () => {
    const token = signReminderLink(SECRET, 'user-1');
    expect(readReminderLink(SECRET, token)).toBe('user-1');
    expect(readReminderLink(SECRET, token.replace('user-1', 'user-2'))).toBeNull();
    expect(readReminderLink('otra-clave-distinta-de-los-enlaces-de-baja', token)).toBeNull();
    expect(readReminderLink(SECRET, '')).toBeNull();
    expect(reminderOptOutPath(SECRET, 'user-1')).toContain('/recordatorios/baja?t=');
  });
});

describe('«Hoy toca»: las dos tareas nuevas', () => {
  it('el contracargo va tras la deuda vencida y antes de las firmas; cada una lleva a donde se hace', () => {
    const sorted = sortTodayTasks([
      { kind: 'SIGN', what: 'IDEA', targetId: 1, title: 'i' },
      { kind: 'EXEMPT_REJECTED', initiativeId: 9, title: 'Colonias' },
      { kind: 'CHARGEBACK_INFO', targetId: 12, title: 'c', daysLeft: 2 },
      { kind: 'DEBT_OVERDUE' }
    ]);
    expect(sorted.map((task) => task.kind)).toEqual(['DEBT_OVERDUE', 'CHARGEBACK_INFO', 'SIGN', 'EXEMPT_REJECTED']);
    expect(todayTaskHref(sorted[1]!, 'ampa')).toBe('/panel/ampa/soporte#support-korum');
    expect(todayTaskHref(sorted[3]!, 'ampa')).toBe('/panel/ampa/estudio?iniciativa=9');
  });
});

describe('textos de los recordatorios', () => {
  const organization = { name: 'AMPA Colegio Sol', legalName: 'AMPA del Colegio Sol', slug: 'colegio-sol' };
  const base = { createdAt: NOW, appUrl: 'https://korum.example', organization, reminderOptOutPath: '/recordatorios/baja?t=x', initiative: { id: 7, title: 'Techar el patio', closesAt: at(3), raisedCents: 10_000, goalCents: 100_000 } };

  it.each(['es', 'ca', 'en'] as const)('en %s llevan el enlace de baja, el pie que no dice «no publicidad» y el enlace para compartir', async (locale) => {
    const pace = await renderEmail({
      ...base,
      templateKey: 'entity.campaignPace',
      locale,
      payload: { initiativeId: 7, campaigns: [{ initiativeId: 7, title: 'Techar el patio', raisedCents: 10_000, goalCents: 100_000, closesAt: at(3).toISOString(), stage: 'CAMPAIGN_CLOSING' }] }
    } as unknown as Parameters<typeof renderEmail>[0]);
    expect(pace.text).toContain('/recordatorios/baja?t=x');
    expect(pace.text).toContain('wa.me');
    expect(pace.text).not.toMatch(/no publicidad|no és publicitat|not advertising/i);
    const summary = await renderEmail({ ...base, templateKey: 'admin.dailySummary', locale, payload: { day: '2026-11-04', criticalAlerts: 0, pricingCritical: 0, splitsToResolve: 0, documentsLate: 0, supportWaiting: 0, exemptReviews: 0, exemptReviewsDueSoon: 0, boost: 0, negative: 0 } } as Parameters<typeof renderEmail>[0]);
    expect(summary.subject).toMatch(/Todo en orden|Tot en ordre|All in order/);
  });

  it('el mensaje para las familias dice la hora a la que se cierran los pagos y, sin nada recaudado, no habla del 0 %', async () => {
    const closesAt = new Date('2026-11-07T22:59:00Z');
    const pace = await renderEmail({
      ...base,
      initiative: { ...base.initiative, closesAt, raisedCents: 0 },
      templateKey: 'entity.campaignPace',
      locale: 'es',
      payload: { initiativeId: 7, campaigns: [{ initiativeId: 7, title: 'Techar el patio', raisedCents: 0, goalCents: 100_000, closesAt: closesAt.toISOString(), stage: 'CAMPAIGN_CLOSING' }] }
    } as unknown as Parameters<typeof renderEmail>[0]);
    const share = /https:\/\/wa\.me\/\S+/.exec(pace.text)?.[0] ?? '';
    const message = decodeURIComponent(share);
    expect(message).toContain('23:39');
    expect(message).toContain('(hora de España)');
    expect(message).not.toContain('0 %');
    expect(message).not.toContain('ya vamos');
  });
});
