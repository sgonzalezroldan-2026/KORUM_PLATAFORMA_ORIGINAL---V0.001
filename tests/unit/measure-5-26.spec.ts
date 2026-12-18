import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { campaignFeedbackSchema, feedbackAchieved, feedbackEndedAt, feedbackIsDue, FEEDBACK_WINDOW_DAYS } from '@/core/measure/campaign-feedback-rules';
import {
  bucketUpToSeconds,
  clientEventSchema,
  isAutomaticClient,
  medianBucket,
  payTimeBucket,
  storedEventOf,
  CAMPAIGN_RATINGS,
  SUPPORT_MOTIVES
} from '@/core/measure/funnel-rules';
import { activationBps, bpsOf, conversionBps, entityFunnel, isInactive, median, parsePeriod, periodStart, INACTIVE_DAYS } from '@/core/measure/metrics-rules';
import { analyticsPath, PRIVATE_FIRST_SEGMENTS } from '@/lib/measure/analytics-path';
import { plausiblePayload } from '@/lib/measure/plausible';

/** Sprint 5.26 (QA-MET01): las reglas puras de la medición del negocio. Nada de aquí necesita base de datos ni navegador. */

const NOW = new Date('2026-12-17T12:00:00Z');
const daysAgo = (days: number): Date => new Date(NOW.getTime() - days * 86_400_000);

describe('contadores del recorrido (decisión 263)', () => {
  it('reparte el tiempo hasta pulsar «Pagar» en seis tramos y manda lo raro al último', () => {
    expect([0, 4_999, 5_000, 5_001, 10_000, 15_000, 15_001, 30_000, 60_000, 60_001].map(payTimeBucket)).toEqual([1, 1, 1, 2, 2, 3, 4, 4, 5, 6]);
    expect([-1, Number.NaN, Number.POSITIVE_INFINITY].map(payTimeBucket)).toEqual([6, 6, 6]);
    expect([1, 3, 5, 6].map(bucketUpToSeconds)).toEqual([5, 15, 60, null]);
  });

  it('la mediana cae en el tramo que corresponde y no inventa una sin datos', () => {
    expect(medianBucket(new Map())).toBeNull();
    expect(medianBucket(new Map([[1, 3]]))).toBe(1);
    expect(medianBucket(new Map([[1, 1], [3, 1], [6, 1]]))).toBe(3);
    // Cuatro pulsaciones: la inferior de las dos centrales.
    expect(medianBucket(new Map([[2, 2], [4, 2]]))).toBe(2);
  });

  it('solo acepta avisos de la forma esperada y sin campos de más que se guarden', () => {
    expect(clientEventSchema.safeParse({ e: 'view', i: 7 }).success).toBe(true);
    expect(clientEventSchema.safeParse({ e: 'pay', i: 7, ms: 4200 }).success).toBe(true);
    for (const bad of [{ e: 'otro', i: 7 }, { e: 'view', i: 0 }, { e: 'view', i: 1.5 }, { e: 'pay', i: 7, ms: -1 }, { e: 'view' }, { i: 7 }]) {
      expect(clientEventSchema.safeParse(bad).success).toBe(false);
    }
    expect(storedEventOf({ e: 'open', i: 7 })).toEqual({ event: 'CHECKOUT_OPEN', bucket: 0 });
    expect(storedEventOf({ e: 'pay', i: 7, ms: 12_000 })).toEqual({ event: 'PAY_CLICK', bucket: 3 });
    // Sin tiempo no se guarda un «pagar»: la base exige su tramo.
    expect(storedEventOf({ e: 'pay', i: 7 })).toBeNull();
    // El tiempo solo cuenta en «pagar»: en lo demás se descarta.
    expect(storedEventOf({ e: 'share', i: 7, ms: 9_000 })).toEqual({ event: 'SHARE_CLICK', bucket: 0 });
  });

  it('no cuenta navegadores automáticos ni vistas previas de enlaces', () => {
    for (const agent of ['WhatsApp/2.23', 'facebookexternalhit/1.1', 'Googlebot/2.1', 'HeadlessChrome/120', 'Lighthouse', 'TelegramBot', '', null, undefined]) {
      expect(isAutomaticClient(agent)).toBe(true);
    }
    expect(isAutomaticClient('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1')).toBe(false);
  });

  it('las respuestas de las dos encuestas son las que decidió el promotor', () => {
    expect([...SUPPORT_MOTIVES]).toEqual(['INITIATIVE', 'CLOSE_TO_ME', 'ASKED', 'COURSE_CHALLENGE', 'SUPPORT_ENTITY']);
    expect([...CAMPAIGN_RATINGS]).toEqual(['VERY_GOOD', 'GOOD', 'OK', 'BAD']);
  });
});

describe('qué páginas puede contar la herramienta externa (privacidad)', () => {
  it('cuenta las páginas públicas sin parámetros ni ancla, con su idioma', () => {
    expect(analyticsPath('/')).toBe('/');
    expect(analyticsPath('/ca')).toBe('/ca');
    expect(analyticsPath('/colegio-sol')).toBe('/colegio-sol');
    expect(analyticsPath('/colegio-sol/')).toBe('/colegio-sol');
    expect(analyticsPath('/en/colegio-sol/iniciativas/7?ref=x#top')).toBe('/en/colegio-sol/iniciativas/7');
    expect(analyticsPath('/colegio-sol/ideas')).toBe('/colegio-sol/ideas');
    expect(analyticsPath('/colegio-sol/logros/12')).toBe('/colegio-sol/logros/12');
  });

  it('no manda nada de lo que lleva un enlace personal, el pago, los pases, el panel o la consola', () => {
    for (const path of [
      '/colegio-sol/iniciativas/7/aportar',
      '/colegio-sol/iniciativas/7/aportar/resultado?pedido=KR1&sig=abc',
      '/colegio-sol/entrada/6f1c8a2e-0000-0000-0000-000000000000',
      '/colegio-sol/iniciativas/0',
      '/colegio-sol/iniciativas/abc',
      '/panel/colegio-sol',
      '/admin/medicion',
      '/mi-cuenta',
      '/login',
      '/api/medicion',
      '/ca/panel/colegio-sol/ajustes',
      '/colegio-sol/comercios/renovar/token'
    ]) {
      expect(analyticsPath(path), path).toBeNull();
    }
  });

  it('toda carpeta privada de la aplicación está en la lista de las que no se cuentan', () => {
    const app = resolve(__dirname, '../../src/app');
    const privateFolders = ['(auth)', '(account)', '(dashboard)', '(superadmin)']
      .flatMap((group) => readdirSync(join(app, '[locale]', group), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    const missing = [...privateFolders, 'api'].filter((name) => !PRIVATE_FIRST_SEGMENTS.has(name));
    expect(missing).toEqual([]);
  });

  it('a Plausible solo le llega el nombre del evento, la ruta limpia y el dominio de origen, y nada sin dominio', () => {
    expect(plausiblePayload(undefined, 'pageview', '/colegio-sol', 'https://korum.test')).toBeNull();
    expect(plausiblePayload('  ', 'pageview', '/colegio-sol', 'https://korum.test')).toBeNull();
    expect(plausiblePayload('korum.test', 'pageview', '/panel/colegio-sol', 'https://korum.test')).toBeNull();
    const payload = plausiblePayload('korum.test', 'checkout_open', '/colegio-sol/iniciativas/7?pedido=KR1&sig=abc', 'https://korum.test', 'https://www.google.com/search?q=mi+hijo+juan');
    expect(payload).toEqual({ name: 'checkout_open', url: 'https://korum.test/colegio-sol/iniciativas/7', domain: 'korum.test', referrer: 'https://www.google.com' });
    // Un referrer de la propia web no se manda; las propiedades (importes, emails, grupos) no existen.
    const own = plausiblePayload('korum.test', 'pageview', '/colegio-sol', 'https://korum.test', 'https://korum.test/otra');
    expect(own).toEqual({ name: 'pageview', url: 'https://korum.test/colegio-sol', domain: 'korum.test' });
    expect(Object.keys(payload ?? {}).sort()).toEqual(['domain', 'name', 'referrer', 'url']);
  });
});

describe('cifras de la consola', () => {
  it('el periodo pedido solo puede ser uno de los cuatro', () => {
    expect(parsePeriod('30')).toBe('30');
    expect(parsePeriod('all')).toBe('all');
    expect(parsePeriod('7')).toBe('90');
    expect(parsePeriod(undefined)).toBe('90');
    expect(periodStart('all', NOW)).toBeNull();
    expect(periodStart('30', NOW)?.toISOString()).toBe(daysAgo(30).toISOString());
  });

  it('un porcentaje sin nada con lo que compararlo es «sin datos», no un 0 %', () => {
    expect(bpsOf(0, 0)).toBeNull();
    // La conversión no se da si hay más pagos que pagos abiertos medidos (pagos anteriores a los contadores): nada de «66.150 %» que además «cumple la meta».
    expect(conversionBps(1323, 2)).toBeNull();
    expect(conversionBps(1, 2)).toBe(5_000);
    expect(conversionBps(0, 0)).toBeNull();
    expect(bpsOf(0, 10)).toBe(0);
    expect(bpsOf(7, 20)).toBe(3_500);
    expect(activationBps(3, 4)).toBe(7_500);
    expect(activationBps(0, 0)).toBeNull();
  });

  it('la mediana de una lista', () => {
    expect(median([])).toBeNull();
    expect(median([5])).toBe(5);
    expect(median([9, 1, 5])).toBe(5);
    expect(median([1, 2, 3, 10])).toBe(2.5);
  });

  it('una entidad está inactiva tras 60 días sin publicar ni cobrar, y una recién dada de alta no lo está', () => {
    expect(isInactive({ createdAt: daysAgo(30), lastActivityAt: null }, NOW)).toBe(false);
    expect(isInactive({ createdAt: daysAgo(INACTIVE_DAYS), lastActivityAt: null }, NOW)).toBe(false);
    expect(isInactive({ createdAt: daysAgo(INACTIVE_DAYS + 1), lastActivityAt: null }, NOW)).toBe(true);
    expect(isInactive({ createdAt: daysAgo(400), lastActivityAt: daysAgo(10) }, NOW)).toBe(false);
    expect(isInactive({ createdAt: daysAgo(400), lastActivityAt: daysAgo(INACTIVE_DAYS) }, NOW)).toBe(false);
    expect(isInactive({ createdAt: daysAgo(400), lastActivityAt: daysAgo(INACTIVE_DAYS + 1) }, NOW)).toBe(true);
  });

  it('el embudo de entidades no sube de una etapa a la siguiente aunque un dato antiguo salte una', () => {
    const base = { documentsSent: false, verified: false, published: false, paid: false, goalReached: false, paidOut: false };
    const funnel = entityFunnel([
      base,
      { ...base, documentsSent: true },
      { ...base, documentsSent: true, verified: true, published: true, paid: true, goalReached: true, paidOut: true },
      // Una liquidación sin documentos marcados (dato antiguo): solo cuenta como alta.
      { ...base, paidOut: true }
    ]);
    expect(funnel).toEqual({ REGISTERED: 4, DOCUMENTS_SENT: 2, VERIFIED: 1, PUBLISHED: 1, FIRST_PAYMENT: 1, FIRST_GOAL: 1, FIRST_PAYOUT: 1 });
  });
});

describe('«¿Cómo ha ido?» a la entidad (decisión 265)', () => {
  const closed = (status: string, endedDaysAgo: number) => ({ status, closesAt: daysAgo(endedDaysAgo), closedEarlyAt: null });

  it('se pregunta de toda campaña terminada, salga bien o mal, durante 30 días', () => {
    for (const status of ['GOAL_REACHED', 'CLOSED', 'EXPIRED', 'REFUNDING', 'REFUNDED']) expect(feedbackIsDue(closed(status, 1), NOW), status).toBe(true);
    for (const status of ['BUDGETING', 'FUNDRAISING', 'RESIZE_VOTING', 'CANCELLED']) expect(feedbackIsDue(closed(status, 1), NOW), status).toBe(false);
    expect(feedbackIsDue(closed('EXPIRED', FEEDBACK_WINDOW_DAYS), NOW)).toBe(true);
    expect(feedbackIsDue(closed('EXPIRED', FEEDBACK_WINDOW_DAYS + 1), NOW)).toBe(false);
    // Una fecha límite que aún no ha llegado no cuenta como terminada.
    expect(feedbackIsDue({ status: 'EXPIRED', closesAt: new Date(NOW.getTime() + 3_600_000), closedEarlyAt: null }, NOW)).toBe(false);
  });

  it('cuenta desde que dejó de recaudar: su fecha límite o el cierre anticipado, nunca la fecha en que llegó a la meta', () => {
    // Llegó a la meta el día 10 de 60 y siguió recaudando hasta hoy: se pregunta ahora, no a los 30 días de la meta.
    const keptRaising = { status: 'GOAL_REACHED', closesAt: daysAgo(1), closedEarlyAt: null };
    expect(feedbackEndedAt(keptRaising).toISOString()).toBe(daysAgo(1).toISOString());
    expect(feedbackIsDue(keptRaising, NOW)).toBe(true);
    const closedEarly = { status: 'GOAL_REACHED', closesAt: daysAgo(-20), closedEarlyAt: daysAgo(2) };
    expect(feedbackEndedAt(closedEarly).toISOString()).toBe(daysAgo(2).toISOString());
    expect(feedbackIsDue(closedEarly, NOW)).toBe(true);
    expect(feedbackEndedAt(closed('EXPIRED', 5)).toISOString()).toBe(daysAgo(5).toISOString());
    expect(feedbackAchieved('CLOSED')).toBe(true);
    expect(feedbackAchieved('REFUNDED')).toBe(false);
  });

  it('solo admite las cuatro valoraciones y «Ahora no»', () => {
    for (const rating of [...CAMPAIGN_RATINGS, 'SKIP']) expect(campaignFeedbackSchema.safeParse({ initiativeId: 3, rating }).success).toBe(true);
    for (const rating of ['EXCELLENT', '', 'skip', 5]) expect(campaignFeedbackSchema.safeParse({ initiativeId: 3, rating }).success).toBe(false);
    // Sin texto libre: un campo de más no se arrastra al servicio.
    expect(campaignFeedbackSchema.parse({ initiativeId: 3, rating: 'GOOD', comment: 'hola' })).toEqual({ initiativeId: 3, rating: 'GOOD' });
  });
});
