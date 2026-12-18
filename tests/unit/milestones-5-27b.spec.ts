import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { POST } from '@/app/api/medicion/hito/route';
import { academicYearEnd, academicYearFor, academicYearStart } from '@/core/finance/academic-year';
import { milestoneShareSchema } from '@/core/measure/funnel-rules';
import { buildCourseMilestones, laddersFor, ladderKey, MILESTONE_KEYS, MILESTONE_LADDERS, milestonesBlock, reachedSteps, type MilestoneFacts } from '@/core/public/milestones';
import { merchantsInCourse, merchantTenure, type SponsorYearRow } from '@/core/sponsors/merchant-tenure';

/** Sprint 5.27b (decisiones 269 y 270; QA-X02, QA-X03): hitos de la comunidad, sellos del curso y «Comercio amigo desde…». Reglas puras, contador y catálogos. */

const day = (iso: string) => new Date(`${iso}T10:00:00.000Z`);
const facts = (overrides: Partial<MilestoneFacts> = {}): MilestoneFacts => ({
  course: '2026-2027',
  forProfitSchool: false,
  counts: { improvements: 0, contributions: 0, events: 0, merchants: 0 },
  stepDates: {},
  beforeAfter: null,
  groupChallenge: null,
  ...overrides
});

describe('los escalones de la lista cerrada', () => {
  it('son los de la decisión 269 y ningún hito es de dinero', () => {
    expect(MILESTONE_LADDERS).toEqual({ improvements: [1, 3, 5, 10], contributions: [50, 100, 250, 500, 1000], events: [1, 3, 5, 10], merchants: [5, 10] });
    expect(MILESTONE_KEYS).toHaveLength(17);
    expect(new Set(MILESTONE_KEYS).size).toBe(17);
    expect(MILESTONE_KEYS.filter((key) => /EUR|CENTS|AMOUNT|MONEY/i.test(key))).toEqual([]);
  });

  it('un escalón se gana al llegar a él y no antes', () => {
    expect(reachedSteps('improvements', 0)).toEqual([]);
    expect(reachedSteps('improvements', 2)).toEqual([1]);
    expect(reachedSteps('improvements', 3)).toEqual([1, 3]);
    expect(reachedSteps('contributions', 999)).toEqual([50, 100, 250, 500]);
    expect(reachedSteps('contributions', 1000)).toEqual([50, 100, 250, 500, 1000]);
    expect(ladderKey('merchants', 5)).toBe('MERCHANTS_5');
  });

  it('un colegio con ánimo de lucro cuenta eventos y comercios, no mejoras ni aportaciones', () => {
    expect(laddersFor(true)).toEqual(['events', 'merchants']);
    expect(laddersFor(false)).toEqual(['improvements', 'contributions', 'merchants']);
  });
});

describe('los sellos de un curso', () => {
  it('sin nada conseguido no hay ningún sello ni último', () => {
    const none = buildCourseMilestones(facts());
    expect(none.stamps).toEqual([]);
    expect(none.latest).toBeNull();
  });

  it('salen en orden cronológico y el último es el más reciente', () => {
    const built = buildCourseMilestones(
      facts({
        counts: { improvements: 3, contributions: 120, events: 0, merchants: 0 },
        stepDates: { improvements: { 1: day('2026-10-14'), 3: day('2027-03-02') }, contributions: { 50: day('2026-11-20'), 100: day('2027-01-12') } },
        beforeAfter: { at: day('2026-10-14') },
        groupChallenge: { groups: 2, at: day('2027-02-01') }
      })
    );
    expect(built.stamps.map((stamp) => stamp.key)).toEqual(['IMPROVEMENTS_1', 'BEFORE_AFTER', 'CONTRIBUTIONS_50', 'CONTRIBUTIONS_100', 'GROUP_CHALLENGE', 'IMPROVEMENTS_3']);
    expect(built.latest?.key).toBe('IMPROVEMENTS_3');
  });

  it('el reto de grupo dice cuántos grupos pero nunca cuáles', () => {
    const built = buildCourseMilestones(facts({ groupChallenge: { groups: 3, at: day('2027-02-01') } }));
    const stamp = built.stamps.find((entry) => entry.key === 'GROUP_CHALLENGE');
    expect(stamp?.groups).toBe(3);
    expect(Object.keys(stamp ?? {}).sort()).toEqual(['at', 'groups', 'key']);
  });

  it('un sello sin fecha no es el último mientras haya otro con fecha', () => {
    const built = buildCourseMilestones(facts({ counts: { improvements: 3, contributions: 0, events: 0, merchants: 0 }, stepDates: { improvements: { 1: day('2026-10-14'), 3: day('2027-03-02') } }, groupChallenge: { groups: 1, at: null } }));
    expect(built.stamps.at(-1)?.key).toBe('GROUP_CHALLENGE');
    expect(built.latest?.key).toBe('IMPROVEMENTS_3');
  });

  it('un sello sin fecha va al final, sin inventar una', () => {
    const built = buildCourseMilestones(facts({ counts: { improvements: 1, contributions: 0, events: 0, merchants: 0 }, stepDates: { improvements: { 1: null } }, beforeAfter: { at: day('2026-10-14') } }));
    expect(built.stamps.map((stamp) => stamp.key)).toEqual(['BEFORE_AFTER', 'IMPROVEMENTS_1']);
    expect(built.stamps[1]?.at).toBeNull();
  });

  it('un colegio con ánimo de lucro no tiene Antes y Después ni reto de grupo aunque los datos los traigan', () => {
    const built = buildCourseMilestones(
      facts({ forProfitSchool: true, counts: { improvements: 5, contributions: 500, events: 3, merchants: 5 }, stepDates: {}, beforeAfter: { at: day('2026-10-14') }, groupChallenge: { groups: 1, at: null } })
    );
    expect(built.stamps.map((stamp) => stamp.key).sort()).toEqual(['EVENTS_1', 'EVENTS_3', 'MERCHANTS_5']);
  });
});

describe('qué enseña la portada', () => {
  it('con sellos, el último y la hoja', () => {
    const built = buildCourseMilestones(facts({ counts: { improvements: 1, contributions: 0, events: 0, merchants: 0 }, stepDates: { improvements: { 1: day('2026-10-14') } } }));
    expect(milestonesBlock(built, false)).toEqual({ kind: 'STAMPS', milestones: built });
  });

  it('sin sellos y con una iniciativa abierta, “ya está en marcha”; sin nada abierto, no aparece nada', () => {
    const empty = buildCourseMilestones(facts());
    expect(milestonesBlock(empty, true)).toEqual({ kind: 'FIRST_IN_PROGRESS', forProfitSchool: false });
    expect(milestonesBlock(empty, false)).toBeNull();
    expect(milestonesBlock(buildCourseMilestones(facts({ forProfitSchool: true })), true)).toEqual({ kind: 'FIRST_IN_PROGRESS', forProfitSchool: true });
  });
});

describe('el curso escolar de los hitos', () => {
  it('empieza el 22 de agosto y acaba justo antes del siguiente', () => {
    expect(academicYearStart('2026-2027').toISOString()).toBe('2026-08-22T00:00:00.000Z');
    expect(academicYearEnd('2026-2027').toISOString()).toBe('2027-08-22T00:00:00.000Z');
    expect(academicYearFor(new Date('2027-08-21T23:59:00.000Z'))).toBe('2026-2027');
    expect(academicYearFor(new Date('2027-08-22T00:00:00.000Z'))).toBe('2027-2028');
  });
});

const row = (id: number, overrides: Partial<SponsorYearRow> = {}): SponsorYearRow => ({ id, cifHmac: null, renewedFromId: null, paidAt: day('2025-11-05'), expiresAt: day('2026-11-05'), ...overrides });

describe('«Comercio amigo desde…»', () => {
  it('un comercio recién llegado lleva su primer curso', () => {
    const only = row(1);
    expect(merchantTenure([only], only)).toEqual({ sinceYear: 2025, courses: 1 });
  });

  it('cuenta la cadena de renovaciones y enseña el año del primer cobro', () => {
    const rows = [row(1), row(2, { renewedFromId: 1, paidAt: day('2026-11-04'), expiresAt: day('2027-11-04') }), row(3, { renewedFromId: 2, paidAt: day('2027-11-03'), expiresAt: day('2028-11-03') })];
    expect(merchantTenure(rows, rows[0]!)).toEqual({ sinceYear: 2025, courses: 1 });
    expect(merchantTenure(rows, rows[1]!)).toEqual({ sinceYear: 2025, courses: 2 });
    expect(merchantTenure(rows, rows[2]!)).toEqual({ sinceYear: 2025, courses: 3 });
  });

  it('el mismo NIF es el mismo comercio aunque la cadena de renovaciones se rompiera', () => {
    const rows = [row(1, { cifHmac: 'nif-a' }), row(7, { cifHmac: 'nif-a', paidAt: day('2026-12-01'), expiresAt: day('2027-12-01') }), row(8, { cifHmac: 'nif-b', paidAt: day('2026-12-01'), expiresAt: day('2027-12-01') })];
    expect(merchantTenure(rows, rows[1]!)).toEqual({ sinceYear: 2025, courses: 2 });
    expect(merchantTenure(rows, rows[2]!)).toEqual({ sinceYear: 2026, courses: 1 });
  });

  it('un año sin NIF y su renovación con NIF son el mismo comercio', () => {
    const rows = [row(1, { cifHmac: null }), row(2, { cifHmac: 'nif-a', renewedFromId: 1, paidAt: day('2026-11-04'), expiresAt: day('2027-11-04') })];
    expect(merchantTenure(rows, rows[1]!)).toEqual({ sinceYear: 2025, courses: 2 });
  });

  it('sin su cobro todavía, no hay antigüedad; el año es el de España, no el de UTC', () => {
    expect(merchantTenure([row(1, { paidAt: null })], row(1, { paidAt: null }))).toBeNull();
    const newYearsEve = row(1, { paidAt: new Date('2025-12-31T23:30:00.000Z') });
    expect(merchantTenure([newYearsEve], newYearsEve)?.sinceYear).toBe(2026);
  });

  it('los comercios de un curso salen una vez cada uno, aunque tengan dos años dentro', () => {
    const rows = [row(1, { cifHmac: 'a', paidAt: day('2026-09-10'), expiresAt: day('2026-12-01') }), row(2, { cifHmac: 'a', paidAt: day('2026-12-02'), expiresAt: day('2027-12-02') }), row(3, { cifHmac: 'b', paidAt: day('2025-05-01'), expiresAt: day('2027-01-01') }), row(4, { cifHmac: 'c', paidAt: day('2027-09-01'), expiresAt: day('2028-09-01') })];
    const found = merchantsInCourse(rows, academicYearStart('2026-2027'), academicYearEnd('2026-2027'));
    expect(found.map((entry) => entry.key)).toEqual(['merchant:3', 'merchant:1']);
    expect(found[0]?.joinedAt.toISOString()).toBe('2026-08-22T00:00:00.000Z');
  });
});

describe('el contador de logros compartidos', () => {
  it('solo acepta la entidad y nada más', () => {
    expect(milestoneShareSchema.safeParse({ o: 'ampa-sol' }).success).toBe(true);
    expect(milestoneShareSchema.safeParse({ o: 'ampa-sol', hito: 'IMPROVEMENTS_1' }).success).toBe(false);
    expect(milestoneShareSchema.safeParse({ o: '' }).success).toBe(false);
    expect(milestoneShareSchema.safeParse({ o: 'x'.repeat(65) }).success).toBe(false);
  });

  it('un navegador automático, un origen ajeno o un cuerpo roto no cuentan y no se lee un cuerpo enorme', async () => {
    const browser = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';
    const bot = new Request('http://localhost/api/medicion/hito', { method: 'POST', headers: { 'user-agent': 'Googlebot/2.1' }, body: '{"o":"ampa-sol"}' });
    expect((await POST(bot)).status).toBe(204);
    const foreign = new Request('http://localhost/api/medicion/hito', { method: 'POST', headers: { 'user-agent': browser, origin: 'https://otro.example' }, body: '{"o":"ampa-sol"}' });
    expect((await POST(foreign)).status).toBe(204);
    const broken = new Request('http://localhost/api/medicion/hito', { method: 'POST', headers: { 'user-agent': browser }, body: 'no es json' });
    expect((await POST(broken)).status).toBe(400);
    const huge = new Request('http://localhost/api/medicion/hito', { method: 'POST', headers: { 'user-agent': browser, 'content-length': '513' }, body: '{}' });
    expect((await POST(huge)).status).toBe(413);
  });
});

describe('los textos de los hitos en los tres idiomas', () => {
  const read = (lang: string) => JSON.parse(readFileSync(`messages/${lang}.json`, 'utf8')) as { milestones: { stamp: Record<string, string>; latest: Record<string, string> }; portal: { sponsors: { tenure: string }; sponsorDocs: { cartel: { tenure: string } } } };

  for (const lang of ['es', 'ca', 'en']) {
    it(`${lang}: cada sello tiene su nombre corto y su titular, sin importes ni la palabra «familias»`, () => {
      const messages = read(lang);
      for (const key of MILESTONE_KEYS) {
        expect(messages.milestones.stamp[key], `${lang} stamp ${key}`).toBeTruthy();
        expect(messages.milestones.latest[key], `${lang} latest ${key}`).toBeTruthy();
      }
      expect(Object.keys(messages.milestones.stamp).sort()).toEqual([...MILESTONE_KEYS].sort());
      const all = JSON.stringify(messages.milestones);
      expect(all).not.toMatch(/€|EUR|famil/i);
    });

    it(`${lang}: la antigüedad del comercio lleva año y curso ordinal`, () => {
      const messages = read(lang);
      for (const text of [messages.portal.sponsors.tenure, messages.portal.sponsorDocs.cartel.tenure]) {
        expect(text).toContain('{year}');
        expect(text).toContain('selectordinal');
      }
      expect(messages.portal.sponsors.tenure).toBe(messages.portal.sponsorDocs.cartel.tenure);
    });
  }
});
